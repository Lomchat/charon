import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// §14.127: the stop button, pressed before the turn the composer's input
// opened produced anything, takes that input back — its row is deleted (every
// view drops it), no "Interrupted" card, its text returned. Any output and it
// is a plain stop. The provider's own history loses exactly that input.

const agentCall = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true })));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/session', () => ({ requireApiSession: async () => ({ userId: 'u' }) }));
vi.mock('@/lib/server/seed', () => ({ seedInitialData: () => {} }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => ({
    setAfterSeq: () => {}, subscribe: () => {}, unsubscribe: () => {}, resubscribe: () => {}, call: agentCall,
  }),
  getAgentClient: () => ({}),
  dropAgentClient: async () => {},
}));
vi.mock('@/lib/server/hub/codexBgState', () => ({ readCodexBgState: async () => [] }));
vi.mock('@/lib/server/hub/webPush', () => ({ sendPushToAll: async () => {} }));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: async () => {},
  sendQuestionToTelegram: async () => {},
  markInteractionResolvedInTelegram: async () => {},
  sendPlainToTelegram: async () => {},
}));

const VPS_ID = 'retractvps';
let db: any;
let schema: any;
let getOrCreateStream: any;
let stopSession: any;
let retractedItemIds: any;

const rows = (sid: string) => db.select().from(schema.sessionMessages).all()
  .filter((r: any) => r.sessionId === sid).sort((a: any, b: any) => a.id - b.id);

beforeAll(async () => {
  const dbMod = await import('@/lib/db');
  db = dbMod.db;
  schema = dbMod;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: VPS_ID, name: 'test', ip: '127.0.0.1', sshUser: 'root' }).onConflictDoNothing().run();
  db.insert(schema.appSettings).values({ key: 'notif.global_enabled', value: 'false' }).onConflictDoNothing().run();
  ({ getOrCreateStream } = await import('@/lib/server/agent/sessionOps'));
  ({ stopSession, retractedItemIds } = await import('@/lib/server/hub/retractInput'));
});

beforeEach(() => agentCall.mockReset());
afterEach(() => {
  db.delete(schema.sessionMessages).run();
  db.delete(schema.agentSessions).run();
});

/** A live session whose agent answers `interrupt` with the turn's stop. */
function session(sid: string, beforeStop?: (ev: (e: Record<string, unknown>) => void) => void) {
  db.insert(schema.agentSessions).values({ id: sid, vpsId: VPS_ID, cwd: '/tmp', status: 'active' }).run();
  const s = getOrCreateStream(sid);
  const frames: any[] = [];
  const orig = s._broadcast.bind(s);
  s._broadcast = (f: any) => { frames.push(f); return orig(f); };
  let seq = 0;
  const ev = (e: Record<string, unknown>) => s._onAgentEvent({ session_id: sid, seq: ++seq, ts: 1_900_000_000 + seq, ...e });
  agentCall.mockImplementation(async (method: string) => {
    if (method === 'interrupt') {
      setTimeout(() => {
        beforeStop?.(ev);
        ev({ event: 'interrupted' });
        ev({ event: 'stop', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
      }, 5);
    }
    return { ok: true };
  });
  return { s, ev, frames };
}

describe('the stop button', () => {
  it('before any output: the input comes back, its row and the card never stay', async () => {
    const sid = 'a'.repeat(32);
    const { s, ev, frames } = session(sid);
    ev({ event: 'status', status: 'active' });
    const sent = await s.sendUserMessage('fix the bug', undefined, { clientMessageId: 'k-1', composer: true });
    ev({ event: 'status', status: 'thinking' });

    expect(await stopSession(s)).toEqual({ retracted: { content: 'fix the bug' } });
    const left = rows(sid);
    expect(left.some((r: any) => r.id === sent.rowId)).toBe(false);
    expect(left.some((r: any) => r.role === 'error')).toBe(false);
    expect(frames).toContainEqual(expect.objectContaining({ type: 'waiting_inputs', withdrawn: [sent.rowId] }));
  });

  it('after output: a plain stop — the input stays, the card is written', async () => {
    const sid = 'b'.repeat(32);
    const { s, ev } = session(sid, (e) => e({ event: 'assistant_text', delta: 'Looking at it' }));
    ev({ event: 'status', status: 'active' });
    const sent = await s.sendUserMessage('fix the bug', undefined, { clientMessageId: 'k-2', composer: true });
    ev({ event: 'status', status: 'thinking' });

    // The output lands while the stop is on its way: the verdict is the stop's.
    expect(await stopSession(s)).toEqual({});
    const left = rows(sid);
    expect(left.some((r: any) => r.id === sent.rowId)).toBe(true);
    expect(left.filter((r: any) => r.role === 'error')).toHaveLength(1);
  });
});

describe('what leaves the provider history', () => {
  const items = [
    { id: 'u1', role: 'user', text: 'fix the bug' },
    { id: 'a1', role: 'assistant', text: 'done' },
    { id: 'u2', role: 'user', text: 'fix the bug' },
    { id: 'm2', role: 'user', text: '[Request interrupted by user]' },
  ];
  it('the input and what the stop appended after it, never an earlier one', () => {
    expect(retractedItemIds(items, ' fix the bug ')).toEqual(['u2', 'm2']);
    // Anything but user items after it (the model spoke): nothing.
    expect(retractedItemIds([...items.slice(0, 2)], 'fix the bug')).toEqual([]);
    expect(retractedItemIds([...items, { id: 'a2', role: 'assistant', text: 'x' }], 'fix the bug')).toEqual([]);
    expect(retractedItemIds(items.map((i) => (i.id === 'm2' ? { ...i, deletable: false } : i)), 'fix the bug')).toEqual([]);
  });
});
