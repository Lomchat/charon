// Reminders' rows and the agents' side of them (CLAUDE.md §14.142). An agent's
// charon_peer `schedule_*` reaches the hub as the transient
// `peer_schedule_request` event, answered by `peer_schedule_resolve`: the
// calling session comes from the transport, never from the model. No
// sessionOps import here (it imports this): the clock is reminders.ts.
import 'server-only';
import crypto from 'node:crypto';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { db, agentSessions, sessionReminders, type SessionReminder } from '@/lib/db';
import type { AgentEvent } from '@/lib/server/agent/types';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { getSetting, setSetting } from '@/lib/server/hub/settings';
import { markSummaryDirty } from '@/lib/server/sync/syncBus';
import { isValidTimezone } from '@/lib/routineSchedule';
import {
  REMINDERS_MAX_ACTIVE, REMINDERS_MAX_PER_DAY, REMINDER_PROMPT_MAX,
  describeRepeat, formatInZone, formatSpan, hasWhen, nextSlot, parseWhen, reminderIsOver, reminderTitle,
  type ParsedWhen, type ReminderState, type ReminderView, type ReminderWait, type ReminderWhen,
} from '@/lib/reminders';

const DAY_MS = 24 * 3600_000;
/** Set from inside a reminder's own turn, the next one is at least this far:
 *  "look again later" is fine, a tight loop is not. */
const CHAIN_MIN_MS = 15 * 60_000;

// Process-wide (§14.106). Requests already handled, and when each session last
// (re)scheduled something.
const g = globalThis as unknown as {
  __charonReminderRequests?: Map<string, number>; __charonReminderWrites?: Map<string, number[]>;
};
const seen = (g.__charonReminderRequests ??= new Map<string, number>());
const writes = (g.__charonReminderWrites ??= new Map<string, number[]>());

const nowS = () => Math.floor(Date.now() / 1000);

// ── The user's time zone ────────────────────────────────────────────────────
// "Tomorrow at 9" is the user's 9, not the server's: the zone of the last
// browser a human used (POST /api/focus), until they name another one.

export function noteUserTimezone(tz: unknown): void {
  if (!isValidTimezone(tz) || tz === getSetting('user.timezone')) return;
  setSetting('user.timezone', tz);
}

