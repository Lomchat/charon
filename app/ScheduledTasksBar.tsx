'use client';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import TaskModal, { TaskGroup } from './TaskModal';
import { IconAlarm } from './icons';
import { outcome } from './outcome';
import { fmtCountdown, fmtMoment } from './taskTime';
import { api } from '@/lib/api';
import { describeRepeat, reminderIsOver, type ReminderView, type ReminderWait } from '@/lib/reminders';
import {
  describeSchedule, recurringExpiresAt, scheduledTaskBody, scheduledTaskTitle,
  type ScheduledTask, type ScheduledTasksState,
} from '@/lib/scheduledTasks';

// ── ScheduledTasksBar ────────────────────────────────────────────────────────
// The line beside BgTasksBar for what will WAKE this session later, straight
// from the session summary: Charon's reminders (lib/reminders.ts, §14.142:
// they fire asleep too, and are held, cancelled or sent from here) and the
// CLI's CronCreate / ScheduleWakeup / /loop tasks (lib/scheduledTasks.ts:
// read-only, nothing can cancel one from outside the CLI). Click → a modal
// with each one's next run, its schedule and the prompt it will send.
//
// Memo'd with its own ticker (per 30 s, per second while the modal is open,
// only while there is something to show), so the countdowns never re-render
// the chat (§14.38).

/** States in which the CLI process runs, hence in which its tasks can fire. */
const AWAKE: ReadonlySet<string> = new Set(['starting', 'active', 'thinking', 'background', 'failed']);

/** Soonest first; a task with no known next run goes last. */
function bySoonest(a: ScheduledTask, b: ScheduledTask): number {
  if (a.nextFireAt == null || b.nextFireAt == null) return a.nextFireAt == null ? (b.nextFireAt == null ? 0 : 1) : -1;
  return a.nextFireAt - b.nextFireAt;
}

