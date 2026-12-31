'use client';
import { useCallback, useState, type ReactNode } from 'react';
import type { UsageStats, UsageWindow } from '@/lib/usageStats';
import type { SessionProvider } from '@/lib/sessionCapabilities';
import AgentLogo from '../AgentLogo';
import { IconArrowCounterclockwise, IconPlug } from '../icons';
import { count, OUTSIDE, percent, perPoint, resetKind, tokens, tokensOf, type Dim, type Slice } from './usageModel';
import { TipHead, TipRow } from './UsageTip';

const Svg = ({ children, width = 1.6 }: { children: ReactNode; width?: number }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
export const Icon = {
  bars: <Svg width={1.9}><path d="M3 13V8M8 13V3M13 13V6" /></Svg>,
  tank: <Svg><rect x="1.5" y="5" width="13" height="6" rx="2" /><path d="M4 7.5v1M6.5 7.5v1M9 7.5v1" /></Svg>,
  grid: <Svg><path d="M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z" /></Svg>,
  all: <Svg><circle cx="5.5" cy="8" r="3.5" /><circle cx="10.5" cy="8" r="3.5" /></Svg>,
  folder: <Svg width={1.3}><path d="M1.7 12.5v-9h4.2l1.5 1.7h6.9v7.3z" /></Svg>,
  cloud: <Svg><path d="M4.5 12.5a3 3 0 01-.3-6 4 4 0 017.7.8 2.6 2.6 0 01-.4 5.2z" /></Svg>,
  left: <Svg width={2}><path d="M10 3L5 8l5 5" /></Svg>,
  right: <Svg width={2}><path d="M6 3l5 5-5 5" /></Svg>,
  caret: <svg viewBox="0 0 8 8" width="8" height="8" aria-hidden="true"><path d="M2 1l4 3-4 3z" fill="currentColor" /></svg>,
  close: <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>,
  open: <Svg width={1.8}><path d="M4.5 11.5l7-7M6 4.5h5.5V10" /></Svg>,
  warn: <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 1.5l7 12.5H1zm-.8 4.7.2 4h1.2l.2-4zM8 11.2a.9.9 0 100 1.8.9.9 0 000-1.8" /></svg>,
};

export const seriesColor = (colors: Map<string, number>, key: string): string => {
  if (key === OUTSIDE) return 'var(--us-outside)';
  const c = colors.get(key);
  return c == null ? 'var(--us-other)' : `var(--series-${c + 1})`;
};
/** Text on a segment of colour slot `c`: yellow needs dark ink. */
export const darkInk = (colors: Map<string, number>, key: string) => colors.get(key) === 3;

/** A container's size, live. */
export function useBox<T extends HTMLElement>(): [(el: T | null) => void, { w: number; h: number }] {
  const [box, setBox] = useState({ w: 0, h: 0 });
  const ref = useCallback((el: T | null) => {
    if (!el) return;
    const read = () => setBox((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return [ref, box];
}

// ── Names and marks ──────────────────────────────────────────────────────────

const MODEL_MAKER: Array<[RegExp, SessionProvider]> = [
  [/^claude/, 'claude'], [/^(gpt|codex|o\d)/, 'codex'], [/^gemini/, 'antigravity'], [/^(composer|grok)/, 'grok'],
];
export function nameOf(d: UsageStats, dim: Dim, key: string): string {
  if (key === OUTSIDE) return 'Outside Charon';
  if (dim === 'account') return d.accounts.find((a) => a.id === key)?.name ?? key;
  if (dim !== 'session') return key;
  const s = d.sessions.find((x) => x.key === key);
  return s ? s.name || `${s.project} · untitled` : key;
}
export function AccountMark({ d, id, size = 18 }: { d: UsageStats; id: string; size?: number }) {
  const a = d.accounts.find((x) => x.id === id);
  return a?.provider ? <AgentLogo kind={a.provider} size={size} profileNumber={a.number} title="" /> : <span className="us-mark"><IconPlug /></span>;
}
export function Mark({ d, dim, id }: { d: UsageStats; dim: Dim; id: string }) {
  if (id === OUTSIDE) return <span className="us-mark">{Icon.cloud}</span>;
  if (dim === 'account') return <AccountMark d={d} id={id} />;
  if (dim === 'project') return <span className="us-mark">{Icon.folder}</span>;
  if (dim === 'session') return <AgentLogo kind={d.sessions.find((x) => x.key === id)?.provider} size={18} title="" />;
  const maker = MODEL_MAKER.find(([re]) => re.test(id))?.[1];
  return maker ? <AgentLogo kind={maker} size={18} title="" /> : <span className="us-mark"><IconPlug /></span>;
}

/** One entity's tokens by kind; `points`: its part of a limit. */
export function SliceTip({ d, by, s, points }: { d: UsageStats; by: Dim; s: Slice; points?: number }) {
  const buys = points == null ? null : perPoint(tokensOf(s), points);
  return <>
    <TipHead label={nameOf(d, by, s.key)} value={points == null ? undefined : tokens(tokensOf(s))} />
    <TipRow label="Output" value={tokens(s.tokens[1])} /><TipRow label="Cache read" value={tokens(s.tokens[2])} />
    <TipRow label="Cache write" value={tokens(s.tokens[3])} /><TipRow label="Input" value={tokens(s.tokens[0])} />
    <TipRow label="Requests" value={count(s.requests)} />{by !== 'session' && <TipRow label="Sessions" value={count(s.sessions)} />}
    {points != null && <><hr />
      {s.sub > 0 && <TipRow label="Sub-agents" value={percent((s.sub / s.cost) * 100)} />}
      {buys != null && <TipRow label="1% buys" value={tokens(buys)} />}
    </>}
  </>;
}

export const RESET_TEXT = { you: 'Reset by you', early: 'Early reset', weekly: 'Weekly reset' } as const;
export function ResetMark({ w }: { w: UsageWindow }) {
  const k = resetKind(w);
  return k === 'you' || k === 'early' ? <IconArrowCounterclockwise className={`us-rs ${k}`} /> : null;
}

/** A small closed choice, every option visible. */
export function Seg<T extends string>({ value, options, label, onPick }: {
  value: T | null; options: Array<{ id: T; label: string }>; label: string; onPick: (id: T) => void;
}) {
  return (
    <div className="us-seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={o.id === value} className={o.id === value ? 'on' : ''}
          onClick={() => { if (o.id !== value) onPick(o.id); }}>{o.label}</button>
      ))}
    </div>
  );
}
