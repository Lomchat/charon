// Reminders (CLAUDE.md §14.142): a wrong hour, a reminder lost, sent twice or
// sent into someone else's turn is what must never happen.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { formatInZone, parseWhen, reminderMessage } from '@/lib/reminders';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/hub/webPush', () => ({ sendPushToAll: vi.fn(async () => {}) }));
vi.mock('@/lib/server/hub/telegram', () => ({
  sendPermissionToTelegram: vi.fn(async () => {}),
  sendQuestionToTelegram: vi.fn(async () => {}),
  markInteractionResolvedInTelegram: vi.fn(() => {}),
  sendPlainToTelegram: vi.fn(async () => {}),
}));
const agent = vi.hoisted(() => ({ client: null as any }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: () => agent.client,
  getAgentClient: () => agent.client,
  dropAgentClient: async () => {},
}));

const PARIS = 'Europe/Paris';
const THU = Date.UTC(2026, 11, 17, 15, 30); // Thursday 17 December 2026, 16:30 in Paris
const MIN = 60_000;
const HOUR = 3600_000;

describe('what a date means', () => {
  it('reads a local time in the named zone, else the user\'s', () => {
    expect(parseWhen({ at: '2026-12-18T09:00', timezone: PARIS }, THU, 'Asia/Jerusalem').runAt).toBe(Date.UTC(2026, 11, 18, 8));
    expect(parseWhen({ at: '2026-12-18T09:00' }, THU, 'Asia/Jerusalem').runAt).toBe(Date.UTC(2026, 11, 18, 7));
    expect(parseWhen({ in_minutes: 60 }, THU, PARIS).runAt).toBe(THU + HOUR);
    expect(formatInZone(Date.UTC(2026, 11, 18, 8), PARIS)).toBe('Friday 18 December 2026, 09:00 (Europe/Paris)');
  });
  it('repeats at the same wall-clock time across a clock change', () => {
    const monday = { repeat_days: ['mon'], repeat_time: '9:00', timezone: PARIS };
    expect(parseWhen(monday, THU, PARIS)).toMatchObject({ runAt: Date.UTC(2026, 11, 21, 8), repeat: { days: [1], time: '09:00' } });
    // Summer time starts on 28 March 2027.
    expect(parseWhen(monday, Date.UTC(2027, 2, 27), PARIS).runAt).toBe(Date.UTC(2027, 2, 29, 7));
  });
  it('refuses what it cannot place', () => {
    const bad = (w: object) => () => parseWhen(w, THU, PARIS);
    expect(bad({ at: '2026-12-17T16:00' })).toThrow(/already past: it is now Thursday 17 December 2026, 16:30/);
    expect(bad({ at: '2026-02-30T09:00' })).toThrow(/not a real date/);
    expect(bad({ at: '2026-12-18T09:00Z' })).toThrow(/YYYY-MM-DDTHH:MM/);
    expect(bad({ at: '2026-12-18T09:00', timezone: 'Paris' })).toThrow(/IANA/);
    expect(bad({})).toThrow(/exactly one/);
    expect(bad({ in_minutes: 5, at: '2026-12-18T09:00' })).toThrow(/exactly one/);
    expect(bad({ repeat_days: ['lundi'], repeat_time: '09:00' })).toThrow(/mon/);
    expect(bad({ repeat_days: ['mon'], repeat_time: '25:00' })).toThrow(/HH:MM/);
  });
  it('tells the model when it comes late', () => {
    const r = { id: 'a1', prompt: 'check', repeat: null, timezone: PARIS };
    expect(reminderMessage(r, THU, THU + 10_000)).not.toContain('late');
    expect(reminderMessage(r, THU, THU + 125 * MIN)).toContain('late="2 h 05 min"');
  });
});

const VPS = 'vps-reminders';
const SID = 'd'.repeat(32);
let db: any;
let schema: typeof import('@/lib/db');
let ops: typeof import('@/lib/server/agent/sessionOps');
let store: typeof import('@/lib/server/hub/reminderStore');
let clock: typeof import('@/lib/server/hub/reminders');
let calls: Array<{ method: string; params: any }>;
let refuse: string | null;
let now: number;

