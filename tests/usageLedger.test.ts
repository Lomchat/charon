// The usage ledger (§14.141). What would be wrong without anyone noticing:
// a request counted twice, a limit's points given to the wrong week or lost,
// a price that ignores its context tier or never arrives.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { findPrice, requestCost } from '@/lib/server/usage/pricing';
import { INITIAL, resolveRange, totalsOf, windowsOf } from '@/app/usage/usageModel';
import { buildWindows, pointRate, shareWindow, WEEK_S, type Request, type Spending } from '@/lib/server/usage/windows';

vi.mock('server-only', () => ({}));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charon-usage-'));
process.env.DATABASE_URL = path.join(dir, 'usage.db');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const H = 3600;
const T = 1_800_000_000 - (1_800_000_000 % (24 * H));
const spendingOf = (reqs: Request[]): Spending => ({
  upTo: (t) => reqs.reduce((s, r) => (r.ts <= t ? s + r.cost : s), 0),
  timeOf: (v) => { let s = 0; for (const r of reqs) { s += r.cost; if (s >= v) return r.ts; } return reqs[reqs.length - 1]?.ts ?? 0; },
});
/** `perHour` $ every hour of [from, to) by `session`. */
const work = (from: number, to: number, perHour: number, session = 0): Request[] =>
  Array.from({ length: (to - from) / H }, (_, i) => ({ ts: from + i * H + 60, session, model: 0, cost: perHour }));

describe('weekly windows', () => {
  it('a limit reset by hand splits the week; the points add up to the gauge, by session', () => {
    const due = T + WEEK_S;
    const claim = T + 48 * H;
    const reqs = [...work(T, T + 40 * H, 2, 1), ...work(T + 40 * H, claim, 10, 2), ...work(claim, claim + 20 * H, 5, 3)];
    const spending = spendingOf(reqs);
    const now = claim + 20 * H;
    const readings = [
      { ts: T + 20 * H, pct: 20, due }, { ts: T + 40 * H, pct: 40, due }, { ts: claim - 60, pct: 80, due },
      { ts: claim + 600, pct: 0, due }, { ts: claim + 10 * H, pct: 25, due }, { ts: now - 60, pct: 50, due },
    ];
    const [first, second, ...rest] = buildWindows(readings, [claim], now, spending, true);
    expect(rest).toEqual([]);
    expect([first!.start, first!.end, first!.early, first!.you]).toEqual([T, claim, true, true]);
    expect([second!.start, second!.end, second!.early, second!.live]).toEqual([claim, now, false, true]);
    const a = shareWindow(first!, reqs.filter((r) => r.ts > first!.start && r.ts <= first!.end), pointRate([first!, second!], spending), true);
    const by = (s: typeof a, id: number) => s.shares.filter((x) => x.session === id).reduce((n, x) => n + x.pct, 0);
    expect(by(a, 1)).toBeCloseTo(40, 5);
    expect(by(a, 2)).toBeCloseTo(40, 5);
    expect(a.shares.reduce((n, x) => n + x.pct, 0)).toBeCloseTo(a.pct, 5);
  });

  it('a late reading from another session is no reset, and an unread week is still a week', () => {
    const due = T + WEEK_S;
    const reqs = work(T, T + 3 * WEEK_S, 1);
    const readings = [
      { ts: T + 10 * H, pct: 10, due }, { ts: T + 50 * H, pct: 50, due },
      { ts: T + 51 * H, pct: 44, due }, { ts: T + 52 * H, pct: 52, due }, // stale, then right again
      { ts: T + 2 * WEEK_S + 10 * H, pct: 10, due: due + 2 * WEEK_S },
    ];
    const now = T + 2 * WEEK_S + 11 * H;
    const w = buildWindows(readings, [], now, spendingOf(reqs), true);
    expect(w.map((x) => [(x.start - T) / WEEK_S, x.early])).toEqual([[0, false], [1, false], [2, false]]);
    // What nobody read is worked out from what was spent.
    const unread = shareWindow(w[1]!, reqs.filter((r) => r.ts > w[1]!.start && r.ts <= w[1]!.end), pointRate(w, spendingOf(reqs)), true);
    expect(unread.estimated).toBe(100);
  });

  it('points nothing explains go elsewhere, never to the sessions seen here', () => {
    const due = T + WEEK_S;
    const reqs = work(T, T + 30 * H, 1, 7);
    const readings = [{ ts: T + 30 * H, pct: 30, due }, { ts: T + 60 * H, pct: 60, due }];
    const spending = spendingOf(reqs);
    const [w] = buildWindows(readings, [], T + 61 * H, spending, true);
    const s = shareWindow(w!, reqs, 1, false);
    expect(s.shares.filter((x) => x.session === 7).reduce((n, x) => n + x.pct, 0)).toBeCloseTo(30, 5);
    expect(s.shares.filter((x) => x.session === -1).reduce((n, x) => n + x.pct, 0)).toBeCloseTo(30, 5);
  });
});

