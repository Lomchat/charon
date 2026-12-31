import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

// Sub-sessions (charon_peer start_sub_session): the mode ceiling, the depth and
// live-children limits, and a deleted parent taking its subtree along.

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/seed', () => ({ seedInitialData: () => {} }));
vi.mock('@/lib/server/hub/webPush', () => ({ sendPushToAll: vi.fn(async () => {}) }));
const agent = vi.hoisted(() => ({ busy: new Set<string>(), hello: { sub_wake: true } as { sub_wake?: boolean } }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  listAgentClients: () => [{
    status: 'connected', vps: { id: 'subvps' }, hello: agent.hello,
    call: async (_m: string, p: { session_id: string }) => (agent.busy.has(p.session_id) ? { busy: true } : { ok: true }),
  }],
  getAgentClientForVpsId: () => ({
    setAfterSeq: () => {}, subscribe: () => {}, unsubscribe: () => {}, resubscribe: () => {},
    call: vi.fn(async () => ({ ok: true })), status: 'connected',
  }),
  getAgentClient: () => ({}),
  dropAgentClient: async () => {},
}));

const VPS_ID = 'subvps';
let db: any;
let schema: any;
let sub: typeof import('@/lib/server/hub/subSessions');

function insert(id: string, extra: Record<string, unknown> = {}) {
  db.insert(schema.agentSessions).values({
    id, vpsId: VPS_ID, cwd: '/tmp/sub', name: id, status: 'active', ...extra,
  }).run();
}
const parentOf = (id: string) =>
  db.select().from(schema.agentSessions).all().find((r: any) => r.id === id)?.parentSessionId;

beforeAll(async () => {
  const dbMod = await import('@/lib/db');
  db = dbMod.db;
  schema = dbMod;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: VPS_ID, name: 'sub-vps', ip: '127.0.0.1', sshUser: 'root' })
    .onConflictDoNothing().run();
  sub = await import('@/lib/server/hub/subSessions');
});

beforeEach(() => {
  db.delete(schema.agentSessions).run();
});

describe('childSpawnMode', () => {
  const m = (parentKind: any, parentMode: string, childKind: any, requested?: string) =>
    sub.childSpawnMode({ parentKind, parentMode, childKind, requested });

  it('same provider: requested within the ceiling is kept, above it is clamped', () => {
    expect(m('claude', 'auto', 'claude', 'acceptEdits')).toEqual({ mode: 'acceptEdits', clamped: false });
    expect(m('claude', 'auto', 'claude', 'bypass')).toEqual({ mode: 'auto', clamped: true });
    expect(m('codex', 'workspace-write', 'codex', 'accept-all')).toEqual({ mode: 'workspace-write', clamped: true });
    expect(m('grok', 'auto', 'grok', 'always-approve')).toEqual({ mode: 'auto', clamped: true });
    expect(m('grok', 'always-approve', 'grok', 'always-approve')).toEqual({ mode: 'always-approve', clamped: false });
  });
  it('same provider, nothing requested: the parent mode', () => {
    expect(m('claude', 'acceptEdits', 'claude')).toEqual({ mode: 'acceptEdits', clamped: false });
    expect(m('codex', 'read-only', 'codex')).toEqual({ mode: 'read-only', clamped: false });
  });
  it('cross provider, nothing requested: highest mode within the normalized rank', () => {
    // claude auto = 2/3 -> codex workspace-write (1/2) is the highest <= 0.667
    expect(m('claude', 'auto', 'codex')).toEqual({ mode: 'workspace-write', clamped: false });
    // claude bypass = 1 -> everything allowed
    expect(m('claude', 'bypass', 'grok')).toEqual({ mode: 'always-approve', clamped: false });
    // codex read-only = 0 -> the least permissive
    expect(m('codex', 'read-only', 'grok')).toEqual({ mode: 'plan', clamped: false });
    // codex workspace-write = 0.5 -> grok default (1/3) not auto (2/3)
    expect(m('codex', 'workspace-write', 'grok')).toEqual({ mode: 'default', clamped: false });
  });
  it('cross provider, requested: clamped to the ceiling; invalid request falls back', () => {
    expect(m('codex', 'read-only', 'claude', 'bypass')).toEqual({ mode: 'normal', clamped: true });
    expect(m('claude', 'bypass', 'codex', 'accept-all')).toEqual({ mode: 'accept-all', clamped: false });
    expect(m('claude', 'normal', 'codex', 'not-a-mode')).toEqual({ mode: 'read-only', clamped: false });
  });
});

