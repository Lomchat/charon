// Reminders (CLAUDE.md §14.142): prompts the HUB sends back to an EXISTING
// conversation, once or on weekdays, whatever the provider, the session asleep
// and every browser closed. Pure rules, shared by the hub and the UI: what a
// date means, when an occurrence may go, what the model reads.
//
// Not the CLI's own tasks (lib/scheduledTasks.ts: they fire only while the CLI
// runs), nor routines (lib/routineSchedule.ts: each run is a NEW session).
import {
  describeSchedule, isValidSchedule, isValidTimezone, nextRunAt, partsIn, zonedToUtc, WEEKDAYS,
  type RoutineSchedule,
} from './routineSchedule';

/** scheduled → (its time comes) waiting → sending → running → done. A recurring
 *  one goes back to `scheduled`; a one-off stays `done`/`failed`/`missed`.
 *  `sending` = given to the agent, not acknowledged; `running` = the turn it
 *  opened is under way — accepted is not answered. */
export type ReminderState = 'scheduled' | 'waiting' | 'sending' | 'running' | 'done' | 'failed' | 'missed';
/** Why an occurrence waits: a turn runs, a card waits on the user, the machine
 *  is away, the session is waking up, or a failed send is retried. */
export type ReminderWait = 'busy' | 'gate' | 'offline' | 'waking' | 'retry';

export type ReminderView = {
  id: string;
  title: string;
  prompt: string;
  /** null = once. */
  repeat: { days: number[]; time: string } | null;
  timezone: string;
  nextRunAt: number | null;
  state: ReminderState;
  paused: boolean;
  /** The slot being served (or the last one served). */
  dueAt: number | null;
  wait: ReminderWait | null;
  sentAt: number | null;
  lastResult: 'done' | 'failed' | 'missed' | null;
  lastError: string | null;
  /** Epoch ms. */
  createdAt: number;
};

const MIN = 60_000;
const HOUR = 3600_000;

export const REMINDER_PROMPT_MAX = 8_000;
export const REMINDER_TITLE_MAX = 120;
/** Still to come, per session. */
export const REMINDERS_MAX_ACTIVE = 20;
/** Created per session and per day: a reminder that sets the next one must
 *  not become a loop. */
export const REMINDERS_MAX_PER_DAY = 30;
export const REMINDER_MAX_AHEAD_MS = 366 * 24 * HOUR;
/** Past this, a one-off is `missed` (and said so), not sent. */
export const ONCE_LATE_MS = 24 * HOUR;
/** A recurring one closer to its next slot than to this one skips it. */
export const RECURRING_LATE_MS = 12 * HOUR;
/** Failed sends: how long before each retry; past the last, `failed`. */
export const REMINDER_RETRY_MS = [1, 2, 5, 10, 20].map((m) => m * MIN);
/** An unreachable machine is worth a word after this long. */
export const OFFLINE_NOTICE_MS = 15 * MIN;

/** Terminal for a one-off: nothing will fire it again. */
export function reminderIsOver(r: Pick<ReminderView, 'state'>): boolean {
  return r.state === 'done' || r.state === 'failed' || r.state === 'missed';
}

export function lateLimitMs(recurring: boolean): number {
  return recurring ? RECURRING_LATE_MS : ONCE_LATE_MS;
}

// ── Dates ───────────────────────────────────────────────────────────────────

/** What an agent may ask for: exactly one of the three. */
export type ReminderWhen = {
  in_minutes?: unknown;
  at?: unknown;
  repeat_days?: unknown;
  repeat_time?: unknown;
  timezone?: unknown;
};
export type ParsedWhen = {
  runAt: number;
  timezone: string;
  repeat: { days: number[]; time: string } | null;
};

const AT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const DAY_NAMES = WEEKDAYS.map((d) => d.toLowerCase());

export function hasWhen(w: ReminderWhen): boolean {
  return w.in_minutes != null || w.at != null || w.repeat_days != null || w.repeat_time != null;
}

/** Reads one `when`. Wall-clock times are `w.timezone`'s, else `defaultZone`'s.
 *  Throws a message the model can act on. */
export function parseWhen(w: ReminderWhen, now: number, defaultZone: string): ParsedWhen {
  if (w.timezone != null && !isValidTimezone(w.timezone)) {
    throw new Error(`unknown timezone ${JSON.stringify(w.timezone)}: use an IANA name such as Europe/Paris`);
  }
  const timezone = (w.timezone as string | undefined) ?? defaultZone;
  const given = [w.in_minutes != null, w.at != null, w.repeat_days != null || w.repeat_time != null].filter(Boolean).length;
  if (given !== 1) throw new Error('give exactly one of: in_minutes, at, or repeat_time (with repeat_days)');

  if (w.in_minutes != null) {
    const n = Number(w.in_minutes);
    if (!Number.isFinite(n) || n < 1) throw new Error('in_minutes must be at least 1');
    return checked({ runAt: now + Math.round(n * MIN), timezone, repeat: null }, now);
  }
  if (w.at != null) {
    const m = typeof w.at === 'string' ? AT_RE.exec(w.at.trim()) : null;
    if (!m) throw new Error('at must be a local date and time, YYYY-MM-DDTHH:MM (put the zone in timezone)');
    const [y, mo, d, h, mi] = m.slice(1, 6).map(Number) as [number, number, number, number, number];
    const day = new Date(Date.UTC(y, mo - 1, d));
    if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59) {
      throw new Error(`at is not a real date: ${w.at}`);
    }
    return checked({ runAt: zonedToUtc(y, mo, d, h, mi, timezone), timezone, repeat: null }, now);
  }
  const repeat = { days: parseDays(w.repeat_days), time: normalTime(w.repeat_time) };
  const schedule: RoutineSchedule = { ...repeat, timezone };
  const runAt = isValidSchedule(schedule) ? nextRunAt(schedule, now) : null;
  if (runAt == null) throw new Error('repeat_time must be HH:MM, 24 h');
  return { runAt, timezone, repeat };
}