describe('list prices', () => {
  const catalog = {
    anthropic: { models: { 'claude-x': { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } } } },
    reseller: { models: { 'claude-x': { cost: { input: 99, output: 99 } } } },
    openai: { models: { 'gpt-x': { cost: { input: 2, output: 10, cache_read: 0.1, tiers: [{ input: 4, output: 15, cache_read: 0.2, tier: { type: 'context', size: 272_000 } }] } } } },
  };
  it("takes the maker's price, whatever suffix the model carries", () => {
    expect(findPrice(catalog, 'claude-x-20260101[1m]')).toMatchObject({ input: 4, output: 20 });
    expect(findPrice(catalog, 'nobody-knows')).toBeNull();
  });
  it('counts a 1-hour cache write twice the input, fast mode twice all, and a long prompt at its tier', () => {
    const t = { input: 0, output: 0, read: 0, write5m: 0, write1h: 1e6, miss: 0, fast: false };
    const claude = findPrice(catalog, 'claude-x')!;
    expect(requestCost(claude, t).write).toBeCloseTo(8);
    expect(requestCost(claude, { ...t, fast: true }).write).toBeCloseTo(16);
    expect(requestCost(findPrice(catalog, 'gpt-x')!, { ...t, write1h: 0, input: 200_000, read: 80_000 }).input).toBeCloseTo(200_000 * 4 / 1e6);
  });
});