describe('the account a spawn names (§14.93)', () => {
  const acc = (provider: string, number: number, name = '', status = 'ok') =>
    ({ id: `${provider}${number}`, provider, number, name, status }) as any;
  const all = [acc('claude', 1), acc('claude', 2, 'Perso'), acc('claude', 3, '', 'expired'), acc('codex', 1, 'Perso')];
  const pick = (kind: any, wanted: string, list = all) => sub.spawnAccount(kind, wanted, list).id;

  it('by number, label or name, within its provider', () => {
    expect(['2', '#2', 'Claude 2', ' perso '].map((w) => pick('claude', w))).toEqual(Array(4).fill('claude2'));
    expect(pick('codex', 'Perso')).toBe('codex1');
  });
  it('unknown, signed out or ambiguous: refused with the choices, never another account', () => {
    expect(() => pick('claude', '4')).toThrow(/no Claude account "4"\. Accounts: 1, 2 \(Perso\), 3 \[signed out\]/);
    expect(() => pick('codex', '2')).toThrow(/no Codex account/);
    expect(() => pick('claude', '3')).toThrow(/signed out/);
    expect(() => pick('claude', 'perso', [...all, acc('claude', 4, 'perso')])).toThrow(/several/);
  });
});

describe('limits', () => {
  it('depth: a root parent => child depth 1; refused past MAX_SUBSESSION_DEPTH', () => {
    insert('r');
    insert('c1', { parentSessionId: 'r' });
    insert('c2', { parentSessionId: 'c1' });
    insert('c3', { parentSessionId: 'c2' });
    expect(sub.spawnLimitError('r')).toBeNull();     // child depth 1
    expect(sub.spawnLimitError('c2')).toBeNull();    // child depth 3
    expect(sub.spawnLimitError('c3')).toMatch(/depth/); // child depth 4
  });
  it('a parent cycle reads as too deep, never loops', () => {
    insert('x', { parentSessionId: 'y' });
    insert('y', { parentSessionId: 'x' });
    expect(sub.spawnLimitError('x')).toMatch(/depth/);
  });
  it('live children: only non-archived starting/active/thinking/background/failed count', () => {
    insert('p');
    for (let i = 0; i < sub.MAX_LIVE_SUBSESSIONS - 1; i++) insert(`k${i}`, { parentSessionId: 'p' });
    insert('sl', { parentSessionId: 'p', status: 'sleeping' });
    insert('ar', { parentSessionId: 'p', archived: 1 });
    expect(sub.liveChildCount('p')).toBe(sub.MAX_LIVE_SUBSESSIONS - 1);
    expect(sub.spawnLimitError('p')).toBeNull();
    insert('last', { parentSessionId: 'p', status: 'failed' });
    expect(sub.spawnLimitError('p')).toMatch(/too many/);
  });
});

describe('kill_sub_session', () => {
  it('deletes only the caller\'s own child, with its subtree', async () => {
    insert('boss', { handle: 'boss' });
    insert('kid', { handle: 'kid', parentSessionId: 'boss' });
    insert('grandkid', { handle: 'grandkid', parentSessionId: 'kid' });
    insert('stranger', { handle: 'stranger' });
    insert('sibling', { handle: 'sibling', parentSessionId: 'stranger' });
    await expect(sub.killSubSession('boss', '@stranger')).rejects.toThrow(/not one of your/);
    await expect(sub.killSubSession('boss', 'sibling')).rejects.toThrow(/not one of your/);
    await expect(sub.killSubSession('kid', 'boss')).rejects.toThrow(/not one of your/);
    expect(await sub.killSubSession('boss', '@KID')).toEqual(['grandkid', 'kid']);
    const left = db.select().from(schema.agentSessions).all().map((r: any) => r.id).sort();
    expect(left).toEqual(['boss', 'sibling', 'stranger']);
  });

  it('a child born while the subtree goes is deleted too, before its parent (no orphan)', async () => {
    insert('kid', { handle: 'kid' });
    insert('grandkid', { handle: 'grandkid', parentSessionId: 'kid' });
    let born = false;
    const order = await sub.deleteSubtree('kid', async (id) => {
      if (!born) { born = true; insert('late', { handle: 'late', parentSessionId: 'kid' }); }
      db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, id)).run();
      return id;
    });
    expect(order).toEqual(['grandkid', 'late', 'kid']);
    expect(db.select().from(schema.agentSessions).all()).toEqual([]);
  });
});

