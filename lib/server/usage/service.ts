import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { rawSqlite } from '@/lib/db';
import { getSetting, setSetting } from '@/lib/server/hub/settings';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import type { AgentClient } from '@/lib/server/agent/AgentClient';
import { publicAccounts } from '@/lib/server/accounts/store';
import { providerName } from '@/lib/providerText';
import { SESSION_PROVIDERS, type SessionProvider } from '@/lib/sessionCapabilities';
import { accountTags } from './owners';
import { backfillHubTurns, ingestScan, syncUsageSessions, type UsageScanAnswer } from './store';
import type { DatasetAccount } from './dataset';
import type { ModelPrice } from './pricing';
import type { UsageJob } from './worker';

/**
 * The Usage view, hub side (§14.141): asks every machine what its transcripts
 * gained, keeps the public price list fresh, and hands the dataset to the
 * browser as the worker built it.
 */

const SCAN_EVERY_MS = 5 * 60_000;
/** An open Usage view asks again at most this often. */
const SCAN_FLOOR_MS = 25_000;
const SCAN_LANES = 4;
const PRICES_EVERY_MS = 24 * 3_600_000;
/** A model the list does not know yet, or a failed read: again in an hour. */
const PRICES_RETRY_MS = 3_600_000;
/** A model seen for the first time: at once, or nearly (a first import brings many). */
const PRICES_NEW_MS = 60_000;
const PRICES_MAX_BYTES = 48 * 1024 * 1024;
/** The worker holds the ledger in memory: let go after a while unused. */
const WORKER_IDLE_MS = 15 * 60_000;
/** The view opens on an answer up to this old, then asks for what changed. */
const READY_MS = 10 * 60_000;
/** An answer is kept ready for a view opened in the last two weeks. */
const OPENED_MS = 14 * 24 * 3_600_000;

type Answer = { id: number; rev?: string; body?: Uint8Array; prices?: Array<[string, ModelPrice | null]>; error?: string };
type Job = UsageJob extends infer J ? J extends { id: number } ? Omit<J, 'id'> : never : never;
type MachineScan = { ack: string | null; at: number; running: boolean; first: boolean };
type State = {
  worker: Worker | null; next: number; pending: Map<number, { resolve: (a: Answer) => void; reject: (e: Error) => void }>;
  idle: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  /** The last answer, as sent. */
  ready: { rev: string; body: Uint8Array; at: number } | null;
  /** Per connected client: an update replaces it, so "unsupported" is forgotten. */
  scans: WeakMap<AgentClient, MachineScan>; unsupported: WeakSet<AgentClient>;
  pass: Promise<void> | null; passAt: number; pricesRunning: Promise<void> | null; pricesTriedAt: number; pricesAsked: Set<string>;
};
const g = globalThis as typeof globalThis & { __charonUsage?: State };
const state = (): State => g.__charonUsage ??= {
  worker: null, next: 1, pending: new Map(), idle: null, timer: null, ready: null, scans: new WeakMap(), unsupported: new WeakSet(),
  pass: null, passAt: 0, pricesRunning: null, pricesTriedAt: 0, pricesAsked: new Set(),
};

// ── The worker ───────────────────────────────────────────────────────────────

function worker(): Worker {
  const st = state();
  if (st.worker) return st.worker;
  const file = path.join(typeof __dirname === 'string' ? __dirname : path.join(process.cwd(), 'dist', 'server'), 'usageWorker.cjs');
  if (!fs.existsSync(file)) throw new Error('usage worker bundle missing: run the build');
  const w = new Worker(file, { workerData: { path: rawSqlite().name } });
  w.unref();
  st.worker = w;
  w.on('message', (a: Answer) => {
    const p = st.pending.get(a.id);
    st.pending.delete(a.id);
    if (a.error) p?.reject(new Error(a.error)); else p?.resolve(a);
  });
  const gone = (why: string) => {
    if (st.worker !== w) return;
    st.worker = null;
    for (const p of st.pending.values()) p.reject(new Error(why));
    st.pending.clear();
  };
  w.on('error', (e) => { console.warn(`[usage] worker failed: ${(e as Error).message}`); gone('usage worker failed'); });
  w.on('exit', () => gone('usage worker exited'));
  return w;
}

