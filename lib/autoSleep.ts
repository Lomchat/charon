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

type DozingLike = { status: string; liveStatus?: string | null; autoSleptAt?: number | null };

/** Asleep because the hub put it to sleep, not by hand. */
export function isDozing(s: DozingLike): boolean {
  return (s.liveStatus ?? s.status) === 'sleeping' && s.autoSleptAt != null;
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

/** A CLI task that would still fire if the CLI kept running. */
export function scheduledTaskStillFires(t: ScheduledTask, now: number): boolean {
  return t.recurring ? recurringExpiresAt(t) > now : t.nextFireAt != null && t.nextFireAt > now;
}
