'use client';
import { useEffect, useEffectEvent, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { DAY_MS, FINE_MS, HOUR_MS, type UsageStats, type UsageWindow } from '@/lib/usageStats';
import { IconArrowCounterclockwise } from '../icons';
import {
  colorize, count, day, dayYear, gaugeCurve, laneAccounts, leastSpan, level, limitView, METRICS, metricOf, month, nearestReset, nowOf, percent,
  previousTotals, resetKind, resetMoments, seriesOf, startOf, stripBars, stripExtent, stripFits, stripLabels, ticks, time, tokens, totalsOf, tzOffset, weekday, weekdayTime, windowLabel, windowsOf,
  type Dim, type Extent, type Filters, type Metric, type resolveRange, type Series,
} from './usageModel';
import { AccountMark, nameOf, RESET_TEXT, Seg, seriesColor, useBox } from './usageParts';
import { hideTip, showTip, TipHead, TipRow } from './UsageTip';
import UsageRank from './UsageRank';

type Range = ReturnType<typeof resolveRange>;
const X0 = 44; // the axis gutter every strip shares
const OTHER = ' other';
const DIMS: Array<{ id: Dim; label: string }> = [
  { id: 'account', label: 'Account' }, { id: 'project', label: 'Project' }, { id: 'model', label: 'Model' }, { id: 'session', label: 'Session' },
];
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A number that runs to its new value. */
function Figure({ value, format, prefix }: { value: number; format: (v: number) => string; prefix: string }) {
  const ref = useRef<HTMLElement>(null);
  const shown = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = shown.current;
    shown.current = value;
    if (reducedMotion() || from === value) { el.textContent = prefix + format(value); return; }
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const q = Math.min(1, Math.max(0, (t - t0) / 320));
      el.textContent = prefix + format(from + (value - from) * (1 - (1 - q) ** 3));
      if (q < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); el.textContent = prefix + format(value); };
  }, [value, format, prefix]);
  return <strong ref={ref} />;
}

function Tiles({ d, filters, range, series, metric, onMetric }: {
  d: UsageStats; filters: Filters; range: Range; series: Series; metric: Metric; onMetric: (m: Metric) => void;
}) {
  const now = totalsOf(d, filters, range.from, range.to);
  const before = previousTotals(d, filters, range);
  return (
    <div className="us-tiles">
      {METRICS.map((m) => {
        const r = before && before[m.id] > 0 ? now[m.id] / before[m.id] : null;
        const a = series.totals[m.id]; const max = Math.max(...a) || 1;
        const list = a.length > 1 ? [...a] : [a[0] ?? 0, a[0] ?? 0];
        const line = list.map((v, i) => `${((i / (list.length - 1)) * 100).toFixed(2)} ${(43 - (v / max) * 38).toFixed(1)}`).join('L');
        return (
          <button key={m.id} type="button" className={`us-tile${metric === m.id ? ' on' : ''}`} aria-pressed={metric === m.id} onClick={() => onMetric(m.id)}>
            <small>{m.label}</small>
            <span className="us-delta">{r == null ? '' : r >= 10 ? `↑ ×${Math.round(r)}` : r >= 1.005 ? `↑ ${Math.round((r - 1) * 100)}%` : r <= 0.995 ? `↓ ${Math.round((1 - r) * 100)}%` : '='}</span>
            <svg viewBox="0 0 100 44" preserveAspectRatio="none" aria-hidden="true">
              <path d={`M${line}L100 44L0 44Z`} fill="currentColor" opacity=".16" />
              <path d={`M${line}`} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            </svg>
            <Figure value={now[m.id]} format={m.format} prefix={m.id === 'cost' && now.approx && now.cost > 0 ? '≈ ' : ''} />
          </button>
        );
      })}
    </div>
  );
}

// ── Axis ─────────────────────────────────────────────────────────────────────

