import 'server-only';
import { createHash } from 'node:crypto';
import { rawSqlite } from '@/lib/db';
import type { AccountUsage } from '@/lib/server/hub/types';
import { getAccountRow, type AccountRow } from '@/lib/server/accounts/store';
import { connectionConfig } from '@/lib/server/customEndpoints';
import { accountProfileId } from '@/lib/accountProfiles';
import { WEEK_MIN } from '@/lib/usageStats';
import { asSessionProvider, showsTurnCost } from '@/lib/sessionCapabilities';
import { ENDPOINT_OWNER, ownerTag } from './owners';

/**
 * The usage ledger's writes (§14.141), on the hub's own connection. Requests
 * come from the agents (usage_scan) or, for the providers that keep no
 * readable transcript, from the turn the hub just recorded. Every write is
 * idempotent: a request has a stable key, a gauge reading counts on change.
 */

/** One `usage_scan` answer (agent/charon_agent/usage_scan.py § scan). */
export type UsageScanAnswer = {
  ok: boolean; error?: string; busy?: boolean; token?: string | null; more?: boolean;
  sessions?: Array<[provider: string, nativeId: string, cwd: string, title: string]>;
  models?: string[]; owners?: string[];
  rows?: Array<[key: number, session: number, model: number, owner: number, ts: number, sub: number, fast: number,
    input: number, output: number, read: number, write5m: number, write1h: number, miss: number]>;
  gauges?: Array<[owner: number, ts: number, win: number, pct: number, resetsAt: number]>;
};

/** Rows per transaction: a few ms each, the event loop breathes in between. */
const CHUNK = 400;

const names = {
  /** The number of a model or an owner tag, created on first sight. */
  id(kind: 'model' | 'owner', name: string): number {
    const sql = rawSqlite();
    const found = sql.prepare('SELECT id FROM usage_names WHERE kind = ? AND name = ?').get(kind, name) as { id: number } | undefined;
    return found?.id ?? Number(sql.prepare('INSERT INTO usage_names (kind, name) VALUES (?, ?)').run(kind, name).lastInsertRowid);
  },
};

function sessionId(provider: string, nativeId: string, cwd: string, title: string): number {
  return (rawSqlite().prepare(`INSERT INTO usage_sessions (provider, native_id, cwd, title) VALUES (?, ?, ?, ?)
    ON CONFLICT (provider, native_id) DO UPDATE SET
      cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE cwd END,
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END
    RETURNING id`).get(provider, nativeId, cwd, title) as { id: number }).id;
}

const breathe = () => new Promise<void>((r) => { setImmediate(r); });
const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);