export function userTimezone(): string {
  const tz = getSetting('user.timezone');
  return isValidTimezone(tz) ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// ── Rows ────────────────────────────────────────────────────────────────────

export function reminderView(r: SessionReminder): ReminderView {
  let days: number[] = [];
  try { days = JSON.parse(r.days ?? '[]'); } catch {}
  return {
    id: r.id, title: r.title, prompt: r.prompt,
    repeat: r.days != null && r.time != null ? { days, time: r.time } : null,
    timezone: r.timezone, nextRunAt: r.nextRunAt,
    state: r.state as ReminderState, paused: r.paused === 1,
    dueAt: r.dueAt, wait: r.wait as ReminderWait | null, sentAt: r.sentAt,
    lastResult: r.lastResult as ReminderView['lastResult'], lastError: r.lastError,
    createdAt: r.createdAt * 1000,
  };
}

/** Soonest first. */
const bySoonest = (a: ReminderView, b: ReminderView) =>
  (a.nextRunAt ?? a.dueAt ?? Infinity) - (b.nextRunAt ?? b.dueAt ?? Infinity);

export function listReminders(sessionId: string): ReminderView[] {
  return db.select().from(sessionReminders).where(eq(sessionReminders.sessionId, sessionId)).all()
    .map(reminderView).sort(bySoonest);
}

/** What the session summaries carry: all but the ones answered for good (the
 *  conversation holds those). */
export function shownReminders(sessionIds: string[]): Map<string, ReminderView[]> {
  const out = new Map<string, ReminderView[]>();
  for (let i = 0; i < sessionIds.length; i += 400) {
    for (const r of db.select().from(sessionReminders).where(and(
      inArray(sessionReminders.sessionId, sessionIds.slice(i, i + 400)), ne(sessionReminders.state, 'done'))).all()) {
      const list = out.get(r.sessionId);
      if (list) list.push(reminderView(r)); else out.set(r.sessionId, [reminderView(r)]);
    }
  }
  for (const list of out.values()) list.sort(bySoonest);
  return out;
}

function ownReminder(sessionId: string, id: unknown): SessionReminder {
  const row = typeof id === 'string' ? db.select().from(sessionReminders)
    .where(and(eq(sessionReminders.id, id), eq(sessionReminders.sessionId, sessionId))).get() : undefined;
  if (!row) throw new Error(`no reminder ${JSON.stringify(id)} in this conversation (schedule_list shows them)`);
  return row;
}

/** No occurrence under way. */
const NO_OCCURRENCE = {
  dueAt: null, clientMessageId: null, rowId: null, wait: null, attempts: 0, retryAt: null, noticed: 0, sentAt: null,
} as const;

function whenColumns(w: ParsedWhen) {
  return {
    days: w.repeat ? JSON.stringify(w.repeat.days) : null, time: w.repeat?.time ?? null,
    timezone: w.timezone, nextRunAt: w.runAt, state: 'scheduled', ...NO_OCCURRENCE,
  };
}

/** Bounds on how fast a session may plan its own future. */
function checkPace(sessionId: string, runAt: number, now: number): void {
  const recent = (writes.get(sessionId) ?? []).filter((t) => now - t < DAY_MS);
  if (recent.length >= REMINDERS_MAX_PER_DAY) {
    throw new Error(`this conversation already set ${REMINDERS_MAX_PER_DAY} reminders in 24 h: ask the user first`);
  }
  if (runAt - now < CHAIN_MIN_MS && db.select({ id: sessionReminders.id }).from(sessionReminders).where(and(
    eq(sessionReminders.sessionId, sessionId), inArray(sessionReminders.state, ['sending', 'running']))).get()) {
    throw new Error(`a reminder set while answering one must be at least ${CHAIN_MIN_MS / 60_000} minutes ahead`);
  }
  writes.set(sessionId, [...recent, now]);
}

export function createReminder(
  sessionId: string, input: ReminderWhen & { prompt?: unknown; title?: unknown }, now = Date.now(),
): ReminderView {
  const session = db.select({ parent: agentSessions.parentSessionId, archived: agentSessions.archived })
    .from(agentSessions).where(eq(agentSessions.id, sessionId)).get();
  if (!session || session.archived) throw new Error('session not found');
  if (session.parent) {
    throw new Error('a sub-session cannot set reminders (it is deleted once idle): say in your answer what '
      + 'should happen and when, the session that started you can schedule it');
  }
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt) throw new Error('prompt is required: what to do when the time comes');
  if (prompt.length > REMINDER_PROMPT_MAX) throw new Error(`prompt is limited to ${REMINDER_PROMPT_MAX} characters`);
  const when = parseWhen(input, now, userTimezone());
  const open = db.select().from(sessionReminders).where(eq(sessionReminders.sessionId, sessionId)).all()
    .filter((r) => !reminderIsOver(reminderView(r)));
  // A tool call retried after a lost answer: the reminder it already made.
  const twin = open.find((r) => r.prompt === prompt && r.nextRunAt != null
    && r.days === whenColumns(when).days && Math.abs(r.nextRunAt - when.runAt) < 60_000);
  if (twin) return reminderView(twin);
  if (open.length >= REMINDERS_MAX_ACTIVE) {
    throw new Error(`at most ${REMINDERS_MAX_ACTIVE} reminders per conversation: delete some first`);
  }
  checkPace(sessionId, when.runAt, now);
  const id = crypto.randomBytes(4).toString('hex');
  db.insert(sessionReminders).values({
    id, sessionId, prompt, title: reminderTitle(input.title, prompt), ...whenColumns(when),
  }).run();
  markSummaryDirty(sessionId);
  return reminderView(ownReminder(sessionId, id));
}

export type ReminderPatch = ReminderWhen & { prompt?: unknown; title?: unknown; paused?: unknown };