const HOUR_UNITS = [5, 10, 15, 30, 60, 120, 180, 360, 720].map((m) => m * 60_000);
function axisLabels(s: Series, range: Range, slot: number, width: number): Array<[x: number, text: string]> {
  const out: Array<[number, string]> = [];
  const length = range.to - range.from;
  const every = Math.max(1, Math.ceil(64 / slot));
  let last = '';
  for (let i = 0; i < s.n; i++) {
    const t = s.t0 + i * s.step;
    const local = t + tzOffset(t);
    let text: string | null = null;
    if (s.step < DAY_MS && length <= 2.5 * DAY_MS) {
      const unit = HOUR_UNITS.find((u) => u >= s.step && (u / s.step) * slot >= 56) ?? DAY_MS;
      if (local % DAY_MS === 0) text = weekday(t); else if (local % unit === 0) text = time(t);
    } else if (s.step < DAY_MS) {
      if (local % DAY_MS < s.step && (length <= 12 * DAY_MS || Math.floor(local / DAY_MS) % 2 === 0)) text = weekday(t);
    } else if (length > 120 * DAY_MS) {
      const m = month(t);
      if (m !== last) { if (last && new Date(t).getMonth() % Math.ceil(length / DAY_MS / 30 / 12) === 0) text = m; last = m; }
    } else if (i % every === 0) text = day(t);
    const x = X0 + (i + 0.5) * slot;
    if (text && x < width - 14) out.push([x, text]);
  }
  return out;
}
function bucketLabel(t: number, step: number, range: Range): string {
  if (step < DAY_MS) return `${range.to - range.from > DAY_MS ? weekdayTime(t) : time(t)} – ${time(t + step)}`;
  return step === DAY_MS ? `${weekday(t)} ${month(t)}` : `${day(t)} – ${day(t + step - 1)}`;
}

// ── The limits under the bars ────────────────────────────────────────────────

type Lane = { account: string; windows: UsageWindow[]; curves: Float64Array[]; parts: Float64Array[] | null };

/** A gauge's window as a tooth: it climbs, then falls back at the reset. */
function tooth(w: UsageWindow, curve: Float64Array, x: (t: number) => number, y: (p: number) => number, bottom: number, perHour: number): string {
  const h0 = Math.floor(w.start / 3600);
  const every = Math.max(1, Math.floor(1 / perHour));
  let p = `M${x(w.start * 1000).toFixed(1)} ${bottom}`;
  for (let j = 0; j < curve.length; j++) {
    if (j % every === every - 1 || j === curve.length - 1) p += `L${x(Math.min(w.end * 1000, (h0 + j + 1) * HOUR_MS)).toFixed(1)} ${y(curve[j]!).toFixed(1)}`;
  }
  return `${p}V${bottom}Z`;
}