/** Takes one answer in; resolves to how many requests were new. */
export async function ingestScan(a: UsageScanAnswer): Promise<number> {
  const sql = rawSqlite();
  const rows = a.rows ?? [];
  const { sessions, models, owners } = sql.transaction(() => ({
    sessions: (a.sessions ?? []).map((s) => sessionId(String(s[0]), String(s[1]), String(s[2] ?? ''), String(s[3] ?? '').slice(0, 400))),
    models: (a.models ?? []).map((m) => names.id('model', String(m).slice(0, 120))),
    owners: (a.owners ?? []).map((o) => names.id('owner', String(o).slice(0, 120))),
  }))();
  const put = sql.prepare(`INSERT OR IGNORE INTO usage_requests
    (key, ts, session, model, owner, sub, fast, input, output, cache_read, cache_write_5m, cache_write_1h, miss)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    sql.transaction(() => {
      for (const r of rows.slice(i, i + CHUNK)) {
        const [key, s, m, o, ts, sub, fast, ...n] = r;
        if (!Number.isSafeInteger(key) || !count(ts) || sessions[s] == null || models[m] == null) continue;
        added += put.run(key, ts, sessions[s], models[m], owners[o] ?? null, sub ? 1 : 0, fast ? 1 : 0, ...n.slice(0, 6).map(count)).changes;
      }
    })();
    await breathe();
  }
  const gauges = a.gauges ?? [];
  for (let i = 0; i < gauges.length; i += CHUNK) {
    sql.transaction(() => {
      for (const [o, ts, win, pct, resetsAt] of gauges.slice(i, i + CHUNK)) {
        if (owners[o] != null) putGauge(owners[o]!, win, ts, pct, resetsAt);
      }
    })();
    await breathe();
  }
  return added;
}

/** One reading, unless the one before it said the same. */
function putGauge(owner: number, win: number, ts: number, pct: number, resetsAt: number): void {
  if (!count(ts) || !count(win) || !Number.isFinite(pct) || !Number.isFinite(resetsAt)) return;
  const sql = rawSqlite();
  const last = sql.prepare('SELECT pct, resets_at FROM usage_gauges WHERE owner = ? AND win = ? AND ts <= ? ORDER BY ts DESC LIMIT 1')
    .get(owner, win, ts) as { pct: number; resets_at: number } | undefined;
  if (last && last.pct === pct && Math.abs(last.resets_at - resetsAt) < 900) return;
  sql.prepare('INSERT OR IGNORE INTO usage_gauges (owner, win, ts, pct, resets_at) VALUES (?, ?, ?, ?, ?)').run(owner, win, ts, pct, Math.round(resetsAt));
}

const tags = new Map<string, string | null>();
function tagId(row: AccountRow): number | null {
  // The Codex tag needs the decrypted login: once per login, not per reading.
  const key = `${row.id}:${row.accountKey}`;
  if (!tags.has(key)) tags.set(key, ownerTag(row));
  const tag = tags.get(key);
  return tag ? names.id('owner', tag) : null;
}

/** An account's reading, from a poll or a live session (accounts/engine.ts). */
export function recordAccountGauges(row: AccountRow, usage: AccountUsage): void {
  if (!usage.ok) return;
  const at = Math.max(usage.fetchedAt ?? 0, usage.windowsAt ?? 0);
  const windows: Array<[number, AccountUsage['sevenDay']]> = [[300, usage.fiveHour], [WEEK_MIN, usage.sevenDay]];
  for (const [win, w] of windows) {
    if (typeof w?.utilization !== 'number' || w.resetsAt == null) continue;
    const reset = typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(String(w.resetsAt)) / 1000;
    const owner = at && Number.isFinite(reset) ? tagId(row) : null;
    if (owner != null) putGauge(owner, win, at, w.utilization, reset);
  }
}

/** A limit reset the user spent from Charon (§14.126). */
export function recordAccountReset(row: AccountRow, ts = Date.now()): void {
  const owner = tagId(row);
  if (owner != null) rawSqlite().prepare('INSERT OR IGNORE INTO usage_resets (owner, ts) VALUES (?, ?)').run(owner, ts);
}

/** The login a session is about to run on (each start and resume): its requests
 *  are that account's from now on, whoever created the transcript. */
export function noteSessionAccount(id: string, providerConfig: unknown, at = Date.now()): void {
  try {
    const account = getAccountRow(accountProfileId(providerConfig));
    const owner = connectionConfig(typeof providerConfig === 'string' ? providerConfig : JSON.stringify(providerConfig ?? {})).customEndpoint ? names.id('owner', ENDPOINT_OWNER) : account ? tagId(account) : null;
    const sql = rawSqlite();
    const last = sql.prepare('SELECT owner FROM usage_session_accounts WHERE charon_id = ? ORDER BY since DESC LIMIT 1').get(id) as { owner: number | null } | undefined;
    if ((last?.owner ?? null) === owner) return;
    sql.prepare('INSERT OR REPLACE INTO usage_session_accounts (charon_id, since, owner) VALUES (?, ?, ?)').run(id, at, owner);
  } catch (e) { console.warn('[usage] account not noted:', e); } // never in a session's way
}

// ── Turns only the hub records ───────────────────────────────────────────────

/** Providers whose transcripts no agent scan reads: their `turn_usage` rows ARE
 *  the record. `cacheInInput` = the reported input includes what the cache served
 *  (`cursor`: turns from before Grok Build took its place). */
const HUB_RECORDED: Partial<Record<string, { cacheInInput: boolean }>> = { grok: { cacheInInput: false }, antigravity: { cacheInInput: false }, cursor: { cacheInInput: true } };
type TurnUsage = { provider?: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number | null };

/** The turn a `turn_usage` row of the session closed; `rowId` makes it unique. */
export function recordHubTurn(s: { id: string; kind: string; accountProfile?: string | null; model: string | null; cwd: string },
  rowId: number, ts: number, u: TurnUsage): void {
  const how = HUB_RECORDED[u.provider ?? s.kind];
  if (!how) return;
  const sql = rawSqlite();
  const read = count(u.cacheReadTokens); const write = count(u.cacheWriteTokens);
  const input = Math.max(0, count(u.inputTokens) - (how.cacheInInput ? read + write : 0));
  if (!input && !read && !count(u.outputTokens)) return;
  const account = s.accountProfile
    ? sql.prepare('SELECT account_key AS tag FROM provider_accounts WHERE id = ?').get(s.accountProfile) as { tag: string | null } | undefined : undefined;
  const key = Number.parseInt(createHash('sha1').update(`h:${rowId}`).digest('hex').slice(0, 13), 16);
  sql.transaction(() => {
    const session = sessionId(s.kind, `charon:${s.id}`, s.cwd, '');
    sql.prepare(`INSERT OR IGNORE INTO usage_requests
      (key, ts, session, model, owner, input, output, cache_read, cache_write_5m, cache_write_1h, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
      .run(key, ts, session, names.id('model', s.model || s.kind), account?.tag ? names.id('owner', account.tag) : null,
        input, count(u.outputTokens), read, write, showsTurnCost(asSessionProvider(s.kind)) && u.costUsd ? u.costUsd : null);
  })();
}

