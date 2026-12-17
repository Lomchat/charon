// The reminders' clock (CLAUDE.md §14.142). Every TICK_MS: a reminder whose
// time came becomes an occurrence (`waiting`), claimed by one UPDATE — at most
// one per slot, however long the hub was away; then each waiting occurrence
// goes as soon as its session can open a turn for it ALONE. It never joins a
// running turn (its answer must be its own), never answers nor denies a card,
// wakes a sleeping session, and says so when it gives up.
import 'server-only';
import crypto from 'node:crypto';
import { and, eq, inArray, isNotNull, lte, lt, ne } from 'drizzle-orm';
import {
  db, agentSessions, sessionPendingPermissions, sessionPendingQuestions, sessionReminders, type SessionReminder,
} from '@/lib/db';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { getOrCreateStream, markSessionUnread, resumeSession } from '@/lib/server/agent/sessionOps';
import {
  OFFLINE_NOTICE_MS, REMINDER_RETRY_MS, describeRepeat, formatInZone, lateLimitMs, latestSlot, nextSlot, reminderMessage,
  type ReminderWait,
} from '@/lib/reminders';
import { advanceOccurrence, endOccurrence, reminderView } from './reminderStore';

const TICK_MS = 10_000;
/** A sent reminder whose session is idle again after this long was answered by
 *  a turn whose end this hub did not hear. */
const SETTLE_AFTER_MS = 2 * 60_000;
/** One-offs that are over stay listed this long. */
const KEEP_OVER_S = 7 * 24 * 3600;
const ASLEEP = new Set(['sleeping', 'error', 'killed']);

type Clock = { timer: ReturnType<typeof setInterval> | null; serving: Set<string> };
const g = globalThis as typeof globalThis & { __charonReminders?: Clock };
const clock = (): Clock => (g.__charonReminders ??= { timer: null, serving: new Set() });

/** Due reminders of live (non-archived) sessions become occurrences. A slot
 *  passing while an older occurrence still waits replaces it: never a burst. */
function claimDue(now: number): void {
  const due = db.select({ r: sessionReminders }).from(sessionReminders)
    .innerJoin(agentSessions, eq(agentSessions.id, sessionReminders.sessionId))
    .where(and(inArray(sessionReminders.state, ['scheduled', 'waiting']), isNotNull(sessionReminders.nextRunAt),
      lte(sessionReminders.nextRunAt, now), eq(sessionReminders.paused, 0), eq(agentSessions.archived, 0))).all();
  for (const { r } of due) {
    if (clock().serving.has(r.sessionId)) continue;
    const view = reminderView(r);
    advanceOccurrence(r, {
      state: 'waiting', dueAt: latestSlot(view, r.nextRunAt!, now), nextRunAt: nextSlot(view, now),
      clientMessageId: crypto.randomUUID(), rowId: null, wait: null, attempts: 0, retryAt: null, noticed: 0, sentAt: null,
    });
  }
}

/** A permission, a blocking question or a plan waits on the user. */
function hasBlockingCard(sessionId: string): boolean {
  return !!db.select({ id: sessionPendingPermissions.id }).from(sessionPendingPermissions).where(and(
    eq(sessionPendingPermissions.sessionId, sessionId), eq(sessionPendingPermissions.status, 'pending'))).limit(1).get()
    || !!db.select({ id: sessionPendingQuestions.id }).from(sessionPendingQuestions).where(and(
      eq(sessionPendingQuestions.sessionId, sessionId), eq(sessionPendingQuestions.status, 'pending'),
      ne(sessionPendingQuestions.kind, 'async_question'))).limit(1).get();
}

/** Still waiting: show why, and tell the user once when only they (or their
 *  machine) can unblock it. */
function hold(row: SessionReminder, wait: ReminderWait, now: number, set: Partial<SessionReminder> = {}): void {
  const tell = !row.noticed && (wait === 'gate'
    || (wait === 'offline' && now - (row.dueAt ?? now) >= OFFLINE_NOTICE_MS));
  if (row.wait === wait && !tell && !Object.keys(set).length) return;
  if (!advanceOccurrence(row, { wait, ...set, ...(tell ? { noticed: 1 } : {}) }) || !tell) return;
  getOrCreateStream(row.sessionId)?.noticeReminder(wait === 'gate'
    ? `Reminder “${row.title}” is waiting for you to answer a card`
    : `Reminder “${row.title}” is waiting: the machine is unreachable`, wait === 'gate' ? 'permission' : 'session_error');
}

/** Why an occurrence was never sent in time, from what it last waited for. */
const MISSED_BECAUSE: Record<ReminderWait, string> = {
  busy: 'the session was busy', gate: 'a card was waiting for you', offline: 'the machine was unreachable',
  waking: 'the session did not start', retry: 'every attempt failed',
};

/** It will not be sent: unread marker, push and Telegram, like a failed turn. */
function giveUp(row: SessionReminder, result: 'failed' | 'missed', error: string): void {
  if (!endOccurrence(row, result, error)) return;
  console.warn(`[reminders] ${row.id} of ${row.sessionId} ${result}: ${error}`);
  markSessionUnread(row.sessionId);
  getOrCreateStream(row.sessionId)?.noticeReminder(`Reminder “${row.title}” ${result === 'missed' ? 'missed' : 'not sent'}`
    + `${row.dueAt ? `, due ${formatInZone(row.dueAt, row.timezone)}` : ''}: ${error}`, 'session_error');
}

