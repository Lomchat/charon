import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

// POST /api/sessions/[id]/ask end to end: the message is sent, the turn's
// frames come back as SSE `accepted` → `text`… → `done`, previews never
// written twice; a busy session answers 409.

const pool = vi.hoisted(() => ({
  client: {
    setAfterSeq: () => {},
    subscribe: () => {},
    unsubscribe: () => {},
    resubscribe: () => {},
    call: async (..._args: any[]): Promise<any> => ({ ok: true }),
  },
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/session', () => ({ requireApiSession: async () => ({ userId: 'u' }) }));
vi.mock('@/lib/server/seed', () => ({ seedInitialData: () => {} }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => pool.client,
  getAgentClient: () => pool.client,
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

const VPS_ID = 'askvps';
const SID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const T0 = Date.now() - 3_600_000;

let db: any;
let schema: any;
let getOrCreateStream: any;
let conns: typeof import('@/lib/server/agent/eventConnections');
let bus: typeof import('@/lib/server/sync/syncBus');
let POST: typeof import('@/server/api/sessions/[id]/ask/route').POST;

beforeAll(async () => {
  const dbMod = await import('@/lib/db');
  db = dbMod.db;
  schema = dbMod;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: VPS_ID, name: 'test', ip: '127.0.0.1', sshUser: 'root' }).onConflictDoNothing().run();
  for (const id of [SID, OTHER]) {
    db.insert(schema.agentSessions).values({ id, vpsId: VPS_ID, cwd: '/tmp', status: 'active' }).onConflictDoNothing().run();
  }
  db.insert(schema.appSettings).values({ key: 'notif.global_enabled', value: 'false' }).onConflictDoNothing().run();
  ({ getOrCreateStream } = await import('@/lib/server/agent/sessionOps'));
  conns = await import('@/lib/server/agent/eventConnections');
  bus = await import('@/lib/server/sync/syncBus');
  ({ POST } = await import('@/server/api/sessions/[id]/ask/route'));
});


afterEach(() => {
  db.delete(schema.sessionMessages).run();
});

let seqN = 1000;
function ev(event: string, extra: Record<string, unknown> = {}) {
  const seq = ++seqN;
  return { event, session_id: SID, seq, ts: (T0 + seq) / 1000, ...extra };
}

function ask(body: unknown, id = SID) {
  return POST(new Request(`http://localhost/api/sessions/${id}/ask`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  }), { params: Promise.resolve({ id }) });
}

/** Reads SSE events until `done` (or the stream ends). */
async function readEvents(res: Response): Promise<Array<{ event: string; data: any }>> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const out: Array<{ event: string; data: any }> = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const e = /^event: (.*)$/m.exec(block); const d = /^data: (.*)$/m.exec(block);
      if (e && d) out.push({ event: e[1], data: JSON.parse(d[1]) });
    }
  }
  return out;
}

describe('POST /api/sessions/[id]/ask', () => {
  it('streams the turn: previews, then the durable text once, then done', async () => {
    const s = getOrCreateStream(SID);
    s.status = 'active';
    const res = await ask({ content: 'Explain TCP', clientMessageId: 'ask-1' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = readEvents(res);
    s._onAgentEvent(ev('status', { status: 'thinking' }));
    s._onAgentEvent({ event: 'assistant_preview', session_id: SID, offset: 0, delta: 'TCP is' });
    s._onAgentEvent({ event: 'assistant_preview', session_id: SID, offset: 6, delta: ' reliable' });
    s._onAgentEvent(ev('assistant_text', { delta: 'TCP is reliable.' }));
    s._onAgentEvent(ev('stop', { subtype: 'success' }));
    const got = await events;
    expect(got[0]).toEqual({ event: 'accepted', data: { clientMessageId: 'ask-1', rowId: expect.any(Number) } });
    const text = got.filter((e) => e.event === 'text').map((e) => e.data.delta).join('');
    expect(text).toBe('TCP is reliable.');
    expect(got.some((e) => e.event === 'reset')).toBe(false);
    expect(got.at(-1)).toEqual({ event: 'done', data: { status: 'completed', text: 'TCP is reliable.', final: 'TCP is reliable.' } });
  });

  it('a stop naming other inputs is another turn: skipped, the stream waits for its own', async () => {
    const s = getOrCreateStream(SID);
    s.status = 'active';
    const res = await ask({ content: 'mine', clientMessageId: 'ask-mine' });
    const events = readEvents(res);
    s._onAgentEvent(ev('status', { status: 'thinking' }));
    s._onAgentEvent(ev('assistant_text', { delta: 'Scheduled task output.' }));
    s._onAgentEvent(ev('stop', { subtype: 'success', inputs: ['someone-else'] }));
    s._onAgentEvent(ev('assistant_text', { delta: 'My answer.' }));
    s._onAgentEvent(ev('stop', { subtype: 'success', inputs: ['ask-mine'] }));
    const got = await events;
    let held = '';
    for (const e of got) {
      if (e.event === 'text') held += e.data.delta;
      if (e.event === 'reset') held = e.data.text;
    }
    expect(got.at(-1)!.data).toMatchObject({ status: 'completed', text: 'My answer.', final: 'My answer.' });
    expect(held).toBe('My answer.');
  });

  it('two asks at once: the second is refused while the first holds the session; a reused id is refused', async () => {
    const s = getOrCreateStream(SID);
    s.status = 'active';
    const first = await ask({ content: 'one', clientMessageId: 'ask-one' });
    expect(first.status).toBe(200);
    expect((await ask({ content: 'two' })).status).toBe(409);
    const events = readEvents(first);
    s._onAgentEvent(ev('stop', { subtype: 'success', inputs: ['ask-one'] }));
    await events;
    const again = await ask({ content: 'one', clientMessageId: 'ask-one' });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'already sent' });
    // The session is free again once the stream ended.
    expect(s.busyForAsk()).toBe(false);
  });

  it('refuses a busy session (409), an unknown one (404) and an empty message (400)', async () => {
    const s = getOrCreateStream(SID);
    s.status = 'thinking';
    expect((await ask({ content: 'hi' })).status).toBe(409);
    s.status = 'active';
    expect((await ask({ content: '   ' })).status).toBe(400);
    expect((await ask({ content: { text: 'hi' } })).status).toBe(400);
    expect((await ask({ content: 'hi', clientMessageId: 'bad id!' })).status).toBe(400);
    expect((await ask({ content: 'hi' }, 'e'.repeat(32))).status).toBe(404);
  });
});
