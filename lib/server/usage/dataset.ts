import type Database from 'better-sqlite3';
import { FINE_MS, HOUR_MS, WEEK_MIN, type UsageRow, type UsageStats, type UsageStatsAccount, type UsageStatsSession, type UsageWindow } from '@/lib/usageStats';
import { asSessionProvider, type SessionProvider } from '@/lib/sessionCapabilities';
import { requestCost, type ModelPrice, type RequestCost } from './pricing';
import { buildWindows, pointRate, shareWindow, type Request, type Spending } from './windows';

/**
 * The Usage view's dataset (§14.141), built off the event loop (worker.ts) on
 * a read-only connection. The ledger only grows: each build reads what was
 * added since the last (`seq`) and keeps every request in columns, so a year
 * of requests is a few dozen MB and a rebuild a fraction of a second.
 */

const DAY = 86_400_000;
/** 5-minute buckets go this far back. */
const FINE_DAYS = 8;

export type DatasetAccount = { id: string; provider: SessionProvider; number: number; name: string; tag: string | null;
  /** The requests that name no login are this account's. */
  unnamed?: boolean;
};
type Bucket = number[]; // the numeric tail of a UsageRow, costs in $
type LedgerRow = {
  seq: number; ts: number; session: number; model: number; owner: number | null; sub: number; fast: number;
  input: number; output: number; cache_read: number; cache_write_5m: number; cache_write_1h: number; miss: number; usd: number | null;
};
/** Rows read per statement: far fewer crossings than one at a time. */
const PAGE = 5000;
const COLUMNS = 'seq, ts, session, model, owner, sub, fast, input, output, cache_read, cache_write_5m, cache_write_1h, miss, usd';

/** A custom endpoint's models do not eat a login's limit. */
const FAMILY: Partial<Record<string, RegExp>> = { claude: /^claude/, codex: /^(gpt|codex|o\d)/ };

/** The project a folder belongs to: the name right under the usual roots. */
export function projectOf(cwd: string): string {
  const clean = cwd.split(/\/\.(?:claude|charon|codex|worktrees)(?:\/|$)/)[0]!;
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return cwd ? '/' : '?';
  let i = 0;
  if (parts[0] === 'root') i = 1;
  else if (parts[0] === 'home' || parts[0] === 'Users') i = 2;
  else if (parts[0] === 'var' && parts[1] === 'www') i = 2;
  else if (['srv', 'opt', 'tmp', 'mnt', 'data', 'workspace'].includes(parts[0]!)) i = 1;
  const home = parts[0] === 'root' || parts[0] === 'home' || parts[0] === 'Users';
  return parts[i] ?? (home ? '~' : parts[parts.length - 1]!);
}

/** A transcript's own title, one line. A sub-session opens on its parent's
 *  message: whose, and what it asked. */