function checked(p: ParsedWhen, now: number): ParsedWhen {
  if (p.runAt <= now) {
    throw new Error(`that time is already past: it is now ${formatInZone(now, p.timezone)}`);
  }
  if (p.runAt - now > REMINDER_MAX_AHEAD_MS) throw new Error('a reminder can be at most one year ahead');
  return p;
}

function normalTime(v: unknown): string {
  const m = typeof v === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(v.trim()) : null;
  return m ? `${m[1]!.padStart(2, '0')}:${m[2]}` : '';
}

/** Absent = every day. */
function parseDays(v: unknown): number[] {
  if (v == null) return [0, 1, 2, 3, 4, 5, 6];
  const bad = () => new Error(`repeat_days must be a list among ${DAY_NAMES.join(', ')}`);
  if (!Array.isArray(v) || v.length === 0) throw bad();
  const days = v.map((d) => {
    const i = typeof d === 'string' ? DAY_NAMES.indexOf(d.trim().slice(0, 3).toLowerCase()) : -1;
    if (i < 0) throw bad();
    return i;
  });
  return [...new Set(days)].sort((a, b) => a - b);
}

const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** "Friday 18 December 2026, 09:00 (Europe/Paris)": no date left to guess. */
export function formatInZone(ms: number, timezone: string): string {
  const p = partsIn(ms, timezone);
  const pad = (n: number) => String(n).padStart(2, '0');
  const weekday = LONG_DAYS[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()];
  return `${weekday} ${p.d} ${LONG_MONTHS[p.m - 1]} ${p.y}, ${pad(p.h)}:${pad(p.min)} (${timezone})`;
}

/** "2 h 05 min", "3 d 4 h". */
export function formatSpan(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ${String(m % 60).padStart(2, '0')} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** "Every day · 09:00", "Mondays · 09:00"; null for a one-off. */
export function describeRepeat(r: Pick<ReminderView, 'repeat'>): string | null {
  return r.repeat ? describeSchedule(r.repeat) : null;
}

export function nextSlot(r: { repeat: ReminderView['repeat']; timezone: string }, after: number): number | null {
  return r.repeat ? nextRunAt({ ...r.repeat, timezone: r.timezone }, after) : null;
}

/** The latest slot that has come by `now`, `from` being one that has: after a
 *  long absence the older ones are skipped, not caught up. */
export function latestSlot(r: { repeat: ReminderView['repeat']; timezone: string }, from: number, now: number): number {
  // A slot comes back within 8 days: no need to walk a year of them.
  let slot = from;
  let next = nextSlot(r, Math.max(from, now - 9 * 24 * HOUR));
  while (next != null && next <= now) { slot = next; next = nextSlot(r, next); }
  return slot;
}

/** A title when the agent gave none: the prompt's first line. */
export function reminderTitle(title: unknown, prompt: string): string {
  const own = typeof title === 'string' ? title.trim() : '';
  const line = own || (prompt.trim().split('\n', 1)[0] ?? '').trim();
  return line.length > REMINDER_TITLE_MAX ? `${line.slice(0, REMINDER_TITLE_MAX - 1)}…` : line;
}

// ── What the model reads ────────────────────────────────────────────────────

/** Late enough to be worth saying, both to the model and on screen. */
const LATE_WORTH_SAYING_MS = 5 * MIN;

export function reminderMessage(
  r: Pick<ReminderView, 'id' | 'prompt' | 'repeat' | 'timezone'>, dueAt: number, now: number,
): string {
  const late = now - dueAt;
  const repeat = describeRepeat(r);
  const attrs = [
    `id="${r.id}"`,
    `due="${formatInZone(dueAt, r.timezone)}"`,
    ...(repeat ? [`repeats="${repeat}"`] : []),
    ...(late >= LATE_WORTH_SAYING_MS ? [`now="${formatInZone(now, r.timezone)}"`, `late="${formatSpan(late)}"`] : []),
  ];
  return `<charon-reminder ${attrs.join(' ')}>\n${r.prompt}\n</charon-reminder>\n`
    + 'Sent automatically by Charon: this reminder was set earlier in this conversation and the user may be away. '
    + 'Do what it asks now and answer here.'
    + (late >= LATE_WORTH_SAYING_MS ? ' It is late: say when it was due.' : '');
}