describe('the ledger', () => {
  let store: typeof import('@/lib/server/usage/store');
  let dataset: typeof import('@/lib/server/usage/dataset');
  let sql: Database.Database;
  const ts = T * 1000;
  const answer = (more: object = {}) => ({
    ok: true, token: 't', more: false, sessions: [['claude', 'n1', '/srv/app/src', 'Mine'], ['claude', 'n2', '/srv/other', '']],
    models: ['claude-x'], owners: ['login-a'],
    rows: [[1, 0, 0, 0, ts, 0, 0, 10, 100, 1000, 0, 50, 0], [2, 1, 0, -1, ts + 5, 1, 0, 1, 7, 0, 0, 0, 0]], gauges: [], ...more,
  }) as never;

  beforeAll(async () => {
    const db = new Database(process.env.DATABASE_URL!);
    migrate(drizzle(db), { migrationsFolder: 'drizzle' });
    db.close();
    store = await import('@/lib/server/usage/store');
    dataset = await import('@/lib/server/usage/dataset');
    sql = (await import('@/lib/db')).rawSqlite();
    sql.prepare("INSERT INTO vps (id, name, ip, ssh_user) VALUES ('v', 'v', 'x', 'x')").run();
    sql.prepare("INSERT INTO agent_sessions (id, native_session_id, vps_id, cwd, name, status, kind) VALUES ('s1', 'n1', 'v', '/srv/app', 'Named here', 'active', 'claude')").run();
  });

  const accounts = [{ id: 'A', provider: 'claude' as const, number: 1, name: 'Claude', tag: 'login-a' }];
  const build = () => new dataset.UsageLedger(sql).build(accounts, ts + 60_000);

  it('reads the same request twice, counts it once', async () => {
    expect(await store.ingestScan(answer())).toBe(2);
    expect(await store.ingestScan(answer())).toBe(0);
    const d = build();
    expect(d.hours.reduce((n, r) => n + r[9], 0)).toBe(2);
    expect(d.accounts[d.hours[0]![3]]!.id).toBe('A'); // the only login: unnamed requests are its own
  });

  it("counts a session on the account it runs on, not on the one that created its transcript", async () => {
    const account = sql.prepare(`INSERT INTO provider_accounts (id, provider, name, account_key, credentials) VALUES (?, 'claude', '', ?, '')`);
    account.run('aaaaaaaaaaaaaaaa', 'login-a'); account.run('bbbbbbbbbbbbbbbb', 'login-b');
    sql.prepare("INSERT INTO agent_sessions (id, native_session_id, vps_id, cwd, name, status, kind) VALUES ('s9', 'n9', 'v', '/srv/app', 'Moved', 'active', 'claude')").run();
    const both = [...accounts, { id: 'B', provider: 'claude' as const, number: 2, name: 'Claude 2', tag: 'login-b' }];
    const row = (key: number, at: number) => [key, 0, 0, 0, at, 0, 0, 1, 1, 0, 0, 0, 0];
    const ledger = new dataset.UsageLedger(sql);
    const counted = () => { const d = ledger.build(both, ts + 60_000); return d.hours.flatMap((r) => (d.sessions[r[1]]!.name === 'Moved' ? [[d.accounts[r[3]]!.id, r[9]]] : [])).sort(); };
    store.noteSessionAccount('s9', { accountProfile: 'aaaaaaaaaaaaaaaa' }, ts);
    await store.ingestScan(answer({ sessions: [['claude', 'n9', '/srv/app', '']], rows: [row(90, ts + 10), row(91, ts + 30)] }));
    store.syncUsageSessions();
    expect(counted()).toEqual([['A', 2]]);
    // The switch is learnt after a request it covers was already counted.
    store.noteSessionAccount('s9', { accountProfile: 'bbbbbbbbbbbbbbbb' }, ts + 20);
    expect(counted()).toEqual([['A', 1], ['B', 1]]);
    sql.prepare("DELETE FROM usage_requests WHERE key IN (90, 91)").run();
    sql.prepare("DELETE FROM agent_sessions WHERE id = 's9'").run();
    sql.prepare("DELETE FROM provider_accounts").run();
  });

  it("records the turns of every provider no transcript scan reads", () => {
    const n = () => (sql.prepare("SELECT count(*) n FROM usage_requests WHERE session IN (SELECT id FROM usage_sessions WHERE native_id LIKE 'charon:%')").get() as { n: number }).n;
    for (const [i, kind] of ['grok', 'antigravity'].entries()) store.recordHubTurn({ id: `h${i}`, kind, model: null, cwd: '/srv/app' }, 900 + i, ts, { inputTokens: 5, outputTokens: 5, cacheReadTokens: 50 });
    expect(n()).toBe(2);
    expect(sql.prepare("SELECT DISTINCT input FROM usage_requests WHERE cache_read = 50").all()).toEqual([{ input: 5 }]);
    sql.prepare("DELETE FROM usage_requests WHERE cache_read = 50").run();
  });

  it("leaves out a login this hub does not hold: someone else's use of a shared machine", async () => {
    await store.ingestScan(answer({ sessions: [['claude', 'theirs', '/srv/secret', 'Not yours']], owners: ['login-b'], rows: [[3, 0, 0, 0, ts + 9, 0, 0, 1, 1, 0, 0, 0, 0]] }));
    const d = build();
    expect(d.hours.reduce((n, r) => n + r[9], 0)).toBe(2);
    expect(JSON.stringify(d)).not.toContain('Not yours');
  });

  it('the period since a reset counts what its window does, to the request', async () => {
    const reset = T + 100 * H + 1234; // mid-hour, mid-bucket
    const row = (key: number, at: number, out: number) => [key, 0, 0, 0, at * 1000, 0, 0, 0, out, 0, 0, 0, 0];
    sql.prepare("INSERT OR IGNORE INTO usage_prices (model, since, price) VALUES ('gpt-x', 0, ?)").run(JSON.stringify({ input: 1, output: 1, read: 1, write: 1 }));
    await store.ingestScan(answer({
      sessions: [['codex', 'n3', '/srv/x', '']], models: ['gpt-x'], owners: ['login-x'],
      rows: [row(10, T + 60 * H, 3e6), row(11, reset - 100, 2e6), row(12, reset + 100, 5e6), row(13, reset + 3 * H, 1e6)],
      gauges: [[0, (T + 60 * H + 60) * 1000, 10080, 30, T + WEEK_S], [0, (reset - 60) * 1000, 10080, 50, T + WEEK_S], [0, (reset + 3 * H + 60) * 1000, 10080, 60, reset + WEEK_S]],
    }));
    const now = (reset + 4 * H) * 1000;
    const d = new dataset.UsageLedger(sql).build([{ id: 'X', provider: 'codex', number: 1, name: 'Codex', tag: 'login-x' }], now);
    const last = windowsOf(d, 'X')!.at(-1)!;
    expect(last.cost).toBeCloseTo(6, 5);
    const range = resolveRange(d, { ...INITIAL, period: 'current', filters: { account: 'X' } });
    expect(totalsOf(d, { account: 'X' }, range.from, range.to).cost).toBeCloseTo(6, 5);
    // …and one that ends at the reset, what the window before it does.
    const before = windowsOf(d, 'X')!.at(-2)!;
    expect(totalsOf(d, { account: 'X' }, before.start * 1000, before.end * 1000).cost).toBeCloseTo(before.cost, 5);
  });

  it('a deleted session keeps its use and its name; a price learnt later applies to the past', async () => {
    store.rememberUsageSession('s1');
    sql.prepare("DELETE FROM agent_sessions WHERE id = 's1'").run();
    const ledger = new dataset.UsageLedger(sql);
    const before = ledger.build(accounts, ts + 60_000);
    expect(before.sessions.find((s) => s.name === 'Named here')).toMatchObject({ project: 'app' });
    expect(before.sessions.find((s) => s.name === 'Named here')!.id).toBeUndefined();
    expect(before.unpriced.map((i) => before.models[i])).toEqual(['claude-x']);
    sql.prepare('INSERT INTO usage_prices (model, since, price) VALUES (?, 0, ?)')
      .run('claude-x', JSON.stringify({ input: 4, output: 20, read: 0.2, write: 5 }));
    const row = ledger.build(accounts, ts + 60_000).hours.find((r) => r[6] === 100)!;
    expect(row[11]).toBe(Math.round(100 * 20 / 1e6 * 1e4));
  });
});
