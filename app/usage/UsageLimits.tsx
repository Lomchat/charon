'use client';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { DAY_MS, HOUR_MS, type UsageStats, type UsageWindow } from '@/lib/usageStats';
import { IconArrowCounterclockwise } from '../icons';
import {
  colorize, currentWindow, day, dayNumber, level, limitedAccounts, limitView, month, OUTSIDE, percent, resetKind, span, ticks, time, tzOffset, usd, weekday, weekdayTime,
  windowLabel, windowsOf, type Filters, type LimitView, type UsageViewState,
} from './usageModel';
import { AccountMark, darkInk, Icon, nameOf, RESET_TEXT, ResetMark, Seg, seriesColor, useBox } from './usageParts';
import { hideTip, showTip, TipHead, TipRow } from './UsageTip';
import UsageRank from './UsageRank';

type By = UsageViewState['limitBy'];
const X0 = 44;
const OTHER = ' other';

/** What this window comes to: full when, or how far at its refill. */
function Fate({ v }: { v: LimitView }) {
  const w = v.window;
  if (w.live) {
    if (v.full) return <b className="hot">{Icon.warn}Full {weekdayTime(v.full)}</b>;
    if (w.pct >= 99.5) return <b className="hot">{Icon.warn}Full</b>;
    return v.projected == null ? null : <b>{Math.round(v.projected)}% at reset</b>;
  }
  return w.early ? <b><IconArrowCounterclockwise />{w.you ? RESET_TEXT.you : RESET_TEXT.early} · {span((w.due - w.end) * 1000)} before the end</b> : null;
}

/** The limit as a tank, 0 to 100 %: who filled it, and where it is heading. */
function Tank({ d, v, by, colors, lit }: { d: UsageStats; v: LimitView; by: By; colors: Map<string, number>; lit: string | null }) {
  const top = v.slices.filter((s) => colors.has(s.key));
  const outside = v.slices.find((s) => s.key === OUTSIDE);
  const others = v.slices.reduce((n, s) => (colors.has(s.key) || s.key === OUTSIDE ? n : n + s.points), 0);
  const part = (key: string, points: number, color: string, label: string, dark = false) => points >= 0.15 && (
    <span key={key} className={`us-g${dark ? ' dk' : ''}${lit === key || (key === OTHER && lit != null && !colors.has(lit) && lit !== OUTSIDE) ? ' hi' : ''}`} style={{ '--k': color, width: `calc(${points}% - 2px)` } as CSSProperties}
      onPointerMove={(e) => showTip(<TipHead label={label} value={percent(points)} />, e)}>{points >= 4.5 ? percent(points) : ''}</span>
  );
  const ahead = v.projected == null ? 0 : v.projected - v.window.pct;
  return (
    <div className={`us-tank${lit != null ? ' hl' : ''}`} onPointerLeave={hideTip}>
      {top.map((s) => part(s.key, s.points, seriesColor(colors, s.key), nameOf(d, by, s.key), darkInk(colors, s.key)))}
      {part(OTHER, others, 'var(--us-other)', 'Others')}
      {outside && part(OUTSIDE, outside.points, 'var(--us-outside)', 'Outside Charon')}
      {part(' rest', v.rest, 'var(--us-outside)', 'Everything else')}
      {ahead > 0.5 && <span className={`us-ahead${v.full ? ' hot' : ''}`} style={{ width: `calc(${ahead}% - 2px)` }} />}
    </div>
  );
}

