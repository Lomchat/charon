'use client';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { localTicks } from './bgWorkflowTimeline';
import { backgroundWorkText as text } from '@/lib/providerText';
import { friseWindow, type FriseKind, type FriseRange, type FriseStatus } from './bgFrise';
import { packLanes } from './bgWall';
import { clock, KindIcon, short, STATUS } from './bgParts';

// ── BgStrip ──────────────────────────────────────────────────────────────────
// The wall's foot: every item on one clock axis, packed on a few lanes per
// kind. Where the day went, in the height of a toolbar; a bar opens its item.

export type StripItem = { key: string; title: string; start: number; end: number | null; st: FriseStatus; keep: boolean; fresh: boolean };
export type StripGroup = { id: string; kind: FriseKind; label: string; items: StripItem[] };

const MAX_LANES = 4;
/** A bar's smallest width, and the least that takes a title. */
const BAR_PX = 7;
const TITLE_PX = 56;
const DAY = 86_400_000;

function BgStrip({ groups, range, nowMs, selected, onSelect, onCluster }: {
  groups: StripGroup[]; range: FriseRange; nowMs: number; selected: string | null;
  onSelect: (key: string) => void;
  /** Several short items share a bar: shows them in the list. */
  onCluster: (key: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [px, setPx] = useState(1000);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setPx(el.clientWidth || 1000));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // The axis moves a pixel at a time: a long window is not redrawn each second.
  const spans = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const first = friseWindow(spans, range, nowMs);
  const step = Math.max(1000, (first.t1 - first.t0) / px);
  const { t0, t1, live } = first.live ? friseWindow(spans, range, Math.ceil(nowMs / step) * step) : first;
  return <div className="bgw-strip">
    <span /><div ref={track} />
    <Lanes groups={groups} t0={t0} t1={t1} live={live} px={px} selected={selected} onSelect={onSelect} onCluster={onCluster} />
  </div>;
}

const Lanes = memo(function Lanes({ groups, t0, t1, live, px, selected, onSelect, onCluster }: {
  groups: StripGroup[]; t0: number; t1: number; live: boolean; px: number; selected: string | null;
  onSelect: (key: string) => void; onCluster: (key: string) => void;
}) {
  const pct = (t: number) => (100 * (Math.min(t1, Math.max(t0, t)) - t0)) / (t1 - t0);
  const ticks = localTicks(t0, t1, Math.max(2, Math.floor(px / 110)));
  const label = (t: number) => (t1 - t0 > 1.5 * DAY ? new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }) : clock(t));
  const minMs = ((t1 - t0) / px) * BAR_PX;
  const shown = groups.map((g) => ({ g, lanes: packLanes(g.items.filter((i) => (i.end ?? t1) >= t0), minMs, MAX_LANES) })).filter((x) => x.lanes.length);
  return <>
    <span /><div className="bgw-axis">
      {ticks.filter((t) => (pct(t) / 100) * px <= px - 52).map((t) => <span key={t} style={{ left: `${pct(t)}%` }}>{label(t)}</span>)}
      <span className="end">{live ? text.wfNow : clock(t1)}</span>
    </div>
    <div className="bgw-lanes">
      <div className="bgw-lanes-grid" aria-hidden><span /><div>{ticks.map((t) => <i key={t} style={{ left: `${pct(t)}%` }} />)}{live && <i className="now" />}</div></div>
      {shown.map(({ g, lanes }) => <div className="bgw-lane-group" key={g.id}>
        <span className="bgw-lane-name" title={g.label}><KindIcon kind={g.kind} /><em>{g.label}</em></span>
        <div>{lanes.map((bars, li) => <div className="bgw-lane" key={li}>{bars.map((bar) => {
          const [it] = bar.items, n = bar.items.length;
          const left = pct(bar.start), width = pct(bar.end ?? t1) - left;
          const wide = (width / 100) * px;
          const tip = n > 1 ? `${text.nFinished(n)} · ${clock(bar.start)} → ${clock(bar.end!)}`
            : [it.title, `${clock(bar.start)} → ${bar.end == null ? text.wfNow : clock(bar.end)}`, short((bar.end ?? t1) - bar.start), STATUS[it.st].label].join(' · ');
          const on = selected != null && bar.items.some((i) => i.key === selected);
          return <button type="button" key={it.key} className={`bgw-bar ${it.st}${it.fresh ? ' fresh' : ''}${on ? ' selected' : ''}`}
            // Never past the right edge: one that just started is pulled left to fit.
            style={{ left: `min(${left.toFixed(3)}%, 100% - ${BAR_PX - 2}px)`, width: `max(${BAR_PX - 2}px, ${width.toFixed(3)}%)` }}
            title={tip} aria-label={tip} aria-pressed={on} onClick={() => (n > 1 ? onCluster(it.key) : onSelect(it.key))}>
            {n > 1 ? (wide >= 26 ? `×${n}` : '') : wide >= TITLE_PX ? it.title : ''}</button>;
        })}</div>)}</div>
      </div>)}
    </div>
  </>;
});

export default BgStrip;