/** "this task's next run", in words, for the bar and the card's pill. */
function whenLabel(t: ScheduledTask, now: number, paused: boolean): string {
  if (paused) return 'paused';
  if (t.nextFireAt == null) return t.recurring ? 'next run unknown' : 'due';
  return fmtCountdown(t.nextFireAt, now);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

const WAIT_LABEL: Record<ReminderWait, string> = {
  busy: 'after the current turn', gate: 'answer the card first', offline: 'machine unreachable',
  waking: 'waking the session', retry: 'retrying',
};

/** The reminder's pill: its countdown, or what it is doing instead. */
function reminderPill(r: ReminderView, now: number): { label: string; tone: string } {
  if (reminderIsOver(r)) return { label: r.state === 'missed' ? 'missed' : r.state === 'failed' ? 'failed' : 'done', tone: r.state === 'done' ? 'completed' : 'failed' };
  if (r.paused) return { label: 'paused', tone: 'paused' };
  if (r.state === 'sending' || r.state === 'running') return { label: 'answering', tone: 'running' };
  if (r.state === 'waiting') return { label: 'due', tone: 'due' };
  return { label: r.nextRunAt != null ? fmtCountdown(r.nextRunAt, now) : 'due', tone: 'scheduled' };
}

function ScheduledTasksBarImpl({ state, reminders: allReminders, sessionId, sessionStatus }: {
  state: ScheduledTasksState | null | undefined;
  reminders: ReminderView[] | undefined;
  sessionId: string;
  sessionStatus: string;
}) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const tasks = state?.tasks;
  const reminders = allReminders ?? NO_REMINDERS;
  const count = (tasks?.length ?? 0) + reminders.length;
  const sorted = useMemo(() => [...(tasks ?? [])].sort(bySoonest), [tasks]);

  useEffect(() => {
    if (count === 0) return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), open ? 1000 : 30_000);
    return () => clearInterval(iv);
  }, [count, open]);

  const close = useCallback(() => setOpen(false), []);

  if (count === 0) return null;
  const paused = !AWAKE.has(sessionStatus);
  const stuck = reminders.filter(reminderIsOver);
  // What comes next: a sleeping session's CLI tasks do not.
  const upcoming = [
    ...reminders.filter((r) => !reminderIsOver(r) && !r.paused)
      .map((r) => ({ at: r.state === 'scheduled' ? r.nextRunAt : r.dueAt, title: r.title })),
    ...(paused ? [] : sorted.map((t) => ({ at: t.nextFireAt, title: scheduledTaskTitle(t) }))),
  ].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  const next = upcoming[0];
  const headline = sorted.length === 0 ? plural(reminders.length, 'reminder')
    : reminders.length === 0 ? plural(sorted.length, 'scheduled task') : `${count} scheduled`;
  const once = sorted.filter((t) => !t.recurring);
  const recurring = sorted.filter((t) => t.recurring);
  // The cron fields are the VPS's local time; the moments below are this
  // browser's. Say so only when the two differ.
  const tz = state?.tz;
  const otherZone = tz && tz.offsetMin !== -new Date(now).getTimezoneOffset();

  const card = (t: ScheduledTask) => {
    const label = whenLabel(t, now, paused);
    const tone = paused ? 'paused' : t.nextFireAt == null || t.nextFireAt < now - 60_000 ? 'due' : 'scheduled';
    const body = scheduledTaskBody(t);
    return (
      <article key={t.id} className={`tm-card ${tone}`}>
        <div className="tm-card-top">
          <span className={`tm-pill ${tone}`}><i aria-hidden />{label}</span>
          <span className="tm-card-title">{scheduledTaskTitle(t)}</span>
        </div>
        <div className="tm-when">
          {t.nextFireAt != null && (
            <strong title={t.recurring
              ? 'The CLI spreads recurring tasks out: each runs a fixed delay (up to 30 min) after its slot'
              : undefined}>
              {paused ? 'would run ' : ''}{fmtMoment(t.nextFireAt, now)}
            </strong>
          )}
          <span title={`cron: ${t.schedule}`}>
            {describeSchedule(t.schedule, t.recurring)}{otherZone ? ` (machine time${tz?.name ? `, ${tz.name}` : ''})` : ''}
          </span>
        </div>
        <div className="tm-meta">
          <span className="tm-tag">{t.recurring ? 'recurring' : 'once'}</span>
          <span>created {fmtMoment(t.createdAt, now)}</span>
          {t.recurring && <span>expires ≈ {fmtMoment(recurringExpiresAt(t), now)}</span>}
          <span className="tm-id">{t.id}</span>
        </div>
        {body && <PromptBlock text={body} />}
      </article>
    );
  };

  return (
    <>
      <button
        type="button"
        className={`bgtasks-bar sched${stuck.length ? ' stuck' : next ? '' : ' paused'}`}
        onClick={() => setOpen(true)}
        title="click for what is scheduled"
      >
        <span className="bgtasks-ico" aria-hidden><IconAlarm /></span>
        <span className="bgtasks-headline">
          {stuck.length ? `reminder ${stuck[0]!.state}` : headline}{!stuck.length && !next ? ' · paused' : ''}
        </span>
        <span className="bgtasks-snippet">
          {stuck.length ? stuck[0]!.title
            : next ? `${next.title}${next.at != null ? ` · ${fmtMoment(next.at, now)} (${fmtCountdown(next.at, now)})` : ''}`
              : sorted.length ? 'they run again once the session wakes up' : reminders[0]?.title}
        </span>
        <span className="bgtasks-more" aria-hidden>▸ details</span>
      </button>

      {open && (
        <TaskModal
          icon={<IconAlarm />}
          tone="scheduled"
          title="Scheduled tasks"
          subtitle={<>
            {plural(count, 'prompt')} this session will get by itself
            {sorted.length > 0 && otherZone && ` · schedules in machine time${tz?.name ? ` (${tz.name})` : ''}, times below in yours`}
          </>}
          onClose={close}
          note="To change one, ask the session."
        >
          <TaskGroup label="Reminders" count={reminders.length}>
            {reminders.map((r) => <ReminderCard key={r.id} r={r} now={now} sessionId={sessionId} />)}
          </TaskGroup>
          {paused && sorted.length > 0 && (
            <div className="tm-banner">
              This session is paused. Its tasks run only while it is awake: the CLI restores
              them when the session resumes.
            </div>
          )}
          <TaskGroup label="Once" count={once.length}>{once.map(card)}</TaskGroup>
          <TaskGroup label="Recurring" count={recurring.length}>{recurring.map(card)}</TaskGroup>
        </TaskModal>
      )}
    </>
  );
}