function ask(job: Job): Promise<Answer> {
  const st = state();
  const w = worker();
  const id = st.next++;
  if (st.idle) clearTimeout(st.idle);
  st.idle = setTimeout(() => { if (!st.pending.size) void st.worker?.terminate(); }, WORKER_IDLE_MS);
  st.idle.unref();
  return new Promise((resolve, reject) => {
    st.pending.set(id, { resolve, reject });
    w.postMessage({ id, ...job } as UsageJob);
  });
}

// ── The dataset ──────────────────────────────────────────────────────────────

function datasetAccounts(): DatasetAccount[] {
  const tags = accountTags();
  const unnamed = new Set((getSetting('usage.unnamed_login') || '').split(','));
  const pub = new Map(publicAccounts(tags.map((t) => t.row)).map((a) => [a.id, a]));
  const rank = (p: string) => SESSION_PROVIDERS.indexOf(p as SessionProvider);
  tags.sort((a, b) => rank(a.row.provider) - rank(b.row.provider));
  return tags.map(({ row, tag }) => {
    const a = pub.get(row.id)!;
    return { id: row.id, provider: a.provider, number: a.number, tag, ...(unnamed.has(row.id) ? { unnamed: true } : {}), name: a.name || `${providerName(a.provider)}${a.number > 1 ? ` ${a.number}` : ''}` };
  });
}

async function build(have: string | null): Promise<Uint8Array | null> {
  syncUsageSessions();
  const st = state();
  const reading = listAgentClients().filter((c) => c.status === 'connected' && st.scans.get(c)?.first).length;
  const now = Date.now();
  const a = await ask({ kind: 'stats', accounts: datasetAccounts(), now, have: reading ? null : have, reading });
  if (a.body) st.ready = { rev: a.rev!, body: a.body, at: now };
  else if (st.ready?.rev === a.rev) st.ready!.at = now;
  return a.body ?? null;
}

/** The dataset, gzipped JSON (`UsageStats`); null = the browser's own (`have`)
 *  is still right. With none, the answer that is ready goes at once: the
 *  browser asks again with its `rev`. Also asks the machines for what is new. */
export async function usageStats(have: string | null): Promise<Uint8Array | null> {
  requestUsageScan();
  if (Date.now() - Number(getSetting('usage.opened_at') || 0) > 24 * 3_600_000) setSetting('usage.opened_at', String(Date.now()));
  const { ready } = state();
  if (!have && ready && Date.now() - ready.at < READY_MS) return ready.body;
  return build(have);
}

/** Keeps the next opening instant, on a hub where the view is used. */
async function prepareView(): Promise<void> {
  if (Date.now() - Number(getSetting('usage.opened_at') || 0) > OPENED_MS) return;
  await build(state().ready?.rev ?? null).catch((e) => console.warn(`[usage] view not ready: ${(e as Error)?.message ?? e}`));
}

// ── The machines ─────────────────────────────────────────────────────────────

async function scanMachine(client: AgentClient): Promise<void> {
  const st = state();
  let s = st.scans.get(client);
  if (!s) st.scans.set(client, s = { ack: null, at: 0, running: false, first: false });
  if (s.running || st.unsupported.has(client)) return;
  s.running = true;
  try {
    for (let step = 0; client.status === 'connected'; step++) {
      const a = await client.call<UsageScanAnswer>('usage_scan', { ack: s.ack }, { timeoutMs: 150_000 });
      if (!a?.ok) { if (a?.error) console.warn(`[usage] ${client.vps.name}: ${a.error}`); return; }
      if (a.busy) return;
      await ingestScan(a);
      s.ack = a.token ?? null;
      s.at = Date.now();
      // Only a long pass is worth telling: the machine's history, read once.
      s.first = !!a.more && step > 1;
      if (!a.more) {
        // Commit the last cursors now: nothing may call again for a while.
        if (s.ack && step > 1) await client.call('usage_scan', { ack: s.ack }, { timeoutMs: 150_000 }).then((b) => { const t = b as UsageScanAnswer; s!.ack = t.token ?? null; return ingestScan(t); });
        return;
      }
    }
  } catch (e) {
    if ((e as { code?: number })?.code === -32601) st.unsupported.add(client);
    else console.warn(`[usage] ${client.vps.name}: ${(e as Error)?.message ?? e}`);
  } finally { s.running = false; s.first = false; }
}