/** The turns the ledger missed: from before it existed, or left out by mistake. */
export function backfillHubTurns(): void {
  const sql = rawSqlite();
  const sessions = sql.prepare(`SELECT id, kind, cwd, coalesce(effective_model, model) AS model,
    json_extract(provider_config, '$.accountProfile') AS accountProfile FROM agent_sessions WHERE kind IN ('grok', 'antigravity')`)
    .all() as Array<Parameters<typeof recordHubTurn>[0]>;
  const turns = sql.prepare(`SELECT id, coalesce(ts_ms, created_at * 1000) AS ts, content FROM session_messages
    WHERE session_id = ? AND role = 'event' AND content LIKE '{"type":"turn_usage"%'`);
  for (const s of sessions) {
    for (const r of turns.all(s.id) as Array<{ id: number; ts: number; content: string }>) {
      try { recordHubTurn(s, r.id, r.ts, JSON.parse(r.content) as TurnUsage); } catch { /* one bad row */ }
    }
  }
}

// ── Charon's names ───────────────────────────────────────────────────────────

const NAMED = `SELECT s.id, s.kind, s.cwd, s.parent_session_id,
  CASE WHEN s.hidden = 1 THEN 'Hidden session' ELSE s.name END AS name,
  CASE WHEN s.kind IN ('grok', 'antigravity') THEN 'charon:' || s.id ELSE s.native_session_id END AS native
  FROM agent_sessions s`;

/** Copies the name, folder and parent of every Charon session onto its ledger
 *  row: they are read from there once the session is deleted. */
export function syncUsageSessions(): void {
  rawSqlite().prepare(`UPDATE usage_sessions SET name = c.name, cwd = c.cwd, charon_id = c.id, parent_charon_id = c.parent_session_id
    FROM (${NAMED}) c WHERE c.kind = usage_sessions.provider AND c.native = usage_sessions.native_id
      AND (usage_sessions.charon_id IS NOT c.id OR usage_sessions.name IS NOT c.name
        OR usage_sessions.parent_charon_id IS NOT c.parent_session_id OR usage_sessions.cwd != c.cwd)`).run();
}

/** Before a session is deleted: its ledger row keeps what it was called, even
 *  if its last requests are still to be read. */
export function rememberUsageSession(id: string): void {
  const c = rawSqlite().prepare(`${NAMED} WHERE s.id = ?`).get(id) as
    { id: string; kind: string; cwd: string; parent_session_id: string | null; name: string | null; native: string | null } | undefined;
  if (!c?.native) return;
  sessionId(c.kind, c.native, c.cwd, '');
  rawSqlite().prepare('UPDATE usage_sessions SET name = ?, charon_id = ?, parent_charon_id = ? WHERE provider = ? AND native_id = ?')
    .run(c.name, c.id, c.parent_session_id, c.kind, c.native);
}