describe('finished sub-sessions (§14.137)', () => {
  it('deletes the idle ones, children first; never one at work, in use, paused or written in', async () => {
    const { sweepFinishedSubSessions } = await import('@/lib/server/hub/autoSleep');
    const now = Date.now();
    const old = Math.floor(now / 1000) - 25 * 3600;
    const kid = (id: string, extra: Record<string, unknown> = {}) =>
      insert(id, { parentSessionId: 'root', createdAt: old, ...extra });
    insert('root', { createdAt: old - 10 });
    kid('done');
    kid('done-grandchild', { parentSessionId: 'done', createdAt: old + 5 });
    kid('dozing', { status: 'sleeping', autoSleptAt: now - 1000 });
    const kept = ['root', 'recent', 'viewed', 'paused', 'exempt', 'archived', 'working', 'raced', 'mine', 'waiting', 'waiting-child'];
    kid('recent', { createdAt: Math.floor(now / 1000) - 3600 });
    kid('viewed', { lastViewedMs: now - 60_000 });
    kid('paused', { status: 'sleeping' });
    kid('exempt', { autoSleepExempt: 1 });
    kid('archived', { archived: 1 });
    kid('working', { status: 'thinking' });
    kid('raced');
    kid('mine');
    kid('waiting');
    kid('waiting-child', { parentSessionId: 'waiting', status: 'thinking', createdAt: old + 5 });
    db.insert(schema.sessionMessages).values({ sessionId: 'mine', role: 'user', content: 'hi', createdAt: old, tsMs: old * 1000 }).run();
    agent.busy.add('raced');

    const ids = () => db.select().from(schema.agentSessions).all().map((r: any) => r.id).sort();
    const { setSetting } = await import('@/lib/server/hub/settings');
    setSetting('sessions.sub_delete_hours', '0');
    expect(await sweepFinishedSubSessions(now)).toEqual([]);
    setSetting('sessions.sub_delete_hours', '24');
    expect((await sweepFinishedSubSessions(now)).length).toBe(3);
    expect(ids()).toEqual([...kept].sort());
  });

  it('sleep after an hour out of sight, only where a message from the parent wakes them', async () => {
    const { sweepAutoSleep } = await import('@/lib/server/hub/autoSleep');
    const { isPausedSession } = await import('@/app/pausedCleanup');
    const now = Date.now();
    const old = Math.floor(now / 1000) - 2 * 3600;
    insert('root', { createdAt: old });
    insert('idle', { parentSessionId: 'root', createdAt: old });
    insert('fresh', { parentSessionId: 'root', createdAt: old + 3600 + 60 });
    insert('mine', { parentSessionId: 'root', createdAt: old });
    db.insert(schema.sessionMessages).values({ sessionId: 'mine', role: 'user', content: 'hi', createdAt: old, tsMs: old * 1000 }).run();

    agent.hello.sub_wake = undefined;
    expect(await sweepAutoSleep(now)).toEqual([]);
    agent.hello.sub_wake = true;
    expect(await sweepAutoSleep(now)).toEqual(['idle']);

    const dozing = { status: 'sleeping', liveStatus: 'sleeping', autoSleptAt: now } as const;
    expect(isPausedSession({ ...dozing, parentSessionId: 'root', firstUserMessage: null })).toBe(true);
    expect(isPausedSession({ ...dozing, parentSessionId: 'root', firstUserMessage: 'hi' })).toBe(false);
    expect(isPausedSession({ ...dozing, parentSessionId: null })).toBe(false);
  });

  it('a parent\'s message wakes its own sub-session, never one paused by hand or a stranger\'s', async () => {
    const ops = await import('@/lib/server/agent/sessionOps');
    const resume = vi.spyOn(ops, 'resumeSession').mockResolvedValue(undefined as any);
    insert('root');
    insert('other');
    insert('kid', { parentSessionId: 'root', status: 'sleeping', autoSleptAt: 1 });
    insert('grandkid', { parentSessionId: 'kid', status: 'sleeping', autoSleptAt: 1 });
    insert('paused', { parentSessionId: 'root', status: 'sleeping' });
    await sub.wakeForParentMessage('root', 'paused');
    await sub.wakeForParentMessage('other', 'kid');
    expect(resume).not.toHaveBeenCalled();
    await sub.wakeForParentMessage('root', 'kid');
    await sub.wakeForParentMessage('root', 'grandkid');
    expect(resume.mock.calls.map((c) => c[0])).toEqual(['kid', 'grandkid']);
    resume.mockRestore();
  });
});

