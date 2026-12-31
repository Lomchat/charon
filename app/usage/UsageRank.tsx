'use client';
import { useState, type CSSProperties } from 'react';
import type { UsageStats } from '@/lib/usageStats';
import AgentLogo from '../AgentLogo';
import { OUTSIDE, type Dim } from './usageModel';
import { Icon, Mark, nameOf, seriesColor, useBox } from './usageParts';

/** `more`: a second measure beside `text`; `hint`: a fact after the name. */
export type RankRow = { key: string; value: number; text: string; note: string; more?: string; hint?: string };

/** Who used it: the chart's legend and its ranking in one. The bar behind a
 *  row is its share of the biggest. A row drills in; hovering lights its part. */
export default function UsageRank({ d, dim, rows, childrenOf, format, colors, onPick, onHover, onOpenSession }: {
  d: UsageStats; dim: Dim; rows: RankRow[];
  childrenOf: Map<string, Array<[session: number, value: number]>>;
  format: (v: number) => string;
  colors: Map<string, number>;
  onPick: (key: string) => void;
  onHover: (key: string | null, e: { clientX: number; clientY: number }) => void;
  onOpenSession: (id: string) => void;
}) {
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [ref, box] = useBox<HTMLDivElement>();
  const fit = Math.max(6, Math.floor((box.h - 54) / 38));
  const shown = rows.slice(0, more ? 200 : fit);
  const max = Math.max(...rows.map((r) => r.value), 1e-9);
  const bar = (v: number, key: string) => ({ '--k': seriesColor(colors, key), '--w': `${Math.max(1.5, (v / max) * 100).toFixed(1)}%` }) as CSSProperties;
  return (
    <div className={`us-who${rows.some((r) => r.more != null) ? ' two' : ''}`} ref={ref} onPointerLeave={(e) => onHover(null, e)}>
      {shown.map((r) => {
        const s = dim === 'session' && r.key !== OUTSIDE ? d.sessions.find((x) => x.key === r.key) : undefined;
        const kids = childrenOf.get(r.key);
        const unfolded = open.has(r.key);
        const still = r.key === OUTSIDE;
        return (
          <div key={r.key} className="us-rg">
            <div className={`us-r${s && !s.id ? ' gone' : ''}${still ? ' still' : ''}`} style={bar(r.value, r.key)}
              role={still ? undefined : 'button'} tabIndex={still ? undefined : 0}
              onPointerMove={(e) => onHover(r.key, e)}
              onClick={still ? undefined : () => onPick(r.key)}
              onKeyDown={still ? undefined : (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onPick(r.key); } }}>
              <i className="us-k" />
              <Mark d={d} dim={dim} id={r.key} />
              <span className="us-nm">
                <span>{nameOf(d, dim, r.key)}</span>
                {s ? <em>{s.project}</em> : r.hint && <em>{r.hint}</em>}
                {kids && (
                  <button type="button" className={`us-subs${unfolded ? ' open' : ''}`} aria-label="Sub-sessions" aria-expanded={unfolded}
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = new Set(open);
                      if (!next.delete(r.key)) next.add(r.key);
                      setOpen(next);
                    }}>{Icon.caret}{kids.length}</button>
                )}
              </span>
              <span className="us-v">{r.text}</span>
              {r.more != null && <span className="us-pc">{r.more}</span>}
              <span className="us-pc">{r.note}</span>
              {s?.id && (
                <button type="button" className="us-go" aria-label="Open session" onClick={(e) => { e.stopPropagation(); onOpenSession(s.id!); }}>{Icon.open}</button>
              )}
            </div>
            {kids && unfolded && kids.map(([i, v]) => (
              <div key={i} className="us-r kid" style={bar(v, r.key)}>
                <i />
                <AgentLogo kind={d.sessions[i]!.provider} size={16} title="" />
                <span className="us-nm"><span>{d.sessions[i]!.name || 'untitled'}</span></span>
                <span className="us-v">{format(v)}</span><span />{r.more != null && <span />}
                {d.sessions[i]!.id && (
                  <button type="button" className="us-go" aria-label="Open session" onClick={() => onOpenSession(d.sessions[i]!.id!)}>{Icon.open}</button>
                )}
              </div>
            ))}
          </div>
        );
      })}
      {rows.length > fit && <button type="button" className="us-more" onClick={() => setMore(!more)}>{more ? 'Less' : `${rows.length - fit} more`}</button>}
    </div>
  );
}