async function pass(): Promise<void> {
  const queue = listAgentClients().filter((c) => c.status === 'connected');
  await Promise.all(Array.from({ length: SCAN_LANES }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) await scanMachine(c);
  }));
  syncUsageSessions();
  await refreshPrices();
}

/** Reads what every machine gained, unless a pass just did. */
export function requestUsageScan(): void {
  const st = state();
  if (st.pass || Date.now() - st.passAt < SCAN_FLOOR_MS) return;
  st.passAt = Date.now();
  st.pass = pass().catch((e) => console.warn('[usage] scan failed:', e)).finally(() => { st.pass = null; });
}

export function armUsageLedger(): void {
  const st = state();
  if (st.timer || process.env.CHARON_DISABLE_AUTOCONNECT === '1') return;
  st.timer = setInterval(() => { requestUsageScan(); void Promise.resolve(state().pass).then(prepareView); }, SCAN_EVERY_MS);
  st.timer.unref();
  setTimeout(() => { void prepareView(); }, 2000).unref();
  const t = setTimeout(() => {
    // A new number runs it again: known turns are not counted twice.
    if (getSetting('usage.hub_turns_done') !== '2') { backfillHubTurns(); setSetting('usage.hub_turns_done', '2'); }
    requestUsageScan();
  }, 45_000);
  t.unref();
}

// ── The price list ───────────────────────────────────────────────────────────

/** models.dev, once a day, at once for a model never asked about, and hourly
 *  while one has no price: a model released tomorrow is priced without a
 *  Charon release. */
export function refreshPrices(): Promise<void> {
  const st = state();
  if (st.pricesRunning) return st.pricesRunning;
  const sql = rawSqlite();
  const last = Number(getSetting('usage.prices_at') || 0);
  const missing = (sql.prepare(`SELECT name FROM usage_names n WHERE kind = 'model' AND NOT EXISTS (SELECT 1 FROM usage_prices p WHERE p.model = n.name)`)
    .all() as Array<{ name: string }>).map((r) => r.name);
  const fresh = missing.some((name) => !st.pricesAsked.has(name));
  const due = fresh || Date.now() - last > (missing.length ? PRICES_RETRY_MS : PRICES_EVERY_MS);
  if (!due || Date.now() - st.pricesTriedAt < (fresh ? PRICES_NEW_MS : PRICES_RETRY_MS)) return Promise.resolve();
  st.pricesTriedAt = Date.now();
  st.pricesRunning = readPrices().catch((e) => console.warn(`[usage] price list: ${(e as Error)?.message ?? e}`)).finally(() => { st.pricesRunning = null; });
  return st.pricesRunning;
}

async function readPrices(): Promise<void> {
  const sql = rawSqlite();
  const st = state();
  const models = (sql.prepare(`SELECT name FROM usage_names WHERE kind = 'model'`).all() as Array<{ name: string }>).map((r) => r.name);
  if (!models.length) return;
  const res = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(60_000), redirect: 'error', headers: { 'User-Agent': 'Charon', Accept: 'application/json' } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.byteLength;
    if (size > PRICES_MAX_BYTES) throw new Error('too large');
    chunks.push(c);
  }
  const { prices } = await ask({ kind: 'prices', catalog: Buffer.concat(chunks), models });
  storePrices(prices ?? [], Date.now());
  for (const name of models) st.pricesAsked.add(name);
  setSetting('usage.prices_at', String(Date.now()));
}

/** A new row per CHANGE: past requests keep the price they were made at. */
export function storePrices(prices: Array<[string, ModelPrice | null]>, now: number): void {
  const sql = rawSqlite();
  const last = sql.prepare('SELECT price FROM usage_prices WHERE model = ? ORDER BY since DESC LIMIT 1');
  const put = sql.prepare('INSERT OR REPLACE INTO usage_prices (model, since, price) VALUES (?, ?, ?)');
  sql.transaction(() => {
    for (const [model, price] of prices) {
      if (!price) continue;
      const json = JSON.stringify(price);
      const known = last.get(model) as { price: string } | undefined;
      if (known?.price !== json) put.run(model, known ? now : 0, json);
    }
  })();
}
