'use client';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { DAY_MS, type UsageStats } from '@/lib/usageStats';
import { IconArrowCounterclockwise, IconCalendar3 } from '../icons';
import {
  dayUse, dayYear, leastSpan, metricOf, monthYear, nowOf, resetMoments, startOf, time, weekday, type Extent, type Filters, type Metric, type ResetMoment,
} from './usageModel';
import { Icon, nameOf, RESET_TEXT } from './usageParts';
import { hideTip, showTip, TipHead, TipRow } from './UsageTip';

const WEEK = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const midnight = (t: number, days = 0) => { const c = new Date(t); return new Date(c.getFullYear(), c.getMonth(), c.getDate() + days).getTime(); };
const monthStart = (t: number, months = 0) => { const c = new Date(t); return new Date(c.getFullYear(), c.getMonth() + months, 1).getTime(); };

/** "14", "1430", "14:30", up to "24:00" → minutes of the day; null = not a time. */
export function readTime(text: string): number | null {
  const m = /^\s*(\d{1,2})\s*[:h.]?\s*(\d{2})?\s*$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2] ?? 0);
  return min < 60 && h * 60 + min <= 24 * 60 ? h * 60 + min : null;
}

/** One end of the period: its day (picked below) and its time (typed). */
function End({ label, t, last = false, open, on, reset, onFocus, onTime }: {
  label: string; t: number; /** Where the period stops: midnight is the 24:00 of the day before. */ last?: boolean; /** Runs up to now. */ open: boolean; on: boolean; reset: boolean; onFocus: () => void; onTime: (t: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const whole = last && midnight(t) === t;
  const day = whole ? t - 1 : t;
  const commit = () => {
    const at = text == null ? null : readTime(text);
    setText(null);
    if (at != null) { const c = new Date(day); onTime(new Date(c.getFullYear(), c.getMonth(), c.getDate(), Math.floor(at / 60), at % 60).getTime()); }
  };
  return (
    <div className={`us-end-f${on ? ' on' : ''}`} onClick={onFocus}>
      <small>{label}</small>
      <button type="button" aria-pressed={on} onClick={onFocus}>{open ? 'Now' : dayYear(day)}</button>
      {!open && (
        <input aria-label={`${label} time`} inputMode="numeric" value={text ?? (whole ? '24:00' : time(t))} spellCheck={false} autoComplete="off"
          onFocus={(e) => { onFocus(); e.currentTarget.select(); }} onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault(); setText(null); onTime(t + (e.key === 'ArrowUp' ? 1 : -1) * 15 * 60_000);
            }
          }} />
      )}
      {reset && <IconArrowCounterclockwise className="us-rs you" />}
    </div>
  );
}

