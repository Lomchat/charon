import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';

process.env.DATABASE_URL = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'charon-terminal-error-test-')),
  'test.db',
);

const telegramMocks = vi.hoisted(() => ({
  sendPlainToTelegram: vi.fn(async (_text: string, _linkPath?: string) => {}),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: vi.fn(async () => {}),
  sendQuestionToTelegram: vi.fn(async () => {}),
  markInteractionResolvedInTelegram: vi.fn(async () => {}),
  sendPlainToTelegram: telegramMocks.sendPlainToTelegram,
}));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => ({
    setAfterSeq: () => {},
    subscribe: () => {},
    unsubscribe: () => {},
    call: async () => ({ status: 'active' }),
  }),
  getAgentClient: () => ({}),
  dropAgentClient: async () => {},
}));

const VPS_ID = 'terminalvps';
const SID = 'b'.repeat(32);

let db: any;
let schema: any;
let SessionStream: any;

function createStream(
  kind: 'claude' | 'codex' = 'claude',
  status: 'active' | 'failed' = 'active',
) {
  return new SessionStream({
    id: SID,
    vpsId: VPS_ID,
    name: 'build',
    status,
    permissionMode: 'normal',
    nativeSessionId: null,
    kind,
  }) as any;
}

function sessionStatus(): string | undefined {
  return db.select().from(schema.agentSessions).all()
    .find((row: any) => row.id === SID)?.status;
}

function persistedErrors(): any[] {
  return db.select().from(schema.sessionMessages).all()
    .filter((row: any) => row.sessionId === SID && row.role === 'error')
    .map((row: any) => JSON.parse(row.content));
}

beforeAll(async () => {
  const dbMod = await import('@/lib/db');
  db = dbMod.db;
  schema = dbMod;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });

  db.insert(schema.vpsFolders).values({
    id: 'default', name: 'default', position: 0,
  }).onConflictDoNothing().run();
  db.insert(schema.vps).values({
    id: VPS_ID, name: 'test-vps', ip: '127.0.0.1', sshUser: 'root',
  }).onConflictDoNothing().run();
  db.insert(schema.appSettings).values({
    key: 'notif.global_enabled', value: 'false',
  }).onConflictDoNothing().run();

  ({ SessionStream } = await import('@/lib/server/agent/sessionOps'));
});

beforeEach(() => {
  telegramMocks.sendPlainToTelegram.mockClear();
  db.delete(schema.sessionMessages).run();
  db.delete(schema.agentSessions).run();
  db.insert(schema.agentSessions).values({
    id: SID, vpsId: VPS_ID, cwd: '/tmp', name: 'build', status: 'active',
  }).run();
  db.update(schema.vps).set({ claudeLoggedIn: 1, codexLoggedIn: 1 }).run();
});

