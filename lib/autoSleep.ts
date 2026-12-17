// Auto-sleep (CLAUDE.md §14.137): the hub puts a session idle for long enough
// to sleep to free its processes, like a browser discarding an old tab. It is
// a plain `sleeping` session everywhere (resume, reconcile, updates, wake on
// send) plus `autoSleptAt`, which only the DISPLAY reads: a "dozing" session
// keeps its place in the normal sidebar view, where a manual pause hides
// behind the moon. Browser-safe.
import { recurringExpiresAt, type ScheduledTask } from './scheduledTasks';

/** Hub-wide setting: hours of silence before a session dozes; '0' = off. */
export const AUTO_SLEEP_SETTING = 'sessions.auto_sleep_hours';
export const AUTO_SLEEP_DEFAULT_HOURS = 48;
/** The choices Settings offers, and the only values the hub stores. */
export const AUTO_SLEEP_HOURS = [0, 24, 48, 168] as const;

export function isAutoSleepHours(raw: string): boolean {
  return (AUTO_SLEEP_HOURS as readonly number[]).includes(Number(raw)) && /^\d+$/.test(raw);
}

/** The setting's value in hours; unset or unknown ⇒ the default. */
export function autoSleepHours(raw: string | null | undefined): number {
  return raw != null && isAutoSleepHours(raw) ? Number(raw) : AUTO_SLEEP_DEFAULT_HOURS;
}

export function autoSleepLabel(hours: number): string {
  return hours === 0 ? 'off' : hours % 24 === 0 && hours > 24 ? `${hours / 24} d` : `${hours} h`;
}

/** Same for a finished sub-session the user never wrote in: hours before it
 *  sleeps out of sight (its parent's next message wakes it), then hours before
 *  it is DELETED. '0' = off. */
export const SUB_SLEEP_SETTING = 'sessions.sub_sleep_hours';
export const SUB_SLEEP_DEFAULT_HOURS = 1;
export const SUB_SLEEP_HOURS = [0, 1, 3, 12] as const;
export const SUB_DELETE_SETTING = 'sessions.sub_delete_hours';
export const SUB_DELETE_DEFAULT_HOURS = 24;
export const SUB_DELETE_HOURS = [0, 12, 24, 72] as const;

const isChoice = (choices: readonly number[], raw: string) => /^\d+$/.test(raw) && choices.includes(Number(raw));
export const isSubSleepHours = (raw: string): boolean => isChoice(SUB_SLEEP_HOURS, raw);
export const isSubDeleteHours = (raw: string): boolean => isChoice(SUB_DELETE_HOURS, raw);

export function subSleepHours(raw: string | null | undefined): number {
  return raw != null && isSubSleepHours(raw) ? Number(raw) : SUB_SLEEP_DEFAULT_HOURS;
}
export function subDeleteHours(raw: string | null | undefined): number {
  return raw != null && isSubDeleteHours(raw) ? Number(raw) : SUB_DELETE_DEFAULT_HOURS;
}

type DozingLike = {
  status: string; liveStatus?: string | null; autoSleptAt?: number | null;
  parentSessionId?: string | null; firstUserMessage?: string | null;
};

/** Asleep because the hub put it to sleep, not by hand. */
export function isDozing(s: DozingLike): boolean {
  return (s.liveStatus ?? s.status) === 'sleeping' && s.autoSleptAt != null;
}

/** A finished sub-session the hub put to sleep: out of the normal view, with
 *  the paused ones. One the user wrote in stays in sight, dozing. */
export function isRetiredSubSession(s: DozingLike): boolean {
  return isDozing(s) && s.parentSessionId != null && !s.firstUserMessage;
}

export type AutoSleepFacts = {
  /** Live status (stream, else row). */
  status: string;
  unreadStop: boolean;
  exempt: boolean;
  /** Newest of its last message, last view/wake and creation (ms). */
  lastTouchMs: number;
  /** Permissions, blocking questions, plan reviews: they die with the process. */
  pendingBlocking: number;
  /** Held or waiting inputs (§14.125): sent, not read yet. */
  unreadInputs: boolean;
  /** CLI crons/wakeups that would still fire — only while the CLI runs. */
  scheduledTasks: number;
  /** A hub-scheduled "continue" after a limit reset. */
  scheduledResume: boolean;
  /** On a visible screen right now. */
  onScreen: boolean;
  /** Native background tasks or sub-sessions at work. A thunk: the strict
   *  registry may fold the session's rows, asked last. */
  backgroundWork: () => boolean;
};

/** Why this session must stay awake, or null: it may doze. */
export function autoSleepBlocker(f: AutoSleepFacts, now: number, idleMs: number): string | null {
  if (f.exempt) return 'exempt';
  // `failed` + unread: its red cue is the whole point until read. Every other
  // status is working, waiting on its own work, or already asleep.
  if (!(f.status === 'active' || (f.status === 'failed' && !f.unreadStop))) return 'status';
  if (now - f.lastTouchMs < idleMs) return 'recent';
  if (f.onScreen) return 'on-screen';
  if (f.pendingBlocking > 0) return 'gate';
  if (f.unreadInputs) return 'inputs';
  if (f.scheduledTasks > 0) return 'scheduled';
  if (f.scheduledResume) return 'scheduled-resume';
  if (f.backgroundWork()) return 'background';
  return null;
}

export type SubDeleteFacts = AutoSleepFacts & {
  /** Asleep by auto-sleep: idle all the same. A pause by hand is not. */
  dozing: boolean;
  /** It still has sub-sessions of its own: they go first. */
  hasChildren: boolean;
  /** The user typed in it: theirs now, no longer its parent's errand. */
  userWrote: () => boolean;
};

/** Why this sub-session must be kept, or null: its answer is with its parent,
 *  nobody uses it, it may be deleted (§14.137). */
export function subDeleteBlocker(f: SubDeleteFacts, now: number, idleMs: number): string | null {
  if (f.hasChildren) return 'children';
  const blocker = autoSleepBlocker(f.dozing ? { ...f, status: 'active' } : f, now, idleMs);
  if (blocker) return blocker;
  return f.userWrote() ? 'user' : null;
}

/** A CLI task that would still fire if the CLI kept running. */
export function scheduledTaskStillFires(t: ScheduledTask, now: number): boolean {
  return t.recurring ? recurringExpiresAt(t) > now : t.nextFireAt != null && t.nextFireAt > now;
}