/** One failed attempt: retried with a growing delay, then given up. */
function retry(row: SessionReminder, error: string, now: number): void {
  const delay = REMINDER_RETRY_MS[row.attempts];
  if (delay == null) { giveUp(row, 'failed', error); return; }
  advanceOccurrence(row, {
    state: 'waiting', wait: 'retry', attempts: row.attempts + 1, retryAt: now + delay, lastError: error.slice(0, 500),
  });
}

async function serve(row: SessionReminder, now: number): Promise<void> {
  const dueAt = row.dueAt ?? now;
  const limit = lateLimitMs(row.days != null);
  if (now - dueAt > limit) {
    giveUp(row, 'missed', `not sent within ${limit / 3600_000} h: ${row.wait ? MISSED_BECAUSE[row.wait as ReminderWait] : 'Charon was off'}`);
    return;
  }
  if (row.retryAt != null && row.retryAt > now) return;
  const stream = getOrCreateStream(row.sessionId);
  if (!stream) return;
  // The pool opens a connection nobody opened yet.
  if (getAgentClientForVpsId(stream.vpsId).status !== 'connected') { hold(row, 'offline', now); return; }
  if (hasBlockingCard(row.sessionId)) { hold(row, 'gate', now); return; }
  if (stream.reminderMustWait()) { hold(row, 'busy', now); return; }
  if (ASLEEP.has(stream.status)) {
    // Awake first, sent at a later tick once it runs: a wake that fails leaves
    // no half-sent message. A session that will not stay up runs out of tries.
    const tries = row.attempts;
    if (REMINDER_RETRY_MS[tries] == null) { giveUp(row, 'failed', row.lastError ?? 'the session does not start'); return; }
    hold(row, 'waking', now, { attempts: tries + 1, retryAt: tries ? now + REMINDER_RETRY_MS[tries - 1]! : null });
    try { await resumeSession(row.sessionId); } catch (e) {
      retry({ ...row, attempts: tries }, `the session could not be resumed: ${(e as Error)?.message ?? e}`, Date.now());
    }
    return;
  }
  // `sending` before the RPC: a turn that ends before its answer is read
  // settles this very occurrence.
  if (!advanceOccurrence(row, { state: 'sending', sentAt: now, wait: null })) return;
  const sending: SessionReminder = { ...row, state: 'sending' };
  const view = reminderView(row);
  try {
    const sent = await stream.sendReminder({
      id: row.id, title: row.title, prompt: row.prompt, schedule: describeRepeat(view), recurring: view.repeat != null,
      text: reminderMessage(view, dueAt, now), clientMessageId: row.clientMessageId ?? row.id, rowId: row.rowId,
      onRow: (rowId) => { advanceOccurrence(sending, { rowId }); },
    });
    if (sent) advanceOccurrence(sending, { state: 'running', lastError: null });
    else advanceOccurrence(sending, { state: 'waiting', wait: 'busy', sentAt: null });
  } catch (e) {
    retry(sending, (e as Error)?.message ?? String(e), Date.now());
  }
}

/** Reminders sent whose turn's end never reached this hub (it was down, the
 *  stop was replayed): the session's own state says how it ended. */
function settleSilent(now: number): void {
  for (const row of db.select().from(sessionReminders).where(eq(sessionReminders.state, 'running')).all()) {
    if (now - (row.sentAt ?? 0) < SETTLE_AFTER_MS) continue;
    const status = getOrCreateStream(row.sessionId)?.status;
    if (status === 'active' || status === 'background') endOccurrence(row, 'done');
    else if (status === 'failed') endOccurrence(row, 'failed', 'the turn ended in an error');
    else if (status && ASLEEP.has(status)) endOccurrence(row, 'failed', 'the session stopped before answering');
  }
}

/** One pass of the clock. Sessions are served side by side (a wake takes
 *  seconds), one occurrence at a time each. */
export async function runRemindersDue(now = Date.now()): Promise<void> {
  claimDue(now);
  settleSilent(now);
  db.delete(sessionReminders).where(and(inArray(sessionReminders.state, ['done', 'failed', 'missed']),
    lt(sessionReminders.updatedAt, Math.floor(now / 1000) - KEEP_OVER_S))).run();
  const waiting = db.select({ r: sessionReminders }).from(sessionReminders)
    .innerJoin(agentSessions, eq(agentSessions.id, sessionReminders.sessionId))
    .where(and(eq(sessionReminders.state, 'waiting'), eq(sessionReminders.paused, 0), eq(agentSessions.archived, 0)))
    .orderBy(sessionReminders.dueAt).all();
  const { serving } = clock();
  await Promise.all(waiting.map(async ({ r }) => {
    if (serving.has(r.sessionId)) return;
    serving.add(r.sessionId);
    try { await serve(r, now); } catch (e) {
      console.warn(`[reminders] ${r.id} of ${r.sessionId}: ${(e as Error)?.message ?? e}`);
    } finally { serving.delete(r.sessionId); }
  }));
}

/** Once per process. An occurrence claimed by a hub that died mid-send goes
 *  again under the same key: the agent drops it if it already had it. */
export function armReminders(): void {
  const c = clock();
  if (c.timer) return;
  db.update(sessionReminders).set({ state: 'waiting' }).where(eq(sessionReminders.state, 'sending')).run();
  c.timer = setInterval(() => {
    runRemindersDue().catch((e) => console.warn('[reminders] tick failed:', e));
  }, TICK_MS);
  c.timer.unref?.();
}