/** Change any part of a reminder. A new time re-arms it, whatever it was doing. */
export function updateReminder(sessionId: string, id: unknown, patch: ReminderPatch, now = Date.now()): ReminderView {
  const row = ownReminder(sessionId, id);
  const set: Partial<typeof sessionReminders.$inferInsert> = {};
  if (patch.prompt != null) {
    const prompt = typeof patch.prompt === 'string' ? patch.prompt.trim() : '';
    if (!prompt || prompt.length > REMINDER_PROMPT_MAX) throw new Error(`prompt must be 1 to ${REMINDER_PROMPT_MAX} characters`);
    set.prompt = prompt;
    // A title made from the old prompt follows the new one.
    if (patch.title == null && row.title === reminderTitle(null, row.prompt)) set.title = reminderTitle(null, prompt);
  }
  if (patch.title != null) set.title = reminderTitle(patch.title, set.prompt ?? row.prompt);
  if (hasWhen(patch)) {
    const when = parseWhen({ ...patch, timezone: patch.timezone ?? row.timezone }, now, userTimezone());
    checkPace(sessionId, when.runAt, now);
    Object.assign(set, whenColumns(when), { paused: 0, lastError: null });
  } else if (patch.timezone != null) throw new Error('give the time again along with the new timezone');
  if (patch.paused != null) {
    set.paused = patch.paused === true ? 1 : 0;
    // Back on: a recurring one from its next slot, never the ones it slept through.
    const view = reminderView(row);
    if (!set.paused && row.paused && view.repeat && !hasWhen(patch)) {
      Object.assign(set, NO_OCCURRENCE, { state: 'scheduled', nextRunAt: nextSlot(view, now) });
    }
  }
  if (Object.keys(set).length) {
    db.update(sessionReminders).set({ ...set, updatedAt: nowS() }).where(eq(sessionReminders.id, row.id)).run();
    markSummaryDirty(sessionId);
  }
  return reminderView(ownReminder(sessionId, row.id));
}

/** The user's "send now" (a missed or failed one, mostly). */
export function makeReminderDue(sessionId: string, id: string, now = Date.now()): ReminderView {
  const row = ownReminder(sessionId, id);
  if (row.state === 'sending' || row.state === 'running') return reminderView(row);
  db.update(sessionReminders).set({
    ...NO_OCCURRENCE, state: 'waiting', dueAt: now, clientMessageId: crypto.randomUUID(), paused: 0, updatedAt: nowS(),
    ...(row.days == null ? { nextRunAt: null } : {}),
  }).where(eq(sessionReminders.id, row.id)).run();
  markSummaryDirty(sessionId);
  return reminderView(ownReminder(sessionId, row.id));
}

export function deleteReminder(sessionId: string, id: unknown): ReminderView {
  const row = ownReminder(sessionId, id);
  db.delete(sessionReminders).where(eq(sessionReminders.id, row.id)).run();
  markSummaryDirty(sessionId);
  return reminderView(row);
}

/** Write one occurrence's progress, only if it is still the one the caller
 *  read (`id`, state and key): a reminder moved or deleted meanwhile wins. */
export function advanceOccurrence(
  row: SessionReminder, set: Partial<typeof sessionReminders.$inferInsert>,
): boolean {
  const n = db.update(sessionReminders).set({ ...set, updatedAt: nowS() }).where(and(
    eq(sessionReminders.id, row.id), eq(sessionReminders.state, row.state),
    ...(row.clientMessageId ? [eq(sessionReminders.clientMessageId, row.clientMessageId)] : []),
  )).run().changes;
  if (n) markSummaryDirty(row.sessionId);
  return n > 0;
}

/** This occurrence is over: a recurring reminder waits for its next slot, a
 *  one-off keeps the verdict. */
export function endOccurrence(row: SessionReminder, result: 'done' | 'failed' | 'missed', error: string | null = null): boolean {
  return advanceOccurrence(row, {
    state: row.days != null ? 'scheduled' : result,
    lastResult: result, lastError: error?.slice(0, 500) ?? null,
    clientMessageId: null, rowId: null, wait: null, attempts: 0, retryAt: null, noticed: 0,
  });
}

/** The session's turn ended (`stop`), or its worker went away (`stopped`): the
 *  reminder that opened it is answered, or failed. `inputs` = what the turn
 *  says it read, when it says: another turn's end settles nothing. */