function Month({ d, start, range, preview, use, max, resets, named, metric, onDay, onHover }: {
  d: UsageStats; start: number; range: Extent; preview: Extent | null; use: Map<number, number>; max: number;
  resets: ResetMoment[]; /** Say whose reset it is. */ named: boolean; metric: Metric; onDay: (t: number) => void; onHover: (t: number | null) => void;
}) {
  const lead = (new Date(start).getDay() + 6) % 7;
  const count = new Date(monthStart(start, 1) - DAY_MS / 2).getDate();
  const first = startOf(d); const now = nowOf(d);
  const format = metricOf(metric).format;
  return (
    <div className="us-cal-m">
      <div className="us-cal-w" aria-hidden="true">{WEEK.map((w, i) => <span key={i}>{w}</span>)}</div>
      <div className="us-cal-g">
        {Array.from({ length: count }, (_, i) => {
          const t = midnight(start, i); const end = midnight(start, i + 1);
          const inside = t < range.to && end > range.from;
          const shown = preview && t < preview.to && end > preview.from;
          const is = { from: range.from >= t && range.from < end, to: range.to > t && range.to <= end };
          const marks = resets.filter((r) => r.t >= t && r.t < end);
          const mark = marks.find((r) => r.kind === 'you') ?? marks[0];
          const value = use.get(t) ?? 0;
          return (
            <button key={t} type="button" disabled={end <= first || t >= now} aria-label={dayYear(t)} aria-pressed={inside}
              style={i === 0 ? { gridColumnStart: lead + 1 } : undefined}
              className={`us-day${inside ? ' in' : ''}${shown ? ' maybe' : ''}${is.from ? ' from' : ''}${is.to ? ' to' : ''}${now >= t && now < end ? ' today' : ''}`}
              onClick={() => { hideTip(); onDay(t); }}
              onPointerEnter={() => onHover(t)}
              onPointerMove={(e) => showTip(<>
                <TipHead label={weekday(t)} value={format(value)} />
                {marks.map((r) => <TipRow key={`${r.account}.${r.t}`} tone={r.kind} label={`${named ? `${nameOf(d, 'account', r.account)} · ` : ''}${RESET_TEXT[r.kind]}`} value={time(r.t)} />)}
              </>, e)}>
              <span>{i + 1}</span>
              <i style={value ? { width: `${Math.max(12, Math.sqrt(value / max) * 100)}%` } : undefined} />
              {mark && <b className={mark.kind} />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Picker({ d, range, filters, metric, onRange }: { d: UsageStats; range: Extent; filters: Filters; metric: Metric; onRange: (from: number, to: number) => void }) {
  const now = nowOf(d); const first = startOf(d);
  const [pick, setPick] = useState<'from' | 'to'>('from');
  const [right, setRight] = useState(() => monthStart(range.to - 1));
  const [hover, setHover] = useState<number | null>(null);
  const left = monthStart(right, -1);
  const shown = { from: left, to: monthStart(right, 1) };
  const all = resetMoments(d, filters, shown);
  const one = new Set(all.map((r) => r.account)).size === 1;
  const resets = one ? all : all.filter((r) => r.kind === 'you');
  const use = dayUse(d, filters, metric, shown);
  const max = Math.max(...use.values(), 1e-9);

  /** Keeps the period in order, inside the history, long enough to show. */
  const set = (from: number, to: number, hold: 'from' | 'to') => {
    const a = Math.max(first, Math.min(from, now - leastSpan(d, now - DAY_MS)));
    const b = Math.min(now, to);
    const least = leastSpan(d, a);
    if (b - a >= least) onRange(a, b);
    else if (hold === 'from') onRange(a, Math.min(now, a + least));
    else onRange(Math.max(first, b - least), b);
  };
  // One account in view: a day it was reset on starts, or ends, at the reset.
  const resetOn = (t: number, after = 0) => (one ? all.find((r) => r.t >= t && r.t < midnight(t, 1) && r.t > after)?.t : undefined);
  const pickDay = (t: number) => {
    const end = midnight(t, 1);
    if (pick === 'from' || end <= range.from) {
      const from = resetOn(t) ?? t;
      // The start went past the end: that day alone, until the end is picked.
      set(from, range.to > from + leastSpan(d, from) && pick === 'from' ? range.to : Math.max(end, from + leastSpan(d, from)), 'from');
      setPick('to');
    } else {
      set(range.from, resetOn(t, range.from + leastSpan(d, range.from)) ?? end, 'to');
      setPick('from');
    }
  };
  const today = midnight(now); const monday = midnight(now, -((new Date(now).getDay() + 6) % 7));
  const quick: Array<[label: string, from: number, to: number]> = [
    ['Today', today, now], ['Yesterday', midnight(now, -1), today], ['This week', monday, now], ['Last week', midnight(monday, -7), monday],
    ['This month', monthStart(now), now], ['Last month', monthStart(now, -1), monthStart(now)],
  ];
  const isReset = (t: number) => resetMoments(d, filters, { from: t - 1000, to: t + 1000 }).length > 0;
  const preview = hover == null ? null : pick === 'to' && hover >= midnight(range.from) ? { from: range.from, to: midnight(hover, 1) } : { from: hover, to: midnight(hover, 1) };
  const month = (start: number) => (
    <Month key={start} d={d} start={start} range={range} preview={preview} use={use} max={max} resets={resets} named={!one} metric={metric} onDay={pickDay} onHover={setHover} />
  );
  return (
    <div className="us-cal" role="dialog" aria-label="Period">
      <div className="us-cal-f">
        <End label="From" t={range.from} open={false} on={pick === 'from'} reset={isReset(range.from)} onFocus={() => setPick('from')} onTime={(t) => set(t, range.to, 'from')} />
        <span aria-hidden="true">→</span>
        <End label="To" t={range.to} last open={range.to >= now} on={pick === 'to'} reset={range.to < now && isReset(range.to)} onFocus={() => setPick('to')} onTime={(t) => set(range.from, t, 'to')} />
      </div>
      <div className="us-cal-n">
        <button type="button" aria-label="Previous month" disabled={right <= monthStart(first)} onClick={() => setRight(monthStart(right, -1))}>{Icon.left}</button>
        <span className="us-cal-l">{monthYear(left)}</span><span>{monthYear(right)}</span>
        <button type="button" aria-label="Next month" disabled={monthStart(right, 1) > now} onClick={() => setRight(monthStart(right, 1))}>{Icon.right}</button>
      </div>
      <div className="us-cal-2" onPointerLeave={() => { setHover(null); hideTip(); }}>{month(left)}{month(right)}</div>
      <div className="us-cal-q">
        {quick.filter(([, , to]) => to > first).map(([label, from, to]) => (
          <button key={label} type="button" onClick={() => { set(from, to, 'from'); setRight(monthStart(to - 1)); setPick('from'); }}>{label}</button>
        ))}
      </div>
    </div>
  );
}

/** The period, as a button: its two ends on a calendar, to the minute. */
export default function UsageRangePicker({ d, range, label, filters, metric, onRange }: {
  d: UsageStats; range: Extent; label: string; filters: Filters; metric: Metric; onRange: (from: number, to: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const onPress = useEffectEvent((e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); });
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    // Before the modal's own Escape, which steps back.
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideTip(); setOpen(false); }
  });
  useEffect(() => {
    if (!open) return;
    const press = (e: PointerEvent) => onPress(e);
    const key = (e: KeyboardEvent) => onKey(e);
    document.addEventListener('pointerdown', press);
    window.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', press); window.removeEventListener('keydown', key, true); };
  }, [open]);
  return (
    <div className="us-range" ref={root}>
      <button type="button" className={`us-range-b${open ? ' on' : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { hideTip(); setOpen(!open); }}>
        <IconCalendar3 />{label}
      </button>
      {open && <Picker d={d} range={range} filters={filters} metric={metric} onRange={onRange} />}
    </div>
  );
}