function Lanes({ d, lanes, filters, range, width, x, perHour, onBand, onOpen }: {
  d: UsageStats; lanes: Lane[]; filters: Filters; range: Range; width: number; x: (t: number) => number; perHour: number;
  onBand: (b: [number, number] | null) => void; onOpen: (account: string, w: number) => void;
}) {
  const one = lanes.length === 1;
  const height = one ? 66 : lanes.length * 23 + 2;
  const marks: ReactNode[] = [];
  const teeth: ReactNode[] = [];
  const hits: ReactNode[] = [];
  const size = one ? 13 : 11;
  lanes.forEach((lane, li) => {
    const top = one ? 16 : li * 23 + 3; const bottom = one ? 64 : top + 18;
    const y = (p: number) => bottom - (Math.min(100, p) / 100) * (bottom - top);
    if (one) teeth.push(<line key={`t${li}`} className="us-grid" x1={X0} x2={width} y1={top} y2={top} />);
    teeth.push(<line key={`b${li}`} className="us-grid" x1={X0} x2={width} y1={bottom} y2={bottom} />);
    const ends: Array<[x: number, kind: 'you' | 'early' | 'weekly', i: number]> = [];
    let lastText = -99;
    lane.windows.forEach((w, i) => {
      if (w.end * 1000 <= range.from || w.start * 1000 >= range.to) return;
      const xs = Math.max(X0, x(w.start * 1000)); const xe = Math.min(width, x(w.end * 1000));
      const ended = !w.live && w.end * 1000 < range.to && xe < width - 2;
      teeth.push(<path key={`w${li}.${i}`} className="us-tooth" d={tooth(w, lane.curves[i]!, x, y, bottom, perHour)} />);
      if (lane.parts) teeth.push(<path key={`p${li}.${i}`} className="us-part" d={tooth(w, lane.parts[i]!, x, y, bottom, perHour)} />);
      if (one) {
        const at = xe - (ended ? 11 : 2);
        if (xe - xs > (ended ? 44 : 30) && at - 30 > lastText) marks.push(<text key={`l${i}`} className={w.pct >= 98 ? 'full' : ''} x={at} y="11" textAnchor="end">{Math.round(w.pct)}%</text>);
        lastText = xe + 6;
      }
      const kind = resetKind(w);
      if (ended && kind) ends.push([xe, kind, i]);
      hits.push(
        <rect key={`h${li}.${i}`} className="us-hit" x={xs} y={one ? 0 : top - 2} width={Math.max(5, xe - xs)} height={one ? 66 : 22}
          onPointerMove={(e) => {
            onBand([xs, xe]);
            const v = limitView(d, lane.account, w, 'session', filters);
            showTip(<>
              <TipHead label={`${one ? '' : `${nameOf(d, 'account', lane.account)} · `}${windowLabel(w)}`} value={level(w)} />
              {v.slices.slice(0, 3).map((s) => <TipRow key={s.key} color="var(--text-faint)" label={nameOf(d, 'session', s.key)} value={percent(s.points)} />)}
              {kind && <><hr /><TipRow tone={kind} label={RESET_TEXT[kind]} value={weekdayTime(w.end * 1000)} /></>}
            </>, e, e.currentTarget.ownerSVGElement!.getBoundingClientRect().top);
          }}
          onClick={() => { hideTip(); onOpen(lane.account, i); }} />,
      );
    });
    // Yours first, then the early ones, then the weekly ones: what does not fit
    // shrinks to a dot (a weekly one is left to the tooth's fall).
    const cy = one ? 7 : top + 5.5;
    const placed: number[] = [];
    const free = (at: number, gap: number) => placed.every((p) => Math.abs(p - at) >= gap);
    const order = { you: 0, early: 1, weekly: 2 };
    for (const [at, kind, i] of ends.sort((a, b) => order[a[1]] - order[b[1]])) {
      const key = `m${li}.${i}`;
      if (kind === 'weekly') { if (one && free(at, size)) { placed.push(at); marks.push(<circle key={key} className="us-weekly" cx={at} cy="7" r="3" />); } continue; }
      if (free(at, size)) { placed.push(at); marks.push(<IconArrowCounterclockwise key={key} className={`us-rs ${kind}`} x={at - size / 2} y={cy - size / 2} width={size} height={size} />); }
      else if (free(at, 8)) { placed.push(at); marks.push(<circle key={key} className={`us-rs ${kind}`} cx={at} cy={cy} r="1.8" fill="currentColor" />); }
    }
  });
  return (
    <div className="us-lanes" style={{ height }} onPointerLeave={() => { hideTip(); onBand(null); }}>
      <svg role="img" aria-label="Weekly limits and their resets" width={width} height={height}>
        <defs><clipPath id="us-lane-clip"><rect x={X0} y="0" width={Math.max(0, width - X0)} height={height} /></clipPath></defs>
        <g clipPath="url(#us-lane-clip)">{teeth}</g>{marks}{hits}
      </svg>
      {lanes.map((l, i) => (
        <span key={l.account} className="us-lane-mark" style={{ top: one ? 40 : i * 23 + 12 }}><AccountMark d={d} id={l.account} size={one ? 15 : 12} /></span>
      ))}
    </div>
  );
}

/** One account in view: how its windows ended over the period. */
function ResetSummary({ windows, range }: { windows: UsageWindow[]; range: Range }) {
  const ended = windows.filter((w) => !w.live && w.end * 1000 > range.from && w.end * 1000 <= range.to);
  if (!ended.length) return null;
  const n = (k: string) => ended.filter((w) => resetKind(w) === k).length;
  return (
    <span className="us-sum">
      {n('you') > 0 && <span className="us-rs you"><IconArrowCounterclockwise /><b>{n('you')}</b> by you</span>}
      {n('early') > 0 && <span className="us-rs early"><IconArrowCounterclockwise /><b>{n('early')}</b> early</span>}
      {n('weekly') > 0 && <span><i /><b>{n('weekly')}</b> weekly</span>}
      <span>⌀ <b>{Math.round(ended.reduce((s, w) => s + Math.min(100, w.pct), 0) / ended.length)}%</b> used</span>
    </span>
  );
}

// ── The bars ─────────────────────────────────────────────────────────────────