beforeAll(async () => {
  schema = await import('@/lib/db');
  db = schema.db;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: VPS, name: 'rem', ip: '127.0.0.1', sshUser: 'root' }).onConflictDoNothing().run();
  db.insert(schema.appSettings).values({ key: 'notif.global_enabled', value: 'false' }).onConflictDoNothing().run();
  ops = await import('@/lib/server/agent/sessionOps');
  store = await import('@/lib/server/hub/reminderStore');
  clock = await import('@/lib/server/hub/reminders');
});

beforeEach(() => {
  now = Date.now();
  calls = [];
  refuse = null;
  db.insert(schema.agentSessions).values({ id: SID, vpsId: VPS, cwd: '/tmp', status: 'active' }).run();
  agent.client = {
    vps: { id: VPS }, status: 'connected',
    call: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === 'send_input' && refuse) throw new Error(refuse);
      if (method === 'resume_session') return { ok: true, status: 'active' };
      return { ok: true };
    },
    subscribe: () => {}, unsubscribe: () => {}, resubscribe: () => {}, setAfterSeq: () => {},
  };
});

afterEach(() => {
  for (const s of ops.listStreams()) s.detach();
  (globalThis as any)._sessionStreams?.clear();
  (globalThis as any).__charonReminderWrites?.clear();
  db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, SID)).run();
});

const inputs = () => calls.filter((c) => c.method === 'send_input').map((c) => c.params);
const reminder = () => store.listReminders(SID)[0]!;
const cards = () => db.select().from(schema.sessionMessages).where(eq(schema.sessionMessages.sessionId, SID)).all()
  .filter((r: any) => r.role === 'event' && JSON.parse(r.content).source === 'reminder');
const stream = () => ops.getOrCreateStream(SID)! as any;
let seq = 1;
/** The turn the reminder opened ends. */
const stop = (e: object = {}) => stream()._onAgentEvent({ session_id: SID, event: 'stop', subtype: 'success', seq: seq++, ts: Date.now() / 1000, ...e });
const once = () => store.createReminder(SID, { prompt: 'How did it go?', in_minutes: 60 }, now);
const later = (ms: number) => clock.runRemindersDue(now + ms);

