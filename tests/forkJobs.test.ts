import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// §14.94: a branch exists before its conversation does. Until the job is done,
// anything that starts it would start an EMPTY session under that history, and
// a message would go to a model that knows nothing of it.
process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-fork-')), 'test.db');
const agent = vi.hoisted(() => ({ calls: [] as Array<[string, any]>, fork: async (): Promise<any> => ({}) }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/session', () => ({ requireApiSession: async () => ({ userId: 'u' }) }));
vi.mock('@/lib/server/seed', () => ({ seedInitialData: () => {} }));
vi.mock('@/lib/server/agent/accountProfiles', () => ({
  requireAccountProfile: () => ({ id: 'default', number: 1, loggedIn: true }), probesAccountProfiles: () => false,
  readProfileStatus: async () => ({ logged_in: true }),
}));
vi.mock('@/lib/server/agent/AgentClientPool', () => {
  const client = {
    status: 'connected', setAfterSeq: () => {}, subscribe: () => {}, unsubscribe: () => {}, resubscribe: () => {},
    call: async (method: string, params: any) => {
      agent.calls.push([method, params]);
      if (method === 'fork_session') return agent.fork();
      if (method === 'resume_session') throw Object.assign(new Error('session not found'), { code: -32000 });
      return { ok: true };
    },
  };
  return { getAgentClientForVpsId: () => client, getAgentClient: () => client, listAgentClients: () => [], dropAgentClient: async () => {} };
});
vi.mock('@/lib/server/hub/webPush', () => ({ sendPushToAll: async () => {} }));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: async () => {}, sendQuestionToTelegram: async () => {},
  markInteractionResolvedInTelegram: async () => {}, sendPlainToTelegram: async () => {},
}));

let schema: any, ops: typeof import('@/lib/server/agent/sessionOps'), route: typeof import('@/server/api/sessions/[id]/fork/route');
let purge: typeof import('@/lib/server/hub/messagePurge');
const SRC = 'c'.repeat(16);
const ROWS = 900;
const methods = () => agent.calls.map(([m]) => m);
const row = (id: string) => schema.db.select().from(schema.agentSessions).all().find((r: any) => r.id === id);
const rows = (id: string) => schema.db.select().from(schema.sessionMessages).all()
  .filter((r: any) => r.sessionId === id).sort((a: any, b: any) => a.id - b.id);
const settle = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); };
const fork = async (body: object = {}) => {
  const res = await route.POST(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: SRC }) });
  return (await res.json()).session?.id as string;
};

beforeAll(async () => {
  schema = await import('@/lib/db');
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(schema.db, { migrationsFolder: './drizzle' });
  schema.db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  schema.db.insert(schema.vps).values({ id: 'v', name: 'test', ip: '127.0.0.1', sshUser: 'root' }).run();
  ops = await import('@/lib/server/agent/sessionOps');
  route = await import('@/server/api/sessions/[id]/fork/route');
  purge = await import('@/lib/server/hub/messagePurge');
});

beforeEach(() => {
  agent.calls.length = 0;
  agent.fork = async () => ({ claude_session_id: 'native-branch' });
  schema.db.delete(schema.sessionMessages).run();
  schema.db.delete(schema.agentSessions).run();
  schema.db.insert(schema.agentSessions).values({ id: SRC, vpsId: 'v', cwd: '/w', name: 'big', kind: 'claude', status: 'active', nativeSessionId: 'native-src' }).run();
  schema.db.insert(schema.sessionMessages).values(Array.from({ length: ROWS }, (_, i) => ({
    sessionId: SRC, role: i % 9 === 8 ? 'edit_snapshot' : i % 2 ? 'assistant' : 'user', content: `m${i}`, tsMs: 1_000 + i,
  }))).run();
});

describe('a fork made in the background', () => {
  it('answers with a branch that holds what it is sent until its conversation is there', async () => {
    let made!: (v: any) => void;
    agent.fork = () => new Promise((r) => { made = r; });
    const id = await fork({ prompt: 'go on' });
    expect(row(id)).toMatchObject({ status: 'starting', nativeSessionId: null });
    // The boot, a reconnect, the resume button, another message: all wait.
    const resumed = ops.resumeSession(id);
    await ops.getOrCreateStream(id)!.sendUserMessage('and this');
    await new Promise((r) => setTimeout(r, 30));
    expect(methods()).toEqual(['fork_session']);
    made({ claude_session_id: 'native-branch' });
    await resumed;
    await settle(() => methods().filter((m) => m === 'send_input').length === 2);
    expect(agent.calls.find(([m]) => m === 'start_session')![1].claude_session_id).toBe('native-branch');
    expect(agent.calls.filter(([m]) => m === 'send_input').map(([, p]) => p.content)).toEqual(['go on', 'and this']);
    await settle(() => row(id).forkJobJson === null);
    expect(row(id).forkJobJson).toBeNull();
  });

  it('copies the rows in the conversation order, below what the branch says meanwhile', async () => {
    const id = await fork({ prompt: 'newest' });
    await settle(() => row(id).forkJobJson === null);
    const got = rows(id);
    const expected = Array.from({ length: ROWS }, (_, i) => i).filter((i) => i % 9 !== 8).map((i) => `m${i}`);
    expect(got.slice(0, expected.length).map((r: any) => r.content)).toEqual(expected);
    expect(got.slice(expected.length).map((r: any) => r.role)).toEqual(['event', 'user']);
  });

  it('a copy cut short goes on where it stopped, though its source was deleted', async () => {
    const { reserveCopyBlock, copyTranscript } = await import('@/lib/server/hub/transcriptCopy');
    schema.db.insert(schema.agentSessions).values({ id: 'half', vpsId: 'v', cwd: '/w', status: 'sleeping' }).run();
    const boundId = rows(SRC).at(-1).id;
    const topId = reserveCopyBlock(SRC, boundId, 'half', '{"type":"fork_point"}');
    const spec = { from: SRC, to: 'half', boundId, topId };
    await copyTranscript(spec).done;
    const whole = rows('half').map((r: any) => [r.id, r.content]);
    schema.rawSqlite().prepare('DELETE FROM session_messages WHERE session_id = ? AND id < ?').run('half', topId - 300);
    const again = copyTranscript(spec);
    await ops.deleteSession(SRC);
    await again.done;
    expect(rows('half').map((r: any) => [r.id, r.content])).toEqual(whole);
    await settle(() => purge.messagePurgeIdle() && rows(SRC).length === 0);
    expect(rows(SRC)).toEqual([]);
  });

  it('a failure says why and keeps the messages; the resume button tries again', async () => {
    agent.fork = async () => { throw new Error('disk full'); };
    const id = await fork({ prompt: 'go on' });
    await settle(() => row(id).status === 'error');
    expect(JSON.parse(row(id).forkJobJson)).toMatchObject({ state: 'failed', error: 'disk full' });
    expect(methods()).not.toContain('start_session');
    agent.fork = async () => ({ claude_session_id: 'second-try' });
    const { retryFork } = await import('@/lib/server/hub/forkJobs');
    expect(retryFork(id)).toBe(true);
    await settle(() => methods().includes('send_input'));
    expect(row(id).nativeSessionId).toBe('second-try');
    expect(agent.calls.filter(([m]) => m === 'send_input').map(([, p]) => p.content)).toEqual(['go on']);
  });
});