export function settleReminderTurn(
  sessionId: string, outcome: 'done' | 'failed' | 'stopped', o: { inputs?: unknown; error?: string | null } = {},
): void {
  const states = outcome === 'stopped' ? ['running'] : ['sending', 'running'];
  const rows = db.select().from(sessionReminders).where(and(
    eq(sessionReminders.sessionId, sessionId), inArray(sessionReminders.state, states))).all();
  for (const row of rows) {
    if (Array.isArray(o.inputs) && o.inputs.length && !o.inputs.includes(row.clientMessageId)) continue;
    if (outcome === 'done') endOccurrence(row, 'done');
    else endOccurrence(row, 'failed', o.error ?? 'the session stopped before answering');
  }
}

/** Out of the archive: reminders resume from now. A one-off whose time passed
 *  is marked missed, never fired by the unarchiving. */
export function rearmUnarchived(sessionId: string, now = Date.now()): void {
  for (const row of db.select().from(sessionReminders).where(eq(sessionReminders.sessionId, sessionId)).all()) {
    const view = reminderView(row);
    if (reminderIsOver(view)) continue;
    if (view.repeat) advanceOccurrence(row, { ...NO_OCCURRENCE, state: 'scheduled', nextRunAt: nextSlot(view, now) });
    else if ((row.nextRunAt ?? row.dueAt ?? 0) <= now) endOccurrence(row, 'missed', 'the session was archived');
  }
}

// ── The agents' tools ───────────────────────────────────────────────────────

const WAIT_TEXT: Record<ReminderWait, string> = {
  busy: 'waiting for the current turn to end', gate: 'waiting for the user to answer a card',
  offline: 'waiting for the machine to reconnect', waking: 'waking the session', retry: 'retrying after a failed send',
};

/** A reminder as the model reads it: dates in words, so it can confirm them. */
function forModel(r: ReminderView, now: number): Record<string, unknown> {
  const repeats = describeRepeat(r);
  return {
    id: r.id, title: r.title, prompt: r.prompt,
    ...(repeats ? { repeats } : {}),
    ...(r.nextRunAt != null ? { next: formatInZone(r.nextRunAt, r.timezone), in: formatSpan(r.nextRunAt - now) } : {}),
    status: r.paused ? 'paused' : r.state === 'waiting' && r.wait ? WAIT_TEXT[r.wait] : r.state,
    ...(r.lastResult && !reminderIsOver(r) ? { last_result: r.lastResult } : {}),
    ...(r.lastError ? { last_error: r.lastError } : {}),
  };
}

export function runScheduleOp(
  sessionId: string, op: string, args: Record<string, unknown>, now = Date.now(),
): Record<string, unknown> {
  switch (op) {
    case 'create': return { reminder: forModel(createReminder(sessionId, args, now), now) };
    case 'list': return {
      now: formatInZone(now, userTimezone()),
      reminders: listReminders(sessionId).map((r) => forModel(r, now)),
    };
    case 'update': return { reminder: forModel(updateReminder(sessionId, args.id, args, now), now) };
    case 'delete': return { deleted: deleteReminder(sessionId, args.id).id };
    default: throw new Error(`unknown schedule operation: ${op}`);
  }
}

type ScheduleRequest = Extract<AgentEvent, { event: 'peer_schedule_request' }>;

export async function handlePeerScheduleRequest(sessionId: string, ev: ScheduleRequest): Promise<void> {
  const now = Date.now();
  for (const [id, at] of seen) if (now - at > 5 * 60_000) seen.delete(id);
  if (!ev.request_id || seen.has(ev.request_id)) return;
  seen.set(ev.request_id, now);
  let answer: Record<string, unknown>;
  try {
    const args = ev.args && typeof ev.args === 'object' ? ev.args : {};
    answer = { ok: true, result: runScheduleOp(sessionId, ev.op, args, now) };
  } catch (e) {
    answer = { ok: false, error: ((e as Error)?.message ?? String(e)).slice(0, 400) };
  }
  const vpsId = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions)
    .where(eq(agentSessions.id, sessionId)).get()?.vpsId;
  if (!vpsId) return;
  try {
    await getAgentClientForVpsId(vpsId).call('peer_schedule_resolve', { request_id: ev.request_id, ...answer });
  } catch (e) {
    console.warn(`[reminders] peer_schedule_resolve failed: ${(e as Error)?.message ?? e}`);
  }
}