/** The window filling up, one layer per entity. */
function Area({ d, v, by, colors, lit, width, height }: {
  d: UsageStats; v: LimitView; by: By; colors: Map<string, number>; lit: string | null; width: number; height: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const T = 8; const B = 20;
  const pw = Math.max(1, width - X0); const ph = Math.max(1, height - B - T);
  const layers: Array<{ key: string; sum: Float64Array; rest: number }> = [];
  const others = new Float64Array(v.n); let rest = 0;
  for (const s of v.slices) {
    if (colors.has(s.key)) layers.push({ key: s.key, sum: s.buckets, rest: 0 });
    else if (s.key !== OUTSIDE) { rest++; s.buckets.forEach((p, i) => { others[i] = others[i]! + p; }); }
  }
  if (rest) layers.push({ key: OTHER, sum: others, rest });
  const outside = v.slices.find((s) => s.key === OUTSIDE);
  if (outside) layers.push({ key: OUTSIDE, sum: outside.buckets, rest: 0 });
  const stacked = layers.map((l) => { let n = 0; return { ...l, sum: l.sum.map((p) => (n += p)) }; });
  const total = stacked.reduce((n, l) => n + l.sum[v.n - 1]!, 0);
  const scale = total > 60 ? [0, 25, 50, 75, 100] : ticks(Math.max(total, 1));
  const top = Math.max(scale[scale.length - 1]!, total);
  const x = (t: number) => X0 + Math.max(0, Math.min(1, (t - v.start) / (v.end - v.start))) * pw;
  const y = (p: number) => T + ph - (p / top) * ph;
  const at = (i: number) => (v.h0 + i + 1) * HOUR_MS;
  const color = (key: string) => (key === OTHER ? 'var(--us-other)' : seriesColor(colors, key));

  const labels: Array<[number, string]> = [];
  const length = v.end - v.start;
  const unit = length > 2.2 * DAY_MS ? DAY_MS : [1, 2, 3, 6].map((h) => h * HOUR_MS).find((u) => length / u <= 9) ?? 12 * HOUR_MS;
  const z = tzOffset(v.start);
  for (let t = Math.ceil((v.start + z) / unit) * unit - z; t < v.end; t += unit) if (x(t) < width - 24) labels.push([x(t), unit === DAY_MS ? weekday(t) : time(t)]);

  let base = new Float64Array(v.n);
  const paths = stacked.map((l) => {
    const up: string[] = []; const down: string[] = [];
    const next = base.map((b, i) => b + l.sum[i]!);
    for (let i = 0; i < v.n; i++) { const px = x(at(i)).toFixed(1); up.push(`${px} ${y(next[i]!).toFixed(1)}`); down.unshift(`${px} ${y(base[i]!).toFixed(1)}`); }
    base = next;
    const on = l.key === lit || (lit != null && l.key === OTHER && !colors.has(lit) && lit !== OUTSIDE);
    return <path key={l.key} className={`us-s${on ? ' hi' : ''}`} fill={color(l.key)} stroke="var(--bg-raised)" strokeWidth="1.5" strokeLinejoin="round" d={`M${X0} ${y(0)}L${up.join('L')}L${down.join('L')}Z`} />;
  });
  return (
    <svg role="img" aria-label="Limit used over the window" width={width} height={height} className={lit != null ? 'hl area' : 'area'}
      onPointerMove={(e) => {
        const t = v.start + ((e.clientX - e.currentTarget.getBoundingClientRect().left - X0) / pw) * (v.end - v.start);
        const i = Math.max(0, Math.min(v.n - 1, Math.round(t / HOUR_MS) - v.h0 - 1));
        setHover(i);
        const rows = stacked.filter((l) => l.sum[i]! >= 0.05).reverse();
        showTip(<>
          <TipHead label={weekdayTime(Math.min(v.end, at(i)))} value={percent(rows.reduce((n, l) => n + l.sum[i]!, 0))} />
          {rows.map((l) => <TipRow key={l.key} color={color(l.key)} label={l.rest ? `${l.rest} others` : nameOf(d, by, l.key)} value={percent(l.sum[i]!)} />)}
        </>, e);
      }}
      onPointerLeave={() => { setHover(null); hideTip(); }}>
      {scale.map((p) => <g key={p}>
        <line className={p === 100 ? 'us-full' : 'us-grid'} x1={X0} x2={width} y1={y(p)} y2={y(p)} />
        <text x={X0 - 8} y={y(p) + 4} textAnchor="end">{Number(p.toFixed(1))}%</text>
      </g>)}
      {labels.map(([px, text]) => <text key={px} x={px} y={height - 4} textAnchor="middle">{text}</text>)}
      {paths}
      {hover != null && <line className="us-cross" x1={x(at(hover))} x2={x(at(hover))} y1={T} y2={T + ph} />}
    </svg>
  );
}

/** Every window of the account, oldest first: how full each one ended. */
function Windows({ list, index, onPick }: { list: UsageWindow[]; index: number; onPick: (i: number) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  // The chosen one in view; the newest are at the right end.
  useEffect(() => {
    const el = strip.current?.children[index] as HTMLElement | undefined;
    strip.current?.scrollTo({ left: (el?.offsetLeft ?? 0) - strip.current.clientWidth + (el?.offsetWidth ?? 0) + 60 });
  }, [index, list.length]);
  return (
    <div className="us-wins" ref={strip} onPointerLeave={hideTip}>
      {list.map((w, i) => {
        const m = month(w.start * 1000);
        const first = i === 0 || month(list[i - 1]!.start * 1000) !== m;
        const alone = list[i + 1] && month(list[i + 1]!.start * 1000) !== m;
        const kind = resetKind(w);
        return (
          <button key={w.start} type="button" className={`us-w${i === index ? ' on' : ''}`} aria-pressed={i === index} aria-label={`${windowLabel(w)}, ${level(w)}`}
            onClick={() => { hideTip(); onPick(i); }}
            onPointerMove={(e) => showTip(<>
              <TipHead label={windowLabel(w)} value={level(w)} />
              <TipRow label="API value" value={usd(w.cost)} />
              {(kind === 'you' || kind === 'early') && <TipRow tone={kind} label={RESET_TEXT[kind]} value={weekdayTime(w.end * 1000)} />}
            </>, e)}>
            <span className="us-wb"><i style={{ height: `${Math.min(100, w.pct)}%` }} /></span>
            <span className="us-wd">{dayNumber(w.start * 1000)}</span>
            {first && !alone && <em>{m}</em>}
            <ResetMark w={w} />
          </button>
        );
      })}
    </div>
  );
}

/** One account: its window, who filled it, and the windows before. */
export function LimitDetail({ d, account, index, by, filters, chips, onBy, onPick, onWindow, onOpenSession }: {
  d: UsageStats; account: string; index: number; by: By; filters: Filters; chips: ReactNode;
  onBy: (by: By) => void; onPick: (key: string) => void; onWindow: (i: number) => void; onOpenSession: (id: string) => void;
}) {
  const [plotRef, box] = useBox<HTMLDivElement>();
  const [lit, setLit] = useState<string | null>(null);
  const list = windowsOf(d, account)!;
  const w = list[index]!;
  const v = limitView(d, account, w, by, filters);
  const colors = colorize(by, v.slices.map((s) => s.key));
  return <>
    <div className="us-lim">
      <strong>{level(w)}</strong>
      <div>
        <Tank d={d} v={v} by={by} colors={colors} lit={lit} />
        <small>
          <Fate v={v} />
          <span className="us-end">{usd(w.cost)} API value</span>
          {w.pct > 2 && <span>full week ≈ {usd(Math.round(w.cost / w.pct) * 100)}</span>}
          {w.live && <b><IconArrowCounterclockwise />{weekdayTime(w.due * 1000)}</b>}
        </small>
      </div>
    </div>
    <section className="us-duo">
      <div className="us-pic">
        <div className="us-pic-h">
          <Seg label="Split by" value={by} options={[{ id: 'session', label: 'Session' }, { id: 'project', label: 'Project' }, { id: 'model', label: 'Model' }]} onPick={onBy} />
          {chips}
        </div>
        <div className="us-plot" ref={plotRef}>
          {box.w > 0 && (v.slices.length ? <Area d={d} v={v} by={by} colors={colors} lit={lit} width={box.w} height={box.h} /> : <div className="us-none">No usage</div>)}
        </div>
        <Windows list={list} index={index} onPick={onWindow} />
      </div>
      <UsageRank key={by} d={d} dim={by} colors={colors} format={percent} childrenOf={v.children} onOpenSession={onOpenSession}
        rows={v.slices.map((s) => ({ key: s.key, value: s.points, text: percent(s.points), note: s.key === OUTSIDE ? '' : usd(s.cost) }))}
        onPick={(key) => { setLit(null); onPick(key); }} onHover={(key) => setLit(key)} />
    </section>
  </>;
}

/** Every limited account's running window at once. */
export function LimitsAll({ d, onPick }: { d: UsageStats; onPick: (account: string) => void }) {
  const ids = limitedAccounts(d);
  if (!ids.length) return <div className="us-none">No limit read yet</div>;
  return (
    <div className="us-all">
      {ids.map((id) => {
        const w = currentWindow(windowsOf(d, id)!);
        const v = limitView(d, id, w, 'session', {});
        const colors = colorize('session', v.slices.map((s) => s.key), new Map());
        return (
          <div key={id} className="us-ov" role="button" tabIndex={0} onClick={() => { hideTip(); onPick(id); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(id); } }}>
            <div className="us-ov-h"><AccountMark d={d} id={id} size={26} /><span>{nameOf(d, 'account', id)}</span><em>{windowLabel(w)}</em><Fate v={v} /><strong>{level(w)}</strong></div>
            <Tank d={d} v={v} by="session" colors={colors} lit={null} />
            <div className="us-ov-l">
              {v.slices.slice(0, 6).map((s) => <span key={s.key}><i style={{ background: seriesColor(colors, s.key) }} /><u>{nameOf(d, 'session', s.key)}</u><b>{percent(s.points)}</b></span>)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
export const windowTitle = (w: UsageWindow) => windowLabel(w) || day(w.start * 1000);
