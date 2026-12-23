import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-substitution-')), 'test.db');

const telegram = vi.hoisted(() => ({ plain: vi.fn(async (_text: string, _link?: string, _event?: string) => {}) }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: vi.fn(async () => {}), sendQuestionToTelegram: vi.fn(async () => {}),
  markInteractionResolvedInTelegram: vi.fn(async () => {}), sendPlainToTelegram: telegram.plain,
}));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => ({
    setAfterSeq: () => {}, subscribe: () => {}, unsubscribe: () => {}, call: async () => ({ status: 'active' }),
  }),
  getAgentClient: () => ({}), dropAgentClient: async () => {},
}));

/**
 * Another model answering in place of the chosen one must never go unseen
 * (§14.143). The bug: under the `opus` alias, a refusal answered by an OLDER
 * opus for the rest of the session looked like the right model everywhere.
 */
const VPS_ID = 'swapvps';
const SID = 'c'.repeat(32);
let db: any;
let schema: any;
let SessionStream: any;
let seq = 0;

const REFUSAL = {
  event: 'provider_notice', provider: 'claude', kind: 'refusal', each: true,
  summary: 'opus-5-6 declined (bio); opus-5 answered',
  substitution: { asked: 'claude-opus-5-6', got: 'claude-opus-5', why: 'safeguards: bio' },
};
const open = (kind: 'claude' | 'codex' | 'cursor', model: string) => new SessionStream({
  id: SID, vpsId: VPS_ID, name: 'tree', status: 'active', permissionMode: 'normal', nativeSessionId: null, kind, model,
}) as any;
const send = (stream: any, ev: Record<string, unknown>) => stream._onAgentEvent({ session_id: SID, seq: ++seq, ...ev });
const answer = (stream: any, model: string, text: string) => {
  send(stream, { event: 'effective_model', model });
  send(stream, { event: 'assistant_text', delta: text });
  send(stream, { event: 'stop', subtype: 'end_turn' });
};
const stamps = () => db.select().from(schema.sessionMessages).all()
  .filter((r: any) => r.role === 'assistant').map((r: any) => [r.content, r.substitutedFor]);
const stored = () => JSON.parse(db.select().from(schema.agentSessions).all()[0].modelSubstitutionJson);
const said = () => telegram.plain.mock.calls.filter((c) => c[2] === 'model_replaced').map((c) => c[0]);

beforeAll(async () => {
  schema = await import('@/lib/db');
  db = schema.db;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: VPS_ID, name: 'box', ip: '127.0.0.1', sshUser: 'root' }).run();
  ({ SessionStream } = await import('@/lib/server/agent/sessionOps'));
});

beforeEach(() => {
  telegram.plain.mockClear();
  db.delete(schema.sessionMessages).run();
  db.delete(schema.agentSessions).run();
  db.insert(schema.agentSessions).values({ id: SID, vpsId: VPS_ID, cwd: '/tmp', name: 'tree', status: 'active' }).run();
});

describe('a model answering instead of the chosen one', () => {
  it('marks every answer of the stand-in behind an alias, says it once, and ends when the chosen model is back', () => {
    const stream = open('claude', 'opus');
    answer(stream, 'claude-opus-5-6', 'right');
    send(stream, REFUSAL);
    answer(stream, 'claude-opus-5', 'wrong 1');
    send(stream, REFUSAL);
    answer(stream, 'claude-opus-5', 'wrong 2');
    expect(stored()).toEqual(REFUSAL.substitution);
    expect(said()).toEqual(['⚠️ box · tree\nopus-5 answers instead of opus-5-6 (safeguards: bio)']);

    // A new pick is judged by its own answer (the mark waits for it), and
    // history keeps its marks.
    send(stream, { event: 'model_changed', model: 'sonnet', fallback_model: null });
    expect(stored()).toEqual({ ...REFUSAL.substitution, pending: true });
    answer(stream, 'claude-sonnet-5-6', 'right again');
    expect(stored()).toBeNull();
    expect(stamps()).toEqual([
      ['right', null], ['wrong 1', 'claude-opus-5-6'], ['wrong 2', 'claude-opus-5-6'], ['right again', null],
    ]);
  });

  it('keeps the refusal in the conversation view: shown live, it must survive the next fetch', async () => {
    const stream = open('claude', 'opus');
    send(stream, REFUSAL);
    answer(stream, 'claude-opus-5', 'wrong');
    const { loadMessageWindow } = await import('@/lib/server/hub/messageWindow');
    const page: any = loadMessageWindow(SID, 50, null, 'conversation');
    expect(page.messages.map((m: any) => m.role)).toEqual(['provider_notice', 'assistant']);
  });

  it('speaks again when the same refusal follows a new pick, and accepts the stand-in once chosen', () => {
    const stream = open('claude', 'opus');
    send(stream, REFUSAL);
    answer(stream, 'claude-opus-5', 'a');
    send(stream, { event: 'model_changed', model: 'opus', fallback_model: null });
    send(stream, REFUSAL);
    expect(said()).toHaveLength(2);
    send(stream, { event: 'model_changed', model: 'claude-opus-5', fallback_model: null });
    answer(stream, 'claude-opus-5', 'b');
    expect(stamps().at(-1)).toEqual(['b', null]);
  });

  it('a refusal nobody answers stops the session in error, says why once, and clears when it answers again', () => {
    const stream = open('claude', 'opus');
    answer(stream, 'claude-opus-5-6', 'fine');
    send(stream, {
      event: 'provider_notice', provider: 'claude', kind: 'refusal', each: true, summary: 'opus-5-6 declined this request (bio); no fallback model',
      declined: { model: 'claude-opus-5-6', why: 'safeguards: bio', by_setting: true, withdrawn: true },
    });
    send(stream, { event: 'stop', subtype: 'success', is_error: true, terminal_reason: 'api_error' });
    expect(stream.status).toBe('failed');
    const cards = db.select().from(schema.sessionMessages).all().filter((r: any) => r.role === 'error').map((r: any) => JSON.parse(r.content));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'refusal', action: null });
    expect(cards[0].message.split('\n')).toEqual([
      "Stopped: opus-5-6's safeguards flagged this conversation (bio).",
      'No other model took over, as set in Settings › Claude.',
      'Your last message was not kept: send it again.',
      'To go on: another model here, or a new session.',
    ]);
    expect(stored()).toEqual({ asked: 'claude-opus-5-6', got: null, why: 'safeguards: bio' });
    expect(said()).toEqual([]);
    expect(telegram.plain.mock.calls.filter((c) => c[2] === 'session_error').map((c) => c[0])).toEqual([
      "⚠ box · tree\nClaude ended with a safeguards refusal\nStopped: opus-5-6's safeguards flagged this conversation (bio).",
    ]);
    send(stream, { event: 'assistant_text', delta: 'back' });
    send(stream, { event: 'stop', subtype: 'end_turn' });
    expect(stored()).toBeNull();
    expect(stamps().at(-1)).toEqual(['back', null]);
  });

  it('trusts a router provider unless it says it replaced the model', () => {
    answer(open('cursor', 'auto'), 'composer-2.5', 'routed');
    const codex = open('codex', 'gpt-6.3-astra');
    answer(codex, 'gpt-6.3-astra', 'fine');
    expect(said()).toEqual([]);
    send(codex, { event: 'effective_model', model: 'gpt-6.1-sol', instead_of: 'gpt-6.3-astra', why: 'safeguards: cyber' });
    expect(said()).toEqual(['⚠️ box · tree\ngpt-6.1-sol answers instead of gpt-6.3-astra (safeguards: cyber)']);
  });
});