describe('deleting a parent', () => {
  it('takes its sub-sessions along, at any depth, deepest first (no orphan)', async () => {
    insert('par');
    insert('kid', { parentSessionId: 'par' });
    insert('grandkid', { parentSessionId: 'kid' });
    insert('other');
    const ops = await import('@/lib/server/agent/sessionOps');
    const r = await ops.deleteSession('par');
    expect(r.deleted).toBe(true);
    expect(r.descendants).toEqual(['grandkid', 'kid']);
    expect(db.select().from(schema.agentSessions).all().map((row: any) => row.id)).toEqual(['other']);
  });
  it('the row and its children go at once, its messages in slices (search too); a restart finishes them', async () => {
    const { rawSqlite } = await import('@/lib/db');
    const purge = await import('@/lib/server/hub/messagePurge');
    const sqlite = rawSqlite();
    const count = (q: string, ...a: unknown[]) => (sqlite.prepare(q).pluck().get(...a) as number);
    const fill = (sid: string, n: number) => {
      const ins = sqlite.prepare("INSERT INTO session_messages (session_id, role, content) VALUES (?, 'user', ?)");
      for (let i = 0; i < n; i++) ins.run(sid, `needle ${sid} ${i}`);
    };
    const drained = async () => { while (!purge.messagePurgeIdle()) await new Promise<void>((r) => setImmediate(r)); };
    insert('big');
    insert('keep');
    fill('big', 300);
    fill('keep', 3);
    sqlite.prepare("INSERT INTO session_notification_settings (session_id, telegram) VALUES ('big', 'on')").run();
    const ops = await import('@/lib/server/agent/sessionOps');
    expect((await ops.deleteSession('big')).deleted).toBe(true);
    expect(count("SELECT count(*) FROM agent_sessions WHERE id = 'big'")).toBe(0);
    expect(count("SELECT count(*) FROM session_notification_settings WHERE session_id = 'big'")).toBe(0);
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(count("SELECT count(*) FROM session_messages WHERE session_id = 'big'")).toBe(300);   // not in this tick
    await drained();
    expect(count("SELECT count(*) FROM session_messages WHERE session_id = 'big'")).toBe(0);
    expect(count("SELECT count(*) FROM session_messages_fts WHERE session_messages_fts MATCH 'needle AND big'")).toBe(0);
    expect(count("SELECT count(*) FROM session_messages WHERE session_id = 'keep'")).toBe(3);
    // Rows a restart left orphaned are found again and purged.
    sqlite.pragma('foreign_keys = OFF');
    fill('gone', 40);
    sqlite.pragma('foreign_keys = ON');
    expect(purge.resumeMessagePurges()).toBe(1);
    await drained();
    expect(count("SELECT count(*) FROM session_messages WHERE session_id = 'gone'")).toBe(0);
    expect(count("SELECT count(*) FROM session_messages WHERE session_id = 'keep'")).toBe(3);
  });
  it('reparentChildren returns the re-rooted ids', () => {
    insert('p2');
    insert('a', { parentSessionId: 'p2' });
    expect(sub.reparentChildren('p2')).toEqual(['a']);
    expect(parentOf('a')).toBeNull();
  });
});
