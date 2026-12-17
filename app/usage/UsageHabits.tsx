'use client';
import type { UsageStats } from '@/lib/usageStats';
import { DAY_MS } from '@/lib/usageStats';
import { CacheFlame, IconSnow } from '../PromptCacheMarks';
import { count, hourGrid, metricOf, seriesOf, usd, weekday, weekdayName, type Filters, type Metric, type resolveRange } from './usageModel';
import { useBox } from './usageParts';
import { hideTip, showTip, TipHead, TipRow } from './UsageTip';

function Split({ parts }: { parts: Array<{ label: string; value: number; color: string; dark?: boolean }> }) {
  const total = parts.reduce((s, p) => s + p.value, 0) || 1;
  const shown = parts.filter((p) => p.value / total > 0.002);
  return <>
    <div className="us-split" onPointerLeave={hideTip}>
      {shown.map((p) => (
        <span key={p.label} className={p.dark ? 'dk' : undefined} style={{ flex: `${p.value / total} 1 0`, background: p.color }}
          onPointerMove={(e) => showTip(<><TipHead label={p.label} value={usd(p.value)} /><TipRow label="Share" value={`${((p.value / total) * 100).toFixed(1)}%`} /></>, e)}>
          {p.value / total > 0.1 ? `${Math.round((p.value / total) * 100)}%` : ''}
        </span>
      ))}
    </div>
    <div className="us-leg">
      {shown.map((p) => <span key={p.label}><i style={{ background: p.color }} />{p.label}{p.value / total <= 0.1 && <b>{usd(p.value)}</b>}</span>)}
    </div>
  </>;
}

/** When the agents work, and what the money goes to. */
export default function UsageHabits({ d, filters, range, metric, onDay }: {
  d: UsageStats; filters: Filters; range: ReturnType<typeof resolveRange>; metric: Metric; onDay: (start: number) => void;
}) {
  const [frame, room] = useBox<HTMLDivElement>();
  const [ref, box] = useBox<HTMLDivElement>();
  const grid = hourGrid(d, filters, range.from, range.to, metric);
  const parts = seriesOf(d, filters, range.from, range.to, 'model', 'cost').parts;
  const spent = parts.input + parts.output + parts.read + parts.write;
  const max = Math.max(...grid.rows.map((r) => Math.max(...r))) || 1;
  const gap = 3; const x0 = 52;
  const w = Math.max(8, (box.w - 40 - x0) / 24);
  const h = Math.max(16, Math.min(64, (box.w < 600 ? 260 : room.h - 100) / grid.rows.length - gap));
  const format = metricOf(metric).format;
  const label = (i: number) => (grid.byDay ? weekday(grid.first + i * DAY_MS + DAY_MS / 12) : weekdayName(Date.UTC(2024, 0, 1 + i, 12)));
  const bottom = grid.rows.length * (h + gap);
  return (
    <div className="us-hab" ref={frame}>
      <section className="us-card" ref={ref}>
        <h3>When</h3>
        {box.w > 0 && (
          <svg width={x0 + 24 * w} height={bottom + 18} onPointerLeave={hideTip} role="img" aria-label="Use by hour of the day">
            {grid.rows.map((row, i) => <g key={i}>
              <text x={x0 - 10} y={i * (h + gap) + h / 2 + 4} textAnchor="end">{label(i)}</text>
              {Array.from(row, (v, c) => (
                <rect key={c} className={`us-cell${grid.byDay ? ' day' : ''}`} x={x0 + c * w} y={i * (h + gap)} width={w - gap} height={h} rx="3.5"
                  style={{ fill: v ? `color-mix(in oklab, var(--series-1) ${Math.round(14 + 86 * Math.sqrt(v / max))}%, var(--bg-high))` : undefined }}
                  onPointerMove={(e) => showTip(<TipHead label={`${label(i)} ${String(c).padStart(2, '0')}:00`} value={format(v)} />, e)}
                  onClick={grid.byDay ? () => { hideTip(); onDay(grid.first + i * DAY_MS); } : undefined} />
              ))}
            </g>)}
            {[0, 6, 12, 18, 23].map((c) => <text key={c} x={x0 + c * w + (w - gap) / 2} y={bottom + 13} textAnchor="middle">{String(c).padStart(2, '0')}</text>)}
          </svg>
        )}
      </section>
      <section className="us-card">
        <h3>Where it goes</h3>
        <Split parts={[
          { label: 'Cache read', value: parts.read, color: 'var(--series-1)' }, { label: 'Cache write', value: parts.write, color: 'var(--series-2)' },
          { label: 'Output', value: parts.output, color: 'var(--series-3)' }, { label: 'Input', value: parts.input, color: 'var(--series-4)', dark: true },
        ]} />
        <Split parts={[{ label: 'Main agent', value: parts.main, color: 'var(--series-1)' }, { label: 'Sub-agents', value: parts.sub, color: 'var(--series-7)' }]} />
        <div className="us-facts">
          <div><b><CacheFlame level={4} className="hot" />{usd(Math.max(0, parts.noCache - spent))}</b><span>saved by the cache</span></div>
          <div><b><IconSnow className="cold" />{usd(parts.miss)}</b><span>{count(parts.misses)} cold restarts</span></div>
        </div>
      </section>
    </div>
  );
}
