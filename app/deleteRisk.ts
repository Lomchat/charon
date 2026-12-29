// What deleting sessions takes away, beyond their history (§14.147): their
// sub-sessions (§14.93), and what is still going on or still to come — work
// under way, reminders (§14.142), the CLI's own scheduled tasks. Pure, read off
// the session summaries. `grave` ⇒ the delete button must be held.
import { scheduledTaskStillFires } from '@/lib/autoSleep';
import { describeRepeat, reminderIsOver } from '@/lib/reminders';
import { describeSchedule, scheduledTaskTitle } from '@/lib/scheduledTasks';
import { isLiveRow, rowStatus } from '@/lib/sessionAttention';
import type { SessionListItem } from '@/lib/types/api';
import { subSessionsDeletedWith } from './sidebarSubSessions';

type Row = Pick<SessionListItem, 'id' | 'status' | 'liveStatus' | 'runningBgTasks' | 'reminders' | 'scheduledTasks'>
  & { parentSessionId?: string | null };

/** One prompt that will never be sent: a reminder, or the CLI's own (`cli`).
 *  `at` in epoch ms (null: due now); `every` in words. */
export type LostSchedule = { id: string; title: string; at: number | null; every: string | null; cli: boolean };

export type DeleteRisk<T> = {
  /** Every sub-session that goes too, in tree order. */
  subs: T[];
  /** Sub-sessions at work, chosen by hand or not. */
  working: T[];
  /** `subs` that only wait: deleted too, nothing cut short. */
  idle: T[];
  /** Background tasks still running, sub-sessions not counted. */
  tasks: number;
  /** Still to come, soonest first. */
  scheduled: LostSchedule[];
  grave: boolean;
};

/** The hub's own rule for a sub-session at work (sessionOps § SUB_SESSION_WORKING). */
const WORKING: ReadonlySet<string> = new Set(['thinking', 'starting', 'background']);
const isWorking = (s: Row) => WORKING.has(rowStatus(s));

export function deleteRisk<T extends Row>(targets: readonly T[], all: readonly T[], now: number): DeleteRisk<T> {
  const subs = subSessionsDeletedWith(targets.map((s) => s.id), all);
  const gone = [...targets, ...subs];
  const ids = new Set(gone.map((s) => s.id));
  const working = gone.filter((s) => s.parentSessionId && ids.has(s.parentSessionId) && isWorking(s));
  // `runningBgTasks` counts the sub-sessions at work below it as well (§14.91).
  const tasks = gone.reduce((n, s) => {
    const running = s.runningBgTasks ?? 0;
    return running ? n + Math.max(0, running - subSessionsDeletedWith([s.id], all).filter(isWorking).length) : n;
  }, 0);
  const scheduled = gone.flatMap((s): LostSchedule[] => [
    ...(s.reminders ?? []).filter((r) => !r.paused && !reminderIsOver(r))
      .map((r) => ({ id: r.id, title: r.title, at: r.nextRunAt, every: describeRepeat(r), cli: false })),
    // The CLI's die with it: only a live session still has any to lose.
    ...(isLiveRow(s) ? s.scheduledTasks?.tasks ?? [] : []).filter((t) => scheduledTaskStillFires(t, now))
      .map((t) => ({ id: t.id, title: scheduledTaskTitle(t), at: t.nextFireAt, every: t.recurring ? describeSchedule(t.schedule, true) : null, cli: true })),
  ]).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return {
    subs, working, idle: subs.filter((s) => !isWorking(s)), tasks, scheduled,
    grave: working.length + tasks + scheduled.length > 0,
  };
}