export function readTitle(raw: string): { title: string; from: string | null } {
  const peer = /^<charon-peer[^>]*\bfrom="@([a-z0-9-]+)"[^>]*>?/.exec(raw);
  const text = raw.startsWith('<charon-peer') ? raw.replace(/^<charon-peer[^>]*>?/, '') : raw;
  return { title: text.replace(/[*#`_]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80), from: peer?.[1] ?? null };
}

/** What a request is counted under: ledger ids, `owner` 0 = none named. */
type Who = { session: number; model: number; owner: number; sub: number };
/** Buckets by time index and `Who` (its index): one number, so a request costs no string. */
const WHO_MAX = 2 ** 24;
const keyOf = (t: number, who: number) => t * WHO_MAX + who;
const timeOfKey = (key: number) => Math.floor(key / WHO_MAX);
const whoOfKey = (key: number) => key % WHO_MAX;

/** Growable typed column. */
class Column<T extends Float64Array | Int32Array> {
  data: T;
  constructor(private make: (n: number) => T) { this.data = make(1 << 16); }
  set(i: number, v: number) {
    if (i >= this.data.length) { const next = this.make(this.data.length * 2); next.set(this.data as never); this.data = next; }
    this.data[i] = v;
  }
}

export class UsageLedger {
  private lastSeq = 0;
  private n = 0;
  private ts = new Column((n) => new Float64Array(n));
  private cost = new Column((n) => new Float64Array(n));
  private who = new Column((n) => new Int32Array(n));
  private whos: Who[] = [];
  private whoAt = new Map<string, number>();
  /** Request indexes of each owner (0 = none), by time. */
  private byOwner = new Map<number, { idx: number[]; sorted: boolean }>();
  private hours = new Map<number, Bucket>();
  private fine = new Map<number, Bucket>();
  private slices = new Set<number>();
  private activity = new Map<number, number>();
  private prices = new Map<number, Array<{ since: number; price: ModelPrice }>>();
  private priceRev = '';
  private names = new Map<number, string>();
  /** Per ledger session, the logins it ran on, oldest first (usage_session_accounts). */
  private ranOn = new Map<number, Array<{ since: number; owner: number | null }>>();
  private ranOnRev = new Set<string>();
  private lastTs = new Map<number, number>();

  constructor(private db: Database.Database) {}

  /** Cheap identity of what `build` would answer. */
  rev(accounts: DatasetAccount[], now: number): string {
    const one = (sql: string) => Object.values(this.db.prepare(sql).get() as object).join(',');
    return [one('SELECT max(seq) FROM usage_requests'), one('SELECT count(*), max(ts) FROM usage_gauges'), one('SELECT count(*) FROM usage_resets'),
      one('SELECT count(*), max(since) FROM usage_session_accounts'),
      one('SELECT count(*), max(since) FROM usage_prices'),
      one(`SELECT count(*), sum(archived), sum(length(coalesce(name, ''))), count(parent_session_id), count(native_session_id), sum(hidden) FROM agent_sessions`),
      accounts.map((a) => `${a.id}${a.number}${a.name}`).join(), Math.floor(now / FINE_MS)].join('|');
  }

  private reset(): void {
    this.lastSeq = 0; this.n = 0;
    this.whos = []; this.whoAt.clear(); this.lastTs.clear();
    this.byOwner.clear(); this.hours.clear(); this.fine.clear(); this.slices.clear(); this.activity.clear();
  }

  private loadPrices(): void {
    const rows = this.db.prepare(`SELECT n.id, p.since, p.price FROM usage_prices p JOIN usage_names n ON n.kind = 'model' AND n.name = p.model ORDER BY p.since`)
      .all() as Array<{ id: number; since: number; price: string }>;
    const rev = rows.map((r) => `${r.id}:${r.since}`).join();
    if (rev === this.priceRev) return;
    // A price learnt later applies to what was already counted: start over.
    this.reset();
    this.priceRev = rev;
    this.prices.clear();
    for (const r of rows) {
      const list = this.prices.get(r.id) ?? [];
      list.push({ since: r.since, price: JSON.parse(r.price) as ModelPrice });
      this.prices.set(r.id, list);
    }
  }

  private loadSessionAccounts(): void {
    const rows = this.db.prepare(`SELECT u.id AS session, a.since, a.owner FROM usage_session_accounts a JOIN usage_sessions u ON u.charon_id = a.charon_id ORDER BY a.since`)
      .all() as Array<{ session: number; since: number; owner: number | null }>;
    this.ranOn.clear();
    let late = false;
    for (const { session, since, owner } of rows) {
      const list = this.ranOn.get(session);
      if (list) list.push({ since, owner }); else this.ranOn.set(session, [{ since, owner }]);
      const key = `${session}|${since}|${owner}`;
      if (this.ranOnRev.has(key)) continue;
      this.ranOnRev.add(key);
      late ||= (this.lastTs.get(session) ?? 0) >= since;
    }
    // Learnt after its requests were counted under another login: start over.
    if (late) this.reset();
  }
  /** Whose limit a request ate: the account Charon ran the session on, else
   *  the login its transcript names. 0 = none. */
  private ownerOf(r: LedgerRow): number {
    return this.ranOn.get(r.session)?.findLast((x) => x.since <= r.ts)?.owner ?? r.owner ?? 0;
  }

  private costOf(r: LedgerRow): RequestCost {
    const list = this.prices.get(r.model);
    const price = list ? (list.findLast((p) => p.since <= r.ts) ?? list[0]!).price : null;
    const c = price ? requestCost(price, { input: r.input, output: r.output, read: r.cache_read, write5m: r.cache_write_5m, write1h: r.cache_write_1h, miss: r.miss, fast: r.fast === 1 })
      : { input: 0, output: 0, read: 0, write: 0, noCache: 0, miss: 0 };
    if (r.usd == null) return c;
    // The provider's own bill, split as the list price would.
    const list$ = c.input + c.output + c.read + c.write;
    if (!list$) return { ...c, output: r.usd, noCache: r.usd };
    const k = r.usd / list$;
    return { input: c.input * k, output: c.output * k, read: c.read * k, write: c.write * k, noCache: c.noCache * k, miss: c.miss * k };
  }

  private static tail(r: LedgerRow, c: RequestCost): Bucket {
    return [r.input, r.output, r.cache_read, r.cache_write_5m + r.cache_write_1h, 1, c.input, c.output, c.read, c.write, c.noCache, c.miss, r.miss > 0 ? 1 : 0];
  }
  private static add<K>(map: Map<K, Bucket>, key: K, v: Bucket): void {
    const b = map.get(key);
    if (!b) { map.set(key, v.slice()); return; }
    for (let i = 0; i < v.length; i++) b[i]! += v[i]!;
  }
  private whoIs(session: number, model: number, owner: number, sub: number): number {
    const key = `${session}|${model}|${owner}|${sub}`;
    let i = this.whoAt.get(key);
    if (i == null) this.whoAt.set(key, i = this.whos.push({ session, model, owner, sub }) - 1);
    return i;
  }

  /** Reads what the ledger gained. */
  private load(fineFrom: number): void {
    this.loadPrices();
    this.loadSessionAccounts();
    let who = -1; let opener = -1; let last: Who | undefined;
    const page = this.db.prepare(`SELECT ${COLUMNS} FROM usage_requests WHERE seq > ? ORDER BY seq LIMIT ${PAGE}`);
    for (let rows = page.all(this.lastSeq) as LedgerRow[]; rows.length; rows = page.all(this.lastSeq) as LedgerRow[]) for (const r of rows) {
      const c = this.costOf(r);
      const i = this.n++;
      this.lastSeq = r.seq;
      const owner = this.ownerOf(r);
      if (r.ts > (this.lastTs.get(r.session) ?? 0)) this.lastTs.set(r.session, r.ts);
      // A transcript's requests follow one another: mostly the same as the last.
      if (!last || last.session !== r.session || last.model !== r.model || last.owner !== owner || last.sub !== r.sub) {
        who = this.whoIs(r.session, r.model, owner, r.sub);
        opener = r.sub ? this.whoIs(r.session, r.model, owner, 0) : who;
        last = this.whos[who];
      }
      this.ts.set(i, r.ts); this.cost.set(i, c.input + c.output + c.read + c.write); this.who.set(i, who);
      let own = this.byOwner.get(owner);
      if (!own) this.byOwner.set(owner, own = { idx: [], sorted: true });
      if (own.idx.length && this.ts.data[own.idx[own.idx.length - 1]!]! > r.ts) own.sorted = false;
      own.idx.push(i);
      const tail = UsageLedger.tail(r, c);
      UsageLedger.add(this.hours, keyOf(Math.floor(r.ts / HOUR_MS), who), tail);
      const slice = Math.floor(r.ts / FINE_MS);
      if (slice >= fineFrom) UsageLedger.add(this.fine, keyOf(slice, who), tail);
      // A 5-minute slice of a session counts once, for whoever opened it.
      const at = slice * 1e6 + r.session;
      if (!this.slices.has(at)) {
        this.slices.add(at);
        const k = keyOf(Math.floor(slice / 12), opener);
        this.activity.set(k, (this.activity.get(k) ?? 0) + 1);
      }
    }
    for (const k of this.fine.keys()) if (timeOfKey(k) < fineFrom) this.fine.delete(k);
  }

  /** The owners' requests, by time. */
  private ownersIndex(owners: number[]): ArrayLike<number> {
    const ts = this.ts.data;
    for (const o of owners) {
      const own = this.byOwner.get(o);
      if (own && !own.sorted) { own.idx.sort((a, b) => ts[a]! - ts[b]!); own.sorted = true; }
    }
    const lists = owners.map((o) => this.byOwner.get(o)?.idx ?? []).filter((l) => l.length);
    return lists.reduce((a, b) => {
      const out = new Array<number>(a.length + b.length);
      for (let i = 0, j = 0, n = 0; n < out.length; n++) out[n] = j >= b.length || (i < a.length && ts[a[i]!]! <= ts[b[j]!]!) ? a[i++]! : b[j++]!;
      return out;
    }, [] as number[]);
  }

  build(accounts: DatasetAccount[], now: number): UsageStats {
    const rev = this.rev(accounts, now);
    const fineFrom = Math.floor((now - FINE_DAYS * DAY) / HOUR_MS) * (HOUR_MS / FINE_MS);
    this.load(fineFrom);
    const db = this.db;
    this.names = new Map((db.prepare('SELECT id, name FROM usage_names').all() as Array<{ id: number; name: string }>).map((r) => [r.id, r.name]));

    // ── Sessions: the ledger's, under the name and parent Charon gives them ──
    type LedgerSession = { id: number; provider: string; native_id: string; cwd: string; title: string; name: string | null; charon_id: string | null; parent_charon_id: string | null };
    type LiveSession = { id: string; kind: string; name: string | null; cwd: string; archived: number; hidden: number; parent: string | null; native: string | null; handle: string | null };
    const live = db.prepare(`SELECT id, kind, name, cwd, archived, hidden, parent_session_id AS parent, handle,
      CASE WHEN kind IN ('grok', 'antigravity') THEN 'charon:' || id ELSE native_session_id END AS native FROM agent_sessions`).all() as LiveSession[];
    const byNative = new Map(live.filter((s) => s.native).map((s) => [`${s.kind}:${s.native}`, s]));
    const byId = new Map(live.map((s) => [s.id, s]));
    const byHandle = new Map(live.filter((s) => s.handle).map((s) => [s.handle!, s.id]));
    const sessions: UsageStatsSession[] = [];
    const parents: Array<string | null> = [];
    const charonAt = new Map<string, number>(); // Charon id → index
    const at = new Map<number, number>(); // ledger id → index
    const tagAt = new Map<string, number>();
    accounts.forEach((a, i) => { if (a.tag) tagAt.set(a.tag, i); });
    const ledgerSessions = db.prepare('SELECT * FROM usage_sessions').all() as LedgerSession[];
    // A login this hub does not hold is someone else's use of a shared machine
    // (another hub, another person): not counted, unless Charon ran it.
    const ours = new Set(ledgerSessions.filter((u) => u.charon_id || byNative.has(`${u.provider}:${u.native_id}`)
      || accounts.some((a) => a.provider === u.provider && !a.tag)).map((u) => u.id));
    const foreign = (owner: number, session: number) => owner > 0 && !ours.has(session) && !tagAt.has(this.names.get(owner) ?? '') && this.names.get(owner) !== 'endpoint';
    const used = new Set<number>();
    for (const k of this.hours.keys()) { const w = this.whos[whoOfKey(k)]!; if (!foreign(w.owner, w.session)) used.add(w.session); }
    const push = (key: string | null, s: UsageStatsSession, parent: string | null): number => {
      const i = sessions.push(s) - 1;
      parents.push(parent);
      if (key) charonAt.set(key, i);
      return i;
    };
    const ofCharon = (s: LiveSession): UsageStatsSession => ({
      key: s.id, name: s.hidden ? 'Hidden session' : s.name ?? '', provider: asSessionProvider(s.kind), project: projectOf(s.cwd),
      id: s.id, ...(s.archived ? { archived: true as const } : {}),
    });
    for (const u of ledgerSessions) {
      if (!used.has(u.id)) continue;
      const own = byNative.get(`${u.provider}:${u.native_id}`) ?? (u.charon_id ? byId.get(u.charon_id) : undefined);
      const charon = own?.id ?? u.charon_id;
      const known = charon ? charonAt.get(charon) : undefined;
      if (known != null) { at.set(u.id, known); continue; }
      if (own) { at.set(u.id, push(own.id, ofCharon(own), own.parent)); continue; }
      const t = readTitle(u.title);
      at.set(u.id, push(charon, { key: charon ?? `l${u.id}`, name: u.name || t.title, provider: asSessionProvider(u.provider), project: projectOf(u.cwd) },
        u.parent_charon_id ?? (t.from ? byHandle.get(t.from) ?? null : null)));
    }
    for (let i = 0; i < sessions.length; i++) { // grows: a parent may have used nothing itself
      const id = parents[i];
      if (!id) continue;
      let p = charonAt.get(id);
      const row = byId.get(id);
      if (p == null && row) p = push(row.id, ofCharon(row), row.parent);
      if (p != null && p !== i) sessions[i]!.parent = p;
    }

    // ── Accounts ──
    const accs: UsageStatsAccount[] = accounts.map((a) => ({ id: a.id, provider: a.provider, number: a.number, name: a.name }));
    const extra = new Map<string, number>();
    const other = (id: string, provider: SessionProvider | null, name: string): number => {
      let i = extra.get(id);
      if (i == null) { i = accs.push({ id, provider, number: 1, name }) - 1; extra.set(id, i); }
      return i;
    };
    const providerOf = (ledgerSession: number) => sessions[at.get(ledgerSession)!]!.provider;
    // A login the transcript does not name: the provider's only one, or the
    // one the settings say.
    const unnamedOf = (provider: SessionProvider): number | undefined => {
      const mine = accounts.flatMap((a, n) => (a.provider === provider ? [n] : []));
      return mine.length === 1 ? mine[0] : mine.find((n) => accounts[n]!.unnamed);
    };
    const resolved = new Map<string, number>();
    const account = (owner: number, session: number, model: number): number => {
      const provider = providerOf(session);
      const key = `${owner}|${provider}|${model}`;
      let i = resolved.get(key);
      if (i != null) return i;
      const tag = owner ? this.names.get(owner) ?? '' : '';
      if (tag === 'endpoint' || (FAMILY[provider] && !FAMILY[provider]!.test(this.names.get(model) ?? ''))) i = other('endpoint', null, 'Custom endpoints');
      else if (tagAt.has(tag)) i = tagAt.get(tag)!;
      else if (!tag && unnamedOf(provider) != null) i = unnamedOf(provider)!;
      else i = other(`${provider}:?`, provider, 'Other login');
      resolved.set(key, i);
      return i;
    };

    // ── Windows ──
    const windows: Record<number, UsageWindow[]> = {};
    const moved: Array<{ from: number; until: number; account: number }> = [];
    const ownerOfTag = new Map([...this.names].map(([id, name]) => [name, id]));
    accounts.forEach((a, ai) => {
      const owner = a.tag ? ownerOfTag.get(a.tag) : undefined;
      if (owner == null) return;
      const readings = (db.prepare('SELECT ts, pct, resets_at AS due FROM usage_gauges WHERE owner = ? AND win BETWEEN ? AND ? ORDER BY ts')
        .all(owner, WEEK_MIN - 60, WEEK_MIN + 60) as Array<{ ts: number; pct: number; due: number }>).map((r) => ({ ...r, ts: r.ts / 1000 }));
      if (!readings.length) return;
      const resets = (db.prepare('SELECT ts FROM usage_resets WHERE owner = ?').all(owner) as Array<{ ts: number }>).map((r) => r.ts / 1000);
      const owners = unnamedOf(a.provider) === ai ? [owner, 0] : [owner];
      const listed = this.ownersIndex(owners);
      const mine = this.whos.map((w) => owners.includes(w.owner) && account(owner, w.session, w.model) === ai && providerOf(w.session) === a.provider);
      const who = this.who.data;
      const idx: number[] = [];
      for (let n = 0; n < listed.length; n++) if (mine[who[listed[n]!]!]) idx.push(listed[n]!);
      const times = new Float64Array(idx.length);
      const total = new Float64Array(idx.length);
      let sum = 0;
      for (let n = 0; n < idx.length; n++) { times[n] = this.ts.data[idx[n]!]! / 1000; total[n] = sum += this.cost.data[idx[n]!]!; }
      const after = (t: number) => { let lo = 0; let hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m]! <= t) lo = m + 1; else hi = m; } return lo; };
      const spending: Spending = {
        upTo: (t) => { const n = after(t); return n ? total[n - 1]! : 0; },
        timeOf: (v) => { let lo = 0; let hi = total.length; while (lo < hi) { const m = (lo + hi) >> 1; if (total[m]! < v) lo = m + 1; else hi = m; } return times[Math.min(lo, times.length - 1)] ?? 0; },
      };
      const built = buildWindows(readings, resets, now / 1000, spending, a.provider === 'claude');
      const rate = pointRate(built, spending);
      windows[ai] = built.map((w, wi) => {
        const requests: Request[] = [];
        for (let n = after(w.start); n < idx.length && times[n]! <= w.end; n++) {
          const w = this.whos[who[idx[n]!]!]!;
          requests.push({ ts: times[n]!, session: at.get(w.session)!, model: w.model, cost: this.cost.data[idx[n]!]! });
        }
        const r = shareWindow(w, requests, rate, wi < built.length - 1);
        if ((w.start * 1000) % HOUR_MS) moved.push({ from: Math.floor(w.start / 3600) * HOUR_MS, until: w.start * 1000, account: ai });
        return {
          start: w.start, end: w.end, due: w.due, pct: round(r.pct, 1), estimated: round(r.estimated, 1), early: w.early, you: w.you, live: w.live, cost: round(r.cost, 2),
          rows: r.shares.filter((s) => s.pct >= 0.002 || s.cost >= 0.0005).sort((x, y) => x.hour - y.hour)
            .map((s) => [s.hour, s.session, s.model, round(s.pct, 3), Math.round(s.cost * 100)]),
        } satisfies UsageWindow;
      }).filter((w) => w.pct >= 0.5 || w.cost >= 1 || w.live);
    });

    // ── Rows ──
    // What an account spent in the hour of a reset but before it belongs to the
    // window that ended: it moves one bucket back, so a period that starts at
    // the reset counts exactly what the limit does.
    const hours = new Map(this.hours);
    const fine = new Map(this.fine);
    for (const m of moved) {
      for (const raw of db.prepare(`SELECT ${COLUMNS} FROM usage_requests WHERE ts >= ? AND ts < ?`).all(m.from, m.until) as LedgerRow[]) {
        const owner = this.ownerOf(raw);
        if (raw.seq > this.lastSeq || foreign(owner, raw.session) || account(owner, raw.session, raw.model) !== m.account) continue;
        const tail = UsageLedger.tail(raw, this.costOf(raw));
        const w = this.whoIs(raw.session, raw.model, owner, raw.sub);
        const h = Math.floor(raw.ts / HOUR_MS);
        shift(hours, keyOf(h, w), keyOf(h - 1, w), tail);
        const f = Math.floor(raw.ts / FINE_MS);
        if (f === Math.floor(m.until / FINE_MS) && f > fineFrom) shift(fine, keyOf(f, w), keyOf(f - 1, w), tail);
      }
    }
    const models = [...new Set([...this.hours.keys()].map((k) => this.whos[whoOfKey(k)]!.model))];
    const modelAt = new Map(models.map((id, i) => [id, i]));
    const pack = (map: Map<number, Bucket>): UsageRow[] => {
      const merged = new Map<string, Bucket>();
      for (const [k, v] of map) {
        if (v[4]! < 1) continue;
        const { session: s, model: m, owner: o, sub } = this.whos[whoOfKey(k)]!;
        if (foreign(o, s)) continue;
        UsageLedger.add(merged, `${timeOfKey(k)}|${at.get(s)}|${modelAt.get(m)}|${account(o, s, m)}|${sub}`, v);
      }
      return [...merged].map(([k, v]) => [...k.split('|').map(Number), ...v.slice(0, 5).map(Math.round), ...v.slice(5, 11).map((x) => Math.round(x * 1e4)), Math.round(v[11]!)] as unknown as UsageRow)
        .sort((a, b) => a[0] - b[0]);
    };
    const activity = new Map<string, number>();
    for (const [k, n] of this.activity) {
      const { session: s, model: m, owner: o } = this.whos[whoOfKey(k)]!;
      if (foreign(o, s)) continue;
      const key = `${timeOfKey(k)}|${at.get(s)}|${modelAt.get(m)}|${account(o, s, m)}`;
      activity.set(key, (activity.get(key) ?? 0) + n);
    }
    for (const list of Object.values(windows)) for (const w of list) for (const r of w.rows) if (r[2] >= 0) r[2] = modelAt.get(r[2])!;
    return {
      rev, now, fineFrom, sessions, models: models.map((id) => this.names.get(id) ?? '?'), accounts: accs,
      hours: pack(hours), fine: pack(fine),
      activity: [...activity].map(([k, n]) => [...k.split('|').map(Number), n] as unknown as UsageStats['activity'][number]).sort((a, b) => a[0] - b[0]),
      windows, unpriced: models.flatMap((id, i) => (this.prices.has(id) ? [] : [i])),
    };
  }
}

const round = (v: number, d: number) => { const k = 10 ** d; return Math.round(v * k) / k; };

function shift(map: Map<number, Bucket>, from: number, to: number, v: Bucket): void {
  const a = map.get(from);
  if (a) map.set(from, a.map((x, i) => x - v[i]!));
  const b = map.get(to);
  map.set(to, b ? b.map((x, i) => x + v[i]!) : [...v]);
}