describe('terminal Claude assistant errors', () => {
  it('keeps API Error turns connected as failed, then Continue can recover to ready', async () => {
    const stream = createStream();
    stream._onAgentEvent({
      event: 'effective_model', session_id: SID, model: '<synthetic>', seq: 1,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID,
      delta: 'API Error: 529 {"type":"overloaded_error"}', synthetic: true, seq: 2,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 3,
    });
    // This is the daemon's normal idle frame after ResultMessage. It must not
    // erase the terminal error selected from the final Claude bubble.
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'active', seq: 4,
    });

    expect(stream.status).toBe('failed');
    expect(sessionStatus()).toBe('failed');
    // Claude already supplied the visible assistant bubble; do not duplicate
    // it with a second role='error' message.
    expect(persistedErrors()).toEqual([]);
    expect(telegramMocks.sendPlainToTelegram).toHaveBeenCalledTimes(1);
    expect(telegramMocks.sendPlainToTelegram).toHaveBeenCalledWith(
      expect.stringContaining('Claude ended with an API error'),
      `/?session=${SID}`, 'session_error',
    );
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .toContain('API Error: 529');

    await stream.sendUserMessage('Continue');
    expect(stream.status).toBe('thinking');
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'thinking', seq: 5,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID, delta: 'Recovered successfully.', seq: 6,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'end_turn', seq: 7,
    });
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'active', seq: 8,
    });
    expect(stream.status).toBe('active');
    expect(sessionStatus()).toBe('active');
  });

  it('the CLI\'s own words make ONE error row, no answer bubble, and sign nobody out by their prose', () => {
    const stream = createStream();
    const text = 'API Error: 400 max_tokens: token budget is invalid';
    stream._onAgentEvent({ event: 'turn_error', session_id: SID, kind: 'invalid_request', message: text, seq: 1 });
    stream._onAgentEvent({ event: 'stop', session_id: SID, subtype: 'success', is_error: true, terminal_reason: 'api_error', seq: 2 });
    expect(sessionStatus()).toBe('failed');
    expect(persistedErrors()).toMatchObject([{ kind: 'api', action: 'continue', message: text }]);
    expect(db.select().from(schema.sessionMessages).all().filter((r: any) => r.role === 'assistant')).toEqual([]);
    expect(db.select().from(schema.vps).all()[0].claudeLoggedIn).toBe(1);
  });

  it.each([
    'Failed to authenticate. API Error: 401 Unauthorized',
    'Failed to authenticate: OAuth session expired and could not be refreshed',
  ])('latches an authentication failure — the hub repairs the account, no VPS column moves (§14.115): %s', (message) => {
    const stream = createStream();
    stream._onAgentEvent({
      event: 'effective_model', session_id: SID, model: '<synthetic>', seq: 9,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID,
      delta: message, seq: 10,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 11,
    });

    expect(sessionStatus()).toBe('failed');
    expect(db.select().from(schema.vps).all()[0]).toMatchObject({
      claudeLoggedIn: 1, codexLoggedIn: 1,
    });
    expect(persistedErrors()).toEqual([]);
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .toContain('Claude ended with an authentication error');
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .not.toContain('Claude finished its response');
  });

  it('preserves a durable connected failure when reconnect sees the daemon idle', () => {
    db.update(schema.agentSessions).set({ status: 'failed' }).run();
    const stream = createStream('claude', 'failed');

    stream._onAgentEvent({ event: 'replay_begin', session_id: SID, count: 1 });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'duplicate', seq: 15,
    });
    stream._onAgentEvent({ event: 'replay_end', session_id: SID });
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'active', seq: 16,
    });

    expect(stream.status).toBe('failed');
    expect(sessionStatus()).toBe('failed');
    expect(telegramMocks.sendPlainToTelegram).not.toHaveBeenCalled();
  });

  it('keeps a real stopped SDK error distinct from a failed turn', () => {
    const stream = createStream();
    stream._onAgentEvent({
      event: 'error', session_id: SID, msg: 'client transport died', fatal: true, seq: 16,
    });
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'error', seq: 17,
    });

    expect(stream.status).toBe('error');
    expect(sessionStatus()).toBe('error');
    expect(persistedErrors()).toMatchObject([{
      provider: 'claude', message: 'client transport died', fatal: true,
    }]);
  });

  it('replay clears an older failed turn when a later assistant turn succeeded', () => {
    const stream = createStream();
    stream._onAgentEvent({
      event: 'replay_begin', session_id: SID, count: 8,
    });
    stream._onAgentEvent({
      event: 'effective_model', session_id: SID, model: '<synthetic>', seq: 30,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID,
      delta: 'API Error: 529 Overloaded.', seq: 31,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 32,
    });
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'active', seq: 33,
    });
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'thinking', seq: 34,
    });
    stream._onAgentEvent({
      event: 'effective_model', session_id: SID, model: 'claude-opus-5', seq: 35,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID,
      delta: 'The work completed successfully.', seq: 36,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'end_turn', seq: 37,
    });
    stream._onAgentEvent({
      event: 'replay_end', session_id: SID,
    });

    expect(stream.status).toBe('active');
    expect(sessionStatus()).toBe('active');
    expect(telegramMocks.sendPlainToTelegram).not.toHaveBeenCalled();
  });

  it('keeps ordinary successful turns on the provider-correct finished path', () => {
    for (const [kind, text, synthetic] of [
      ['claude', 'The requested work is complete.', undefined],
      ['codex', 'API Error: this is Codex text and is outside this rule.', undefined],
      // The model's own reply (not the CLI's `<synthetic>` notice): no failure.
      ['claude', 'API Error: 401 is what the staging gateway returns now, so I added a retry.', false],
    ] as const) {
      telegramMocks.sendPlainToTelegram.mockClear();
      const stream = createStream(kind);
      stream._onAgentEvent({
        event: 'assistant_text', session_id: SID, delta: text, seq: 20,
        ...(synthetic === undefined ? {} : { synthetic }),
      });
      stream._onAgentEvent({
        event: 'stop', session_id: SID, subtype: 'end_turn', seq: 21,
      });
      stream._onAgentEvent({
        event: 'status', session_id: SID, status: 'active', seq: 22,
      });

      expect(stream.status).toBe('active');
      expect(sessionStatus()).toBe('active');
      expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
        .toContain(`${kind === 'codex' ? 'Codex' : 'Claude'} finished its response`);
    }
  });

  it('treats a Codex subtype=error stop as a failed turn', () => {
    const stream = createStream('codex');
    stream._onAgentEvent({
      event: 'error', session_id: SID, msg: 'turn: app-server rejected the request', seq: 40,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 41,
    });

    expect(stream.status).toBe('failed');
    expect(sessionStatus()).toBe('failed');
    expect(persistedErrors()).toMatchObject([{
      type: 'session_error', provider: 'codex', kind: 'api',
      message: 'turn: app-server rejected the request', action: 'continue', fatal: false,
    }]);
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .toContain('Codex ended with an API error');
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .not.toContain('finished its response');
  });

  it('an interrupt is no failure and no finish: a card, ready, no unread marker, no Telegram (§14.127)', async () => {
    const unread = () => db.select().from(schema.agentSessions).all()
      .find((row: any) => row.id === SID)?.unreadStop;
    const PARENT = 'p'.repeat(32);
    db.insert(schema.agentSessions).values({
      id: PARENT, vpsId: VPS_ID, cwd: '/tmp', name: 'parent', status: 'active', handle: 'boss',
    }).run();
    db.update(schema.agentSessions).set({ parentSessionId: PARENT }).where(eq(schema.agentSessions.id, SID)).run();

    // The parent's interrupt_sub_session, Claude-shaped: is_error + aborted_streaming.
    const claude = createStream('claude');
    claude._onAgentEvent({ event: 'status', session_id: SID, status: 'thinking', seq: 50 });
    claude._onAgentEvent({ event: 'interrupted', session_id: SID, seq: 51 });
    claude._onAgentEvent({ event: 'assistant_text', session_id: SID, delta: 'Je regarde', seq: 52 });
    claude._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error_during_execution', is_error: true,
      terminal_reason: 'aborted_streaming', peer_request_id: null, seq: 53,
    });
    expect(claude.status).toBe('active');
    expect(sessionStatus()).toBe('active');
    expect(persistedErrors()).toMatchObject([{ kind: 'interrupted', message: 'Interrupted by @boss.', action: null }]);
    expect(unread()).toBe(0);

    // The stop button on a Codex turn.
    db.delete(schema.sessionMessages).run();
    const codex = createStream('codex');
    codex._onAgentEvent({ event: 'status', session_id: SID, status: 'thinking', seq: 60 });
    await codex.sendInterrupt(true);
    codex._onAgentEvent({ event: 'stop', session_id: SID, subtype: 'interrupted', peer_request_id: null, seq: 61 });
    expect(codex.status).toBe('active');
    expect(persistedErrors()).toMatchObject([{ kind: 'interrupted', message: 'Interrupted manually.' }]);
    expect(unread()).toBe(0);
    expect(telegramMocks.sendPlainToTelegram).not.toHaveBeenCalled();
  });

  it('turns a prompt-hook veto into a durable failure instead of a false success', () => {
    const stream = createStream('claude');
    stream._onAgentEvent({
      event: 'error', session_id: SID,
      msg: 'Claude blocked the prompt before it reached the model: UserPromptSubmit hook callback timed out after 30000ms',
      seq: 45,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error',
      terminal_reason: 'hook_blocked', is_error: true, seq: 46,
    });
    // The daemon returns to idle after ResultMessage; the failed-turn latch
    // must remain until the user explicitly retries.
    stream._onAgentEvent({
      event: 'status', session_id: SID, status: 'active', seq: 47,
    });

    expect(stream.status).toBe('failed');
    expect(sessionStatus()).toBe('failed');
    expect(persistedErrors()).toMatchObject([{
      provider: 'claude', kind: 'api', action: 'continue', fatal: false,
    }]);
    expect(persistedErrors()[0].message).toContain('blocked the prompt');
    expect(telegramMocks.sendPlainToTelegram.mock.calls[0][0])
      .not.toContain('finished its response');
  });

  it('persists a Codex auth failure with sign-in recovery, VPS columns untouched (§14.115)', () => {
    const stream = createStream('codex');
    stream._onAgentEvent({
      event: 'error', session_id: SID, msg: 'Not logged in. Run codex login.', seq: 50,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 51,
    });

    expect(persistedErrors()).toMatchObject([{
      provider: 'codex', kind: 'authentication', action: 'sign_in',
    }]);
    const [vps] = db.select().from(schema.vps).all();
    expect(vps.codexLoggedIn).toBe(1);
  });

  it('persists Claude quota reset as a UTC instant for automatic recovery', () => {
    const stream = createStream('claude');
    stream._onAgentEvent({
      event: 'rate_limit', session_id: SID, status: 'limited',
      resets_at: 1_800_000_000, seq: 60,
    });
    stream._onAgentEvent({
      event: 'assistant_text', session_id: SID,
      delta: 'API Error: 429 rate limit exceeded', seq: 61,
    });
    stream._onAgentEvent({
      event: 'stop', session_id: SID, subtype: 'error', seq: 62,
    });

    expect(persistedErrors()).toMatchObject([{
      provider: 'claude', kind: 'rate_limit', action: null,
      resetAt: 1_800_000_000_000,
    }]);
  });

  // S1 step review (second round): an overlapping resubscribe, a cut resume or a
  // restart from a pinned cursor replays OLD turns. A stop the hub already
  // handled (seq ≤ lastStopNotifiedSeq) must not re-apply its turn-end
  // status: an old failed turn re-latched 'failed' on a recovered session,
  // and the agent's post-subscribe `active` could not clear it.
  it.each(['claude', 'codex'] as const)('%s: replaying an older failed turn after its recovery leaves the session active', async (kind) => {
    const stream = createStream(kind);
    const ev = (e: Record<string, unknown>) => ({ session_id: SID, ...e });
    const failed = [
      ev({ event: 'error', msg: 'turn: the provider rejected the request', seq: 10 }),
      ev({ event: 'stop', subtype: 'error', is_error: true, seq: 11 }),
      ev({ event: 'status', status: 'active', seq: 12 }),
    ];
    for (const e of failed) stream._onAgentEvent(e);
    expect(stream.status).toBe('failed');
    await stream.sendUserMessage('Continue');
    // The recovered turn carries no assistant text (a tool call only).
    const recovered = [
      ev({ event: 'status', status: 'thinking', seq: 13 }),
      ev({ event: 'tool_use', id: 't14', name: 'Read', input: { file_path: '/x' }, seq: 14 }),
      ev({ event: 'stop', subtype: 'success', seq: 15 }),
      ev({ event: 'status', status: 'active', seq: 16 }),
    ];
    for (const e of recovered) stream._onAgentEvent(e);
    expect([stream.status, sessionStatus()]).toEqual(['active', 'active']);
    const errors = persistedErrors().length;
    telegramMocks.sendPlainToTelegram.mockClear();

    const replayInto = (s: any) => {
      s._onAgentEvent(ev({ event: 'replay_begin', count: 7 }));
      for (const e of [...failed, ...recovered]) s._onAgentEvent(e);
      s._onAgentEvent(ev({ event: 'replay_end' }));
      s._onAgentEvent(ev({ event: 'status', status: 'active' }));   // the agent's post-subscribe status
    };
    replayInto(stream);                                              // in-process (overlapping resubscribe, cut resume)
    expect([stream.status, sessionStatus()]).toEqual(['active', 'active']);

    // After a hub restart from a cursor pinned below the failed turn.
    const restarted = new SessionStream({
      id: SID, vpsId: VPS_ID, name: 'build', status: 'active', permissionMode: 'normal',
      nativeSessionId: null, kind, lastSeenSeq: 9, lastStopNotifiedSeq: 15,
    }) as any;
    replayInto(restarted);
    expect([restarted.status, sessionStatus()]).toEqual(['active', 'active']);
    expect(persistedErrors()).toHaveLength(errors);                  // nothing recorded twice
    expect(telegramMocks.sendPlainToTelegram).not.toHaveBeenCalled();
  });

  it('a failed stop the hub never handled (it was down) still latches on replay', () => {
    const stream = new SessionStream({
      id: SID, vpsId: VPS_ID, name: 'build', status: 'active', permissionMode: 'normal',
      nativeSessionId: null, kind: 'codex', lastSeenSeq: 9, lastStopNotifiedSeq: 8,
    }) as any;
    stream._onAgentEvent({ event: 'replay_begin', session_id: SID, count: 2 });
    stream._onAgentEvent({ event: 'error', session_id: SID, msg: 'turn: rejected', seq: 10 });
    stream._onAgentEvent({ event: 'stop', session_id: SID, subtype: 'error', seq: 11 });
    stream._onAgentEvent({ event: 'replay_end', session_id: SID });
    stream._onAgentEvent({ event: 'status', session_id: SID, status: 'active' });
    expect([stream.status, sessionStatus()]).toEqual(['failed', 'failed']);
  });
});