const NO_REMINDERS: ReminderView[] = [];

/** The clock a reminder was set by, when it is not this browser's. */
function timeIn(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
}

/** One reminder: when, what, and its actions. The hub's answer moves the card
 *  (the summary frame): nothing optimistic, a refusal is said on the card. */
function ReminderCard({ r, now, sessionId }: { r: ReminderView; now: number; sessionId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const over = reminderIsOver(r);
  const pill = reminderPill(r, now);
  const repeat = describeRepeat(r);
  const zone = r.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? r.timezone : null;
  const at = over || r.nextRunAt == null ? r.dueAt : r.nextRunAt;
  const act = async (work: Promise<unknown>) => {
    setBusy(true); setError(null);
    const res = await outcome(work, 'The reminder could not be changed.');
    setBusy(false);
    if (!res.ok) setError(res.message);
  };
  return (
    <article className={`tm-card ${pill.tone}`}>
      <div className="tm-card-top">
        <span className={`tm-pill ${pill.tone}`}><i aria-hidden />{pill.label}</span>
        <span className="tm-card-title">{r.title}</span>
      </div>
      <div className="tm-when">
        {at != null && <strong>{fmtMoment(at, now)}</strong>}
        {repeat ? <span>{repeat}{zone ? ` (${zone})` : ''}</span>
          : zone && at != null && <span>{timeIn(at, zone)} ({zone})</span>}
        {r.state === 'waiting' && !r.paused && r.wait && <span>{WAIT_LABEL[r.wait]}</span>}
      </div>
      {(over || (r.lastResult && r.lastResult !== 'done')) && r.lastError && (
        <div className="tm-error">{over ? '' : `last time ${r.lastResult}: `}{r.lastError}</div>
      )}
      <PromptBlock text={r.prompt} />
      {error && <div className="tm-error" role="alert">{error}</div>}
      <div className="tm-actions">
        {over ? (
          <button type="button" className="st-btn sm" disabled={busy}
            onClick={() => void act(api.patchReminder(sessionId, r.id, { run: true }))}>Send now</button>
        ) : r.state !== 'sending' && r.state !== 'running' && (
          <button type="button" className="st-btn sm" disabled={busy}
            onClick={() => void act(api.patchReminder(sessionId, r.id, { paused: !r.paused }))}>{r.paused ? 'Resume' : 'Pause'}</button>
        )}
        <button type="button" className="st-btn sm danger" disabled={busy}
          onClick={() => void act(api.deleteReminder(sessionId, r.id))}>{over ? 'Dismiss' : 'Cancel'}</button>
      </div>
    </article>
  );
}

/** A prompt, folded past a few lines. */
function PromptBlock({ text }: { text: string }) {
  const long = text.length > 320 || text.split('\n').length > 5;
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={`tm-prompt${long && !expanded ? ' folded' : ''}`}>
      <div className="tm-prompt-h">Prompt it will send</div>
      <div className="tm-prompt-text">{text}</div>
      {long && (
        <button type="button" className="st-link tm-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

const ScheduledTasksBar = memo(ScheduledTasksBarImpl);
export default ScheduledTasksBar;