function Bars({ d, series, by, metric, range, colors, lanes, lit, band, width, height, onZoom }: {
  d: UsageStats; series: Series; by: Dim; metric: Metric; range: Range; colors: Map<string, number>; lanes: Lane[];
  lit: string | null; band: [number, number] | null; width: number; height: number; onZoom: (from: number, to: number) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ a: number; b: number; moved: boolean } | null>(null);
  const bars = useRef<SVGGElement>(null);
  const animateKey = `${by}|${metric}|${range.period}|${range.from}`;
  const seen = useRef('');
  useEffect(() => {
    const el = bars.current;
    const first = seen.current !== animateKey;
    seen.current = animateKey;
    if (!el || !first || reducedMotion()) return;
    el.animate([{ transform: 'scaleY(.82)', opacity: 0.35 }, { transform: 'none', opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }, [animateKey]);

  const T = 6; const B = 20;
  const pw = Math.max(1, width - X0); const ph = Math.max(1, height - B - T);
  const slot = pw / series.n;
  const format = metricOf(metric).format;
  const stack = series.slices.filter((s) => colors.has(s.key)).map((s) => ({ key: s.key, buckets: s.buckets, rest: 0 }));
  const others = series.slices.filter((s) => !colors.has(s.key));
  if (others.length) {
    const b = new Float64Array(series.n);
    for (const o of others) for (let i = 0; i < series.n; i++) b[i] = b[i]! + o.buckets[i]!;
    stack.push({ key: OTHER, buckets: b, rest: others.length });
  }
  const sum = Float64Array.from({ length: series.n }, (_, i) => stack.reduce((s, x) => s + x.buckets[i]!, 0));
  const max = Math.max(...sum);
  const scale = metric === 'time' ? ticks(max / 60).map((v) => v * 60) : ticks(max);
  const top = Math.max(scale[scale.length - 1]!, max) || 1;
  const y = (v: number) => T + ph - (v / top) * ph;
  const tickText = (v: number) => (metric === 'time' ? `${v / 60}${v ? ' h' : ''}` : metric === 'cost' ? (v >= 1000 ? `$${v / 1000}k` : `$${Math.round(v * 100) / 100}`) : metric === 'sessions' ? count(v) : tokens(v));
  const bw = Math.min(24, Math.max(2, slot > 7 ? slot - 3 : slot - 1));
  const color = (key: string) => (key === OTHER ? 'var(--us-other)' : seriesColor(colors, key));
  const at = (e: RPointerEvent) => Math.max(0, Math.min(series.n - 1, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - X0) / slot)));
  const x = (t: number) => X0 + ((t - series.t0) / series.step) * slot;

  // Resets, dotted: every one for a single account, else only the user's own.
  const lines: ReactNode[] = [];
  const drawn: number[] = [];
  for (const lane of lanes) {
    const ended = lane.windows.filter((w) => !w.live && w.end * 1000 > range.from && w.end * 1000 < range.to);
    for (const w of ended) {
      const kind = resetKind(w)!;
      if (lanes.length === 1 ? ended.length > 14 && kind !== 'you' : kind !== 'you') continue;
      const px = x(w.end * 1000);
      if (drawn.some((q) => Math.abs(q - px) < 3)) continue;
      drawn.push(px);
      lines.push(<line key={`${lane.account}.${w.end}`} className={`us-rl ${kind}${lanes.length > 1 ? ' soft' : ''}`} x1={px} x2={px} y1={T} y2={T + ph} />);
    }
  }

  function tip(e: RPointerEvent, i: number) {
    const t = series.t0 + i * series.step; const end = t + series.step;
    const rows = stack.filter((s) => s.buckets[i]! > 0).sort((a, b) => b.buckets[i]! - a.buckets[i]!);
    const limits: ReactNode[] = [];
    for (const lane of lanes) {
      const only = lanes.length === 1;
      const upTo = Math.min(end, d.now);
      const wi = lane.windows.findIndex((w) => w.start * 1000 < upTo && w.end * 1000 >= upTo - 1);
      if (only && wi >= 0) {
        const c = lane.curves[wi]!;
        limits.push(<TipRow key="used" label="Limit used" value={percent(c[Math.min(c.length - 1, Math.max(0, Math.ceil(upTo / HOUR_MS) - Math.floor(lane.windows[wi]!.start / 3600) - 1))]!)} />);
      }
      for (const w of lane.windows) {
        const kind = resetKind(w);
        if (!kind || w.end * 1000 <= t || w.end * 1000 > end || !(only || w.early)) continue;
        limits.push(<TipRow key={`${lane.account}.${w.end}`} tone={kind} label={`${only ? '' : `${nameOf(d, 'account', lane.account)} · `}${RESET_TEXT[kind]} at ${Math.round(w.pct)}%`} value={time(w.end * 1000)} />);
      }
    }
    showTip(<>
      <TipHead label={bucketLabel(t, series.step, range)} value={format(sum[i]!)} />
      {rows.map((s) => <TipRow key={s.key} color={color(s.key)} label={s.rest ? `${s.rest} others` : nameOf(d, by, s.key)} value={format(s.buckets[i]!)} />)}
      {limits.length > 0 && <><hr />{limits}</>}
    </>, e);
  }
  const marked = (from: number, to: number) => `${day(from)}${series.step < DAY_MS ? ` ${time(from)}` : ''} – ${day(to - 1)}${series.step < DAY_MS ? ` ${time(to)}` : ''}`;

  return (
    <svg role="img" aria-label={`${metricOf(metric).label} over time`} width={width} height={height} className={lit != null ? 'hl' : undefined}
      onPointerMove={(e) => {
        const i = at(e);
        if (!drag) { setHover(i); tip(e, i); return; }
        const next = { a: drag.a, b: i, moved: drag.moved || i !== drag.a };
        setDrag(next);
        if (!next.moved) return;
        const lo = Math.min(next.a, i); const hi = Math.max(next.a, i);
        let v = 0;
        for (let k = lo; k <= hi; k++) v += sum[k]!;
        showTip(<TipHead label={marked(series.t0 + lo * series.step, series.t0 + (hi + 1) * series.step)} value={format(v)} />, e);
      }}
      onPointerLeave={() => { if (!drag) { setHover(null); hideTip(); } }}
      onPointerDown={(e) => { if (e.button) return; const i = at(e); setDrag({ a: i, b: i, moved: false }); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerCancel={() => { setDrag(null); hideTip(); }}
      onPointerUp={() => {
        if (!drag) return;
        const lo = Math.min(drag.a, drag.b); const hi = Math.max(drag.a, drag.b);
        setDrag(null); setHover(null); hideTip();
        let from = series.t0 + lo * series.step; let to = Math.min(nowOf(d), series.t0 + (hi + 1) * series.step);
        const least = leastSpan(d, from);
        if (to - from < least) { const mid = (from + to) / 2; from = mid - least / 2; to = Math.min(nowOf(d), mid + least / 2); }
        if (to - from < range.to - range.from) onZoom(from, to);
      }}>
      {scale.map((v) => <g key={v}><line className="us-grid" x1={X0} x2={width} y1={y(v)} y2={y(v)} /><text x={X0 - 8} y={y(v) + 4} textAnchor="end">{tickText(v)}</text></g>)}
      {lines}
      {axisLabels(series, range, slot, width).map(([px, text]) => <text key={px} x={px} y={height - 4} textAnchor="middle">{text}</text>)}
      {hover != null && !drag && <rect className="us-hov" x={X0 + hover * slot} y={T} width={slot} height={ph} />}
      {band && <rect className="us-band" x={band[0]} y={T} width={Math.max(1, band[1] - band[0])} height={ph} />}
      <g ref={bars} style={{ transformOrigin: `0 ${T + ph}px` }}>
        {Array.from(sum, (total, i) => {
          if (!total) return null;
          const bx = X0 + i * slot + (slot - bw) / 2;
          const parts = stack.filter((s) => (s.buckets[i]! / top) * ph >= 0.7);
          let acc = 0;
          return <g key={i}>{parts.map((s, j) => {
            const v = s.buckets[i]!; const tall = (v / top) * ph;
            const y0 = y(acc); const h = Math.max(1, tall - (j < parts.length - 1 && tall > 3 ? 2 : 0)); const yy = y0 - h;
            const r = j === parts.length - 1 ? Math.min(4, bw / 2, h) : 0;
            acc += v;
            return <path key={s.key} className={`us-s${s.key === lit || (lit != null && s.key === OTHER && !colors.has(lit)) ? ' hi' : ''}`} fill={color(s.key)}
              d={`M${bx} ${y0}V${yy + r}${r ? `Q${bx} ${yy} ${bx + r} ${yy}H${bx + bw - r}Q${bx + bw} ${yy} ${bx + bw} ${yy + r}` : `H${bx + bw}`}V${y0}Z`} />;
          })}</g>;
        })}
      </g>
      {drag?.moved && <rect className="us-sel" x={X0 + Math.min(drag.a, drag.b) * slot} y={T} width={(Math.abs(drag.a - drag.b) + 1) * slot} height={ph} />}
    </svg>
  );
}

// ── The strip: the history around the period, its zone to drag ───────────────

/** How close an edge comes to a reset before it holds on to it. */
const MAGNET_PX = 10;
/** This near the strip's end, a drag goes on through the history. */
const PAN_PX = 18;

type Drag = {
  part: 'from' | 'to' | 'zone'; x: number;
  /** Pointer time minus the time of what it holds. */
  grip: number; from: number; to: number;
  /** Where the zone is now; `to` = Infinity: up to now. */
  zone: Extent | null;
};

/** The zone moves here alone: the period follows once it is let go, so nothing
 *  above changes under the pointer. */
function HistoryStrip({ d, filters, metric, range, width, onRange }: {
  d: UsageStats; filters: Filters; metric: Metric; range: Range; width: number; onRange: (from: number, to: number) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const art = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);
  const [moved, setMoved] = useState<Extent | null>(null);
  /** The stretch a drag started on: it stays put under the pointer, and after
   *  it as long as it still frames the zone. */
  const [held, setHeld] = useState<Extent | null>(null);
  const [pan, setPan] = useState<-1 | 0 | 1>(0);
  const first = startOf(d); const now = nowOf(d);
  const zone = moved ? { from: moved.from, to: Math.min(now, moved.to) } : range;
  const view = held && (dragging || (range.period === null && stripFits(d, held, range))) ? held : stripExtent(d, range);
  const length = view.to - view.from;
  const { t0, step, bars } = stripBars(d, filters, metric, view);
  const max = Math.sqrt(Math.max(...bars)) || 1;
  const resets = resetMoments(d, filters, view);
  const one = new Set(resets.map((r) => r.account)).size === 1;
  const at = (t: number) => `${((t - view.from) / length) * 100}%`;
  const unit = length <= 2.1 * DAY_MS ? FINE_MS : HOUR_MS;

  // A new scale: the bars come in, so the change reads as a zoom.
  const scale = dragging ? '' : `${Math.round(length / HOUR_MS)}`;
  const scaled = useRef(scale);
  useEffect(() => {
    if (!scale || scaled.current === scale) return;
    scaled.current = scale;
    if (!reducedMotion()) art.current?.animate([{ opacity: 0.15 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
  }, [scale]);

  /** Follows the pointer at `x` over the stretch `v`. */
  function follow(q: Drag, x: number, v: Extent, e: { clientX: number; clientY: number }) {
    const box = strip.current!.getBoundingClientRect();
    const per = (v.to - v.from) / box.width;
    const t = v.from + (x - box.left) * per - q.grip;
    const reach = MAGNET_PX * per;
    const marks = v === view ? resets : resetMoments(d, filters, v);
    const round = (n: number) => (n >= now - unit ? now : Math.round(n / unit) * unit);
    const hold = (n: number) => nearestReset(marks, n, reach);
    let { from, to } = q;
    let on: ReturnType<typeof hold> = null;
    if (q.part === 'from') {
      const last = to - leastSpan(d, to - DAY_MS);
      on = hold(t);
      if (on && on.t > last) on = null;
      from = Math.max(first, v.from, Math.min(last, on ? on.t : round(t)));
    } else if (q.part === 'to') {
      const least = from + leastSpan(d, from);
      on = hold(t);
      if (on && on.t < least) on = null;
      to = Math.min(now, v.to, Math.max(least, on ? on.t : round(t)));
    } else {
      const span = to - from;
      const a = hold(t); const b = hold(t + span);
      on = a && (!b || Math.abs(a.t - t) <= Math.abs(b.t - t - span)) ? a : b;
      from = on ? (on === a ? on.t : on.t - span) : round(t + span) === now ? now - span : round(t);
      // Never past the strip's ends: there, the history slides instead.
      from = Math.max(first, v.from, Math.min(now - span, v.to - span, from));
      to = from + span;
    }
    q.zone = { from, to: to >= now ? Infinity : to };
    setMoved(q.zone);
    const moment = q.part === 'to' ? to : from;
    showTip(<TipHead label={q.part === 'zone' ? `${weekdayTime(from)} – ${to >= now ? 'now' : weekdayTime(to)}` : moment >= now ? 'now' : `${day(moment)} ${time(moment)}`}
      value={on ? `${one ? '' : `${nameOf(d, 'account', on.account)} · `}${RESET_TEXT[on.kind]}` : undefined} />, e, box.top);
  }

  // At the strip's end, the drag goes on: the history slides under the zone.
  const slide = useEffectEvent(() => {
    const q = drag.current;
    if (!q || !pan) return;
    const by = pan * length * 0.02;
    const from = Math.max(first, Math.min(now - length, view.from + by));
    if (from === view.from) return;
    const next = { from, to: from + length };
    setHeld(next);
    follow(q, q.x, next, { clientX: q.x, clientY: 0 });
  });
  useEffect(() => {
    if (!pan) return;
    const timer = setInterval(() => slide(), 50);
    return () => clearInterval(timer);
  }, [pan]);

  const drop = (keep: boolean) => {
    const end = drag.current?.zone;
    drag.current = null;
    setDragging(false); setMoved(null); setPan(0); hideTip();
    if (keep && end && (end.from !== range.from || Math.min(now, end.to) !== range.to)) onRange(end.from, end.to);
  };
  // Escape lets go without moving anything, before the modal steps back.
  const onEscape = useEffectEvent((e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); drop(false); } });
  useEffect(() => {
    if (!dragging) return;
    const h = (e: KeyboardEvent) => onEscape(e);
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, [dragging]);
  return <>
    <div className={`us-strip${dragging ? ' dragging' : ''}`} ref={strip}
      onPointerDown={(e) => {
        if (e.button) return;
        const box = strip.current!.getBoundingClientRect();
        const edge = (e.target as HTMLElement).dataset.edge as Drag['part'] | undefined;
        const onZone = (e.target as HTMLElement).dataset.window != null;
        const t = view.from + ((e.clientX - box.left) / box.width) * length;
        let { from, to } = range;
        if (!edge && !onZone) { const span = to - from; from = Math.max(first, Math.min(now - span, t - span / 2)); to = from + span; }
        const q: Drag = { part: edge ?? 'zone', x: e.clientX, grip: t - (edge === 'to' ? to : from), from, to, zone: null };
        drag.current = q;
        setHeld(view);
        setDragging(true);
        if (!edge && !onZone) follow(q, e.clientX, view, e);
        strip.current!.setPointerCapture(e.pointerId);
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        const q = drag.current;
        if (!q) return;
        q.x = e.clientX;
        const box = strip.current!.getBoundingClientRect();
        setPan(e.clientX < box.left + PAN_PX ? -1 : e.clientX > box.right - PAN_PX ? 1 : 0);
        follow(q, e.clientX, view, e);
      }}
      onPointerUp={() => drop(true)} onPointerCancel={() => drop(false)}>
      <svg ref={art} viewBox={`0 0 ${length / step} 100`} preserveAspectRatio="none" aria-hidden="true">
        <path fill="currentColor" d={Array.from(bars, (v, i) => (v ? `M${((t0 - view.from) / step + i).toFixed(2)} 100V${(100 - Math.max(5, (Math.sqrt(v) / max) * 88)).toFixed(1)}h.8V100Z` : '')).join('')} />
      </svg>
      {/* Every reset while dragging: what the edges hold on to. At rest, as the chart. */}
      {resets.filter((r) => dragging || one || r.kind === 'you').map((r) => <b key={`${r.account}.${r.t}`} className={`us-tick ${r.kind}`} style={{ left: at(r.t) }} />)}
      <div className="us-window" data-window="" style={{ left: at(zone.from), width: `${((zone.to - zone.from) / length) * 100}%` }}>
        <i data-edge="from" /><i data-edge="to" />
      </div>
    </div>
    <div className="us-strip-x">{stripLabels(view, (72 / Math.max(1, width)) * length)
      .map(([t, text]) => [(t - view.from) / length, text] as const).filter(([p]) => p > 0.02 && p < 0.98)
      .map(([p, text]) => <span key={p} style={{ left: `${p * 100}%` }}>{text}</span>)}</div>
  </>;
}

// ── The view ─────────────────────────────────────────────────────────────────

export default function UsageOverview({ d, range, filters, metric, by, chips, showLimits, onLimits, onMetric, onBy, onPick, onZoom, onRange, onWindow, onOpenSession }: {
  d: UsageStats; range: Range; filters: Filters; metric: Metric; by: Dim; chips: ReactNode;
  showLimits: boolean; onLimits: (on: boolean) => void;
  onMetric: (m: Metric) => void; onBy: (d: Dim) => void; onPick: (key: string) => void;
  onZoom: (from: number, to: number) => void; onRange: (from: number, to: number) => void;
  onWindow: (account: string, w: number) => void; onOpenSession: (id: string) => void;
}) {
  const [plotRef, box] = useBox<HTMLDivElement>();
  const [lit, setLit] = useState<string | null>(null);
  const [band, setBand] = useState<[number, number] | null>(null);
  const series = seriesOf(d, filters, range.from, range.to, by, metric);
  const colors = colorize(by, series.slices.map((s) => s.key));
  const sliced = Object.keys(filters).some((k) => k !== 'account');
  const lanes: Lane[] = showLimits ? laneAccounts(d, filters, range.from, range.to).map((account) => {
    const windows = windowsOf(d, account)!;
    return { account, windows, curves: windows.map((w) => gaugeCurve(d, account, w, null)), parts: sliced ? windows.map((w) => gaugeCurve(d, account, w, filters)) : null };
  }) : [];
  const format = metricOf(metric).format;
  const total = series.slices.reduce((s, x) => s + x.value, 0) || 1;
  const slot = Math.max(1, box.w - X0) / series.n;
  return <>
    <Tiles d={d} filters={filters} range={range} series={series} metric={metric} onMetric={onMetric} />
    <section className="us-duo">
      <div className="us-pic">
        <div className="us-pic-h">
          <Seg label="Split by" value={by} options={DIMS} onPick={onBy} />
          {chips}
          {lanes.length === 1 && <ResetSummary windows={lanes[0]!.windows} range={range} />}
          <button type="button" className={`us-lt${showLimits ? ' on' : ''}`} aria-pressed={showLimits} aria-label="Limits under the chart" title="Limits" onClick={() => onLimits(!showLimits)}>
            <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 12.5L5 6v6.5L9 4v8.5L13 7.5v5" /></svg>
          </button>
        </div>
        <div className="us-plot" ref={plotRef}>
          {box.w > 0 && (series.slices.length ? (
            <Bars d={d} series={series} by={by} metric={metric} range={range} colors={colors} lanes={lanes} lit={lit} band={band} width={box.w} height={box.h} onZoom={onZoom} />
          ) : <div className="us-none">No usage</div>)}
        </div>
        {box.w > 0 && lanes.length > 0 && (
          <Lanes d={d} lanes={lanes} filters={filters} range={range} width={box.w} perHour={slot / (series.step / HOUR_MS)}
            x={(t) => X0 + ((t - series.t0) / series.step) * slot} onBand={setBand} onOpen={onWindow} />
        )}
        <HistoryStrip d={d} filters={filters} metric={metric} range={range} width={box.w - X0} onRange={onRange} />
      </div>
      <UsageRank key={`${by}|${metric}`} d={d} dim={by} colors={colors} format={format} childrenOf={series.children} onOpenSession={onOpenSession}
        rows={series.slices.map((s) => ({
          key: s.key, value: s.value, text: `${s.approx && metric === 'cost' ? '≈ ' : ''}${format(s.value)}`,
          note: s.value / total < 0.005 ? '<1%' : `${Math.round((s.value / total) * 100)}%`,
        }))}
        onPick={(key) => { setLit(null); hideTip(); onPick(key); }}
        onHover={(key, e) => {
          setLit(key);
          const s = key == null ? undefined : series.slices.find((x) => x.key === key);
          if (!s) { hideTip(); return; }
          showTip(<>
            <TipHead label={nameOf(d, by, s.key)} />
            <TipRow label="Output" value={tokens(s.tokens[1])} /><TipRow label="Cache read" value={tokens(s.tokens[2])} />
            <TipRow label="Cache write" value={tokens(s.tokens[3])} /><TipRow label="Input" value={tokens(s.tokens[0])} />
            <TipRow label="Requests" value={count(s.requests)} />{by !== 'session' && <TipRow label="Sessions" value={count(s.sessions)} />}
          </>, e);
        }} />
    </section>
  </>;
}

export const rangeLabel = (d: UsageStats, r: Range): string => {
  const atMidnight = (t: number) => { const c = new Date(t); return !c.getHours() && !c.getMinutes(); };
  const open = r.to >= nowOf(d);
  // Midnight ends the day before: the 3rd to the 9th, not to the 10th.
  const last = !open && atMidnight(r.to) ? r.to - 1 : r.to;
  const length = r.to - r.from;
  const f = length > 300 * DAY_MS ? dayYear : day;
  if (length > 2 * DAY_MS || (atMidnight(r.from) && last < r.to)) {
    return open || f(r.from) !== f(last) ? `${f(r.from)} – ${open ? 'now' : f(last)}` : f(r.from);
  }
  return `${day(r.from)} ${time(r.from)} – ${open ? 'now' : `${day(last)} ${last < r.to ? '24:00' : time(r.to)}`}`;
};