describe('a reminder comes back to its conversation', () => {
  it('once, at its time, as a turn nobody typed — and is done when answered', async () => {
    once();
    await later(59 * MIN);
    expect(inputs()).toHaveLength(0);
    await later(HOUR + 1000);
    await later(HOUR + 11_000);
    expect(inputs()).toHaveLength(1);
    expect(inputs()[0]).toMatchObject({ composed: true, client_message_id: expect.any(String) });
    expect(inputs()[0].content).toContain('How did it go?');
    // Sent is not answered.
    expect(reminder().state).toBe('running');
    expect(cards()).toHaveLength(1);
    // Another input's turn ending answers nothing.
    stop({ inputs: ['someone-else'] });
    expect(reminder().state).toBe('running');
    stop({ inputs: [inputs()[0].client_message_id] });
    expect(reminder().state).toBe('done');
    await later(2 * HOUR);
    expect(inputs()).toHaveLength(1);
  });

  it('waits for the end of a running turn, and for the user\'s card, without denying it', async () => {
    once();
    stream().status = 'thinking';
    await later(HOUR + 1000);
    expect(reminder()).toMatchObject({ state: 'waiting', wait: 'busy' });
    stream().status = 'active';
    db.insert(schema.sessionPendingPermissions).values({ id: 'perm-1', sessionId: SID, toolName: 'Bash', toolInput: '{}' }).run();
    await later(HOUR + 11_000);
    expect(reminder()).toMatchObject({ state: 'waiting', wait: 'gate' });
    expect(calls).toHaveLength(0);
    expect(db.select().from(schema.sessionPendingPermissions).get().status).toBe('pending');
    db.delete(schema.sessionPendingPermissions).run();
    await later(HOUR + 21_000);
    expect(inputs()).toHaveLength(1);
  });

  it('wakes a sleeping session first; an archived one stays quiet, then starts afresh', async () => {
    once();
    db.update(schema.agentSessions).set({ status: 'sleeping', archived: 1 }).where(eq(schema.agentSessions.id, SID)).run();
    await later(HOUR + 1000);
    expect(calls).toHaveLength(0);
    db.update(schema.agentSessions).set({ archived: 0 }).where(eq(schema.agentSessions.id, SID)).run();
    await later(HOUR + 11_000);
    expect(calls.map((c) => c.method)).toEqual(['resume_session']);
    await later(HOUR + 21_000);
    expect(calls.map((c) => c.method)).toEqual(['resume_session', 'send_input']);
    // Unarchived after its time: said missed, not fired.
    store.createReminder(SID, { prompt: 'too old', in_minutes: 20 }, now);
    store.rearmUnarchived(SID, now + HOUR);
    expect(store.listReminders(SID).find((r) => r.prompt === 'too old')!.state).toBe('missed');
  });

  it('retries a failed send under the same key, one card only', async () => {
    once();
    refuse = 'timeout on resume_session';
    await later(HOUR + 1000);
    expect(reminder()).toMatchObject({ state: 'waiting', wait: 'retry' });
    refuse = null;
    stream().status = 'active';
    await clock.runRemindersDue(Date.now() + 2 * HOUR);
    const keys = new Set(inputs().map((p) => p.client_message_id));
    expect(keys.size).toBe(1);
    expect(cards()).toHaveLength(1);
    expect(reminder().state).toBe('running');
  });

  it('after a long absence: one catch-up for a recurring one, a missed notice for a one-off', async () => {
    const r = store.createReminder(SID, { prompt: 'daily', repeat_time: '09:00', timezone: PARIS }, now);
    // Three slots passed; the last one 1 h ago.
    await clock.runRemindersDue(r.nextRunAt! + 2 * 24 * HOUR + HOUR);
    expect(inputs()).toHaveLength(1);
    expect(inputs()[0].content).toContain('late="');
    stop();
    expect(reminder()).toMatchObject({ state: 'scheduled', lastResult: 'done' });
    expect(reminder().nextRunAt).toBeGreaterThan(r.nextRunAt! + 2 * 24 * HOUR + HOUR);
    store.deleteReminder(SID, r.id);

    once();
    await later(26 * HOUR);
    expect(inputs()).toHaveLength(1);
    expect(reminder().state).toBe('missed');
    expect(db.select().from(schema.agentSessions).where(eq(schema.agentSessions.id, SID)).get().unreadStop).toBe(1);
  });

  it('a failed turn is a failed reminder', async () => {
    once();
    await later(HOUR + 1000);
    stop({ subtype: 'error', is_error: true });
    expect(reminder().state).toBe('failed');
  });
});

describe('what an agent may set', () => {
  it('is its own, deduplicated, and never a loop', async () => {
    const a = store.runScheduleOp(SID, 'create', { prompt: 'x', in_minutes: 60 }, now) as any;
    const b = store.runScheduleOp(SID, 'create', { prompt: 'x', in_minutes: 60 }, now + 5000) as any;
    expect(b.reminder.id).toBe(a.reminder.id);
    expect(() => store.runScheduleOp('e'.repeat(32), 'delete', { id: a.reminder.id })).toThrow(/no reminder/);
    await later(HOUR + 1000);
    expect(() => store.createReminder(SID, { prompt: 'again', in_minutes: 1 })).toThrow(/at least 15 minutes/);
    db.update(schema.agentSessions).set({ parentSessionId: 'p' }).where(eq(schema.agentSessions.id, SID)).run();
    expect(() => store.createReminder(SID, { prompt: 'sub', in_minutes: 60 })).toThrow(/sub-session/);
  });

  it('a new time re-arms it; paused, it stays quiet', async () => {
    const r = once();
    store.updateReminder(SID, r.id, { paused: true }, now);
    await later(HOUR + 1000);
    expect(calls).toHaveLength(0);
    const moved = store.updateReminder(SID, r.id, { in_minutes: 120 }, now);
    expect(moved).toMatchObject({ paused: false, state: 'scheduled', nextRunAt: now + 2 * HOUR });
    await later(2 * HOUR + 1000);
    expect(inputs()).toHaveLength(1);
  });
});
