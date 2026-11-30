import { beforeAll, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// §14.131: a Codex thread runs only on the model provider that created it. When
// the agent answers a resume with `rethreaded`, the fresh thread must get the
// visible conversation BEFORE anyone can send to it, and a failed handover must
// stay owed (fresh thread again on the next resume), never half-done.
process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-handover-')), 'test.db');
const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/agent/autoConnect', () => ({ armAgentClientHooks: vi.fn() }));
vi.mock('@/lib/server/hub/webPush', () => ({ sendPushToAll: vi.fn() }));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: vi.fn(), sendQuestionToTelegram: vi.fn(),
  markInteractionResolvedInTelegram: vi.fn(), sendPlainToTelegram: vi.fn(),
}));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => ({ call: mocks.call, status: 'connected',
    setAfterSeq: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), resubscribe: vi.fn() }),
  getAgentClient: () => ({ ready: async () => {} }),
  dropAgentClient: vi.fn(),
  holdAgentConnection: vi.fn(() => vi.fn()),
}));

let db: any, schema: any, ops: typeof import('@/lib/server/agent/sessionOps');
const sid = 'handover-session';
const row = () => db.select().from(schema.agentSessions).all().find((r: any) => r.id === sid);

beforeAll(async () => {
  schema = await import('@/lib/db'); db = schema.db;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: 'handover-vps', name: 'test', ip: '127.0.0.1', sshUser: 'root' }).run();
  db.insert(schema.agentSessions).values({ id: sid, vpsId: 'handover-vps', cwd: '/tmp', kind: 'codex',
    status: 'sleeping', nativeSessionId: 'openai-thread', providerConfig: '{}' }).run();
  db.insert(schema.sessionMessages).values([
    { sessionId: sid, role: 'user', content: 'Remember ALPHA=PAPAYE', tsMs: 1 },
    { sessionId: sid, role: 'assistant', content: 'Noted.', tsMs: 2 },
  ]).run();
  ops = await import('@/lib/server/agent/sessionOps');
});

describe('Codex handover to a fresh thread', () => {
  it('hands the visible history over before returning, and retries a failed one on a fresh thread', async () => {
    let injectFails = true;
    const injected: any[] = [];
    mocks.call.mockImplementation(async (method: string, params: any) => {
      if (method === 'resume_session') {
        return { ok: true, status: 'starting',
          rethreaded: { from_thread: params.fresh_thread ? null : 'openai-thread', thread_provider: 'openai', provider: 'charon_custom' } };
      }
      if (method === 'inject_history') {
        if (injectFails) throw new Error('agent went away');
        injected.push(...params.items);
        return { ok: true, thread_id: 'custom-thread' };
      }
      return { ok: true };
    });

    await expect(ops.resumeSession(sid)).rejects.toThrow(/take this conversation over/);
    expect(mocks.call.mock.calls.find(([m]) => m === 'resume_session')![1]).toMatchObject({ rethread_on_provider_change: true });
    expect(JSON.parse(row().providerConfig).historyHandover).toMatchObject({ fromThread: 'openai-thread', threadProvider: 'openai' });
    expect(row().status).toBe('sleeping');
    expect(row().nativeSessionId).toBe('openai-thread');

    injectFails = false;
    mocks.call.mockClear();
    await ops.resumeSession(sid);
    expect(mocks.call.mock.calls.find(([m]) => m === 'resume_session')![1]).toMatchObject({ fresh_thread: true });
    expect(injected.map((i) => [i.role, i.content[0].text])).toEqual([
      ['user', 'Remember ALPHA=PAPAYE'], ['assistant', 'Noted.']]);
    expect(row().nativeSessionId).toBe('custom-thread');
    expect(JSON.parse(row().providerConfig).historyHandover).toBeUndefined();
    const notices = db.select().from(schema.sessionMessages).all()
      .filter((m: any) => m.sessionId === sid && m.content.includes('"provider_notice"'));
    expect(notices).toHaveLength(1);
    expect(JSON.parse(notices[0].content).summary).toBe('New thread on the custom endpoint, conversation carried over');
  });
});
