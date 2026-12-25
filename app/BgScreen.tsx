'use client';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { api } from '@/lib/api';
import { backgroundWorkText as text } from '@/lib/providerText';
import type { WorkflowOutputQuery } from '@/lib/types/api';
import { agentNow, agentSteps, type AgentStep, type PeekLine, type StepKind } from './bgWall';
import { useOutputTail } from './useOutputTail';
import { useWorkflowOutput } from './useWorkflowOutput';
import { fmtDuration } from './taskTime';
import { IconFileEarmark } from './icons';

// ── BgScreen ─────────────────────────────────────────────────────────────────
// What one running item is doing, over its shoulder: a command's terminal, an
// agent's current action. The wall's tiles (`BgWall`) are made of these; the
// full readers (`BgAgentActivity`, `BgTaskOutput`) reuse their pieces.

const g = (d: ReactNode, fill = false) => <svg viewBox="0 0 16 16" aria-hidden
  {...(fill ? { fill: 'currentColor' } : { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const })}>{d}</svg>;
const GLYPH: Record<StepKind, ReactNode> = {
  read: g(<><path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="1.8" /></>),
  edit: g(<path d="M10.8 2.6l2.6 2.6L5.6 13l-3.2.6.6-3.2z" />),
  run: g(<path d="M3 4l4 4-4 4M8.5 12.5h5" />),
  search: g(<><circle cx="7" cy="7" r="4.2" /><path d="M10.2 10.2l3.3 3.3" /></>),
  web: g(<><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c2 2 2.6 4 2.6 6S10 12 8 14C6 12 5.4 10 5.4 8S6 4 8 2z" /></>),
  agent: g(<path d="M8 1.5l1.6 4.2 4.4.3-3.4 2.8 1.1 4.3L8 10.7 4.3 13.1l1.1-4.3L2 6l4.4-.3z" />, true),
  tool: g(<><rect x="2.5" y="4.5" width="11" height="8.5" rx="1.5" /><path d="M6 4.5V3h4v1.5M2.5 8.5h11" /></>),
  say: g(<path d="M2.5 3.5h11v7.5H7L4 13.5V11H2.5z" />),
  think: g(<><circle cx="3.5" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.5" cy="8" r="1.1" /></>, true),
};
export function StepGlyph({ kind }: { kind: StepKind }) { return <span className={`bgs-g t-${kind}`} aria-hidden>{GLYPH[kind]}</span>; }

/** A path dims its folder; anything else is shown as it is. */
export function StepTarget({ target, file, say }: { target: string; file?: boolean; say?: boolean }) {
  if (say) return <span className="bgs-t say" title={target}>{target}</span>;
  const cut = file ? target.lastIndexOf('/') + 1 : 0;
  return <span className="bgs-t" title={target}>{cut > 0 && <i>{target.slice(0, cut)}</i>}<b>{target.slice(cut)}</b></span>;
}

const took = (from: number, to: number) => fmtDuration(Math.max(0, to - from), { seconds: to - from < 600_000 });

/** The clock, ticking once a second while `on`. */
function useNowMs(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

/** Whether the element is on screen: a tile scrolled away reads nothing. */
function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((seen) => setOn(seen[seen.length - 1].isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return on;
}

function Peek({ lines }: { lines: PeekLine[] }) {
  return <pre className="bgs-peek">{lines.map((l, i) => <span key={i} className={l.sign === '+' ? 'add' : l.sign === '-' ? 'del' : undefined}>{l.sign !== ' ' && l.sign}{l.text || ' '}</span>)}</pre>;
}

/** The action under way, large, with what it shows. */
export function NowCard({ steps }: { steps: AgentStep[] }) {
  const nowMs = useNowMs(true);
  const { step, since } = agentNow(steps);
  const kind = step?.kind ?? 'think';
  // Thinking about what it just got: that stays in view.
  const peek = step ? step.peek : steps[steps.length - 1]?.peek;
  return <div className={`bgs-now t-${kind}`}>
    <div className="bgs-now-line">
      <span className="bgs-now-ico"><StepGlyph kind={kind} /></span>
      <div>
        <small>{kind === 'tool' ? step!.name : text.doing[kind]}{since != null && <time>{took(since, nowMs)}</time>}</small>
        {step ? <StepTarget target={step.target} file={step.file} /> : <span className="bgs-dots" aria-hidden><i /><i /><i /></span>}
      </div>
    </div>
    {peek && <Peek lines={peek} />}
  </div>;
}

function StepRow({ step }: { step: AgentStep }) {
  return <li className={`bgs-step${step.failed ? ' failed' : ''}`}>
    <StepGlyph kind={step.kind} />
    <StepTarget target={step.target} file={step.file} say={step.kind === 'say'} />
    {step.kind !== 'say' && step.at != null && step.end != null && <time>{took(step.at, step.end)}</time>}
  </li>;
}

/** Its last calls, a bar each: what kind, how long. */
function Pulse({ steps, live }: { steps: AgentStep[]; live: boolean }) {
  const calls = steps.filter((s) => s.kind !== 'say').slice(-46);
  if (calls.length < 2) return null;
  return <div className="bgs-pulse" aria-hidden>{calls.map((s) => {
    const len = s.at != null && s.end != null ? s.end - s.at : 0;
    // Log scale: a second and a minute both read.
    return <i key={s.id} className={`t-${s.kind}${live && s.end == null ? ' on' : ''}`} style={{ height: `${Math.round(22 + Math.min(78, 17 * Math.log10(1 + len / 100)))}%` }} />;
  })}</div>;
}

/** Where an agent's public transcript is read: the same source (and cache)
 *  for its tile, its workflow cell and its full reader. */
export type AgentSource = { sessionId: string; query: WorkflowOutputQuery; identity: string; own?: boolean };

/** Its steps, followed while it runs and is on screen. */
function useAgentSteps(source: AgentSource, cwd: string | null, follow: boolean, everyMs?: number) {
  const data = useWorkflowOutput(source.sessionId, source.query, follow, source.identity,
    source.own ? api.getSessionOutput : api.getWorkflowOutput, everyMs);
  const { entries, linked, loading, error } = data;
  const steps = useMemo(() => agentSteps(entries, cwd), [entries, cwd]);
  return { steps, linked, loading, error };
}

export function AgentScreen({ source, cwd, running, preview, top }: {
  source: AgentSource; cwd: string | null; running: boolean; preview?: string | null;
  /** Instead of its action: what blocks it. */
  top?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(box);
  const { steps, loading, error } = useAgentSteps(source, cwd, running && onScreen, 3_000);
  const last = steps.findLast((s) => s.kind === 'say');
  const now = agentNow(steps).step;
  const past = steps.filter((s) => s !== now).slice(-16).reverse();
  return <div className="bgs-agent" ref={box}>
    {top ?? (running
      ? steps.length ? <NowCard steps={steps} /> : <p className="bgs-none">{loading ? text.loading : error || text.starting}</p>
      : <p className="bgs-result">{preview || last?.target || (loading ? text.loading : error || text.noWrittenOutput)}</p>)}
    {past.length > 0 && <ol className="bgs-steps">{past.map((s) => <StepRow key={s.id} step={s} />)}</ol>}
    <Pulse steps={steps} live={running} />
  </div>;
}

/** One line of the same: a workflow's agent in its cell. */
export function AgentLine({ source, cwd }: { source: AgentSource; cwd: string | null }) {
  const box = useRef<HTMLSpanElement>(null);
  const onScreen = useOnScreen(box);
  const { steps } = useAgentSteps(source, cwd, onScreen, 6_000);
  const { step } = agentNow(steps);
  const kind = step?.kind ?? 'think';
  return <span className={`bgs-line t-${kind}`} ref={box}><StepGlyph kind={kind} />
    {step ? <StepTarget target={step.target} file={step.file} /> : <span className="bgs-t">{text.doing.think}</span>}</span>;
}

const TILE_BYTES = 12 * 1024;
const TILE_LINES = 40;

export function CommandScreen({ sessionId, taskId, vpsId, cwd, outputFile, command, startMs, endMs, running, preview, facts }: {
  sessionId: string; taskId?: string; vpsId: string; cwd: string | null; outputFile?: string | null; command?: string | null;
  startMs: number; endMs: number | null; running: boolean; preview?: string | null;
  /** A process the machine reports: its CPU and memory. */
  facts?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(box);
  const paused = useRef(false);
  useEffect(() => { paused.current = !onScreen; }, [onScreen]);
  const tail = useOutputTail({ sessionId, taskId, vpsId, cwd, outputFile, command, startMs, endMs, running, bytes: TILE_BYTES, plain: true, paused });
  const lines = useMemo(() => {
    const all = (tail.content || preview || '').replace(/\n+$/, '').split('\n');
    return all.length === 1 && !all[0] ? [] : all.slice(-TILE_LINES);
  }, [tail.content, preview]);
  return <div className="bgs-term" ref={box}><div>
    {tail.log && <p className="bgs-log" title={tail.log}><IconFileEarmark />{tail.log.slice(tail.log.lastIndexOf('/') + 1)}</p>}
    {!lines.length && tail.command && <p className="bgs-cmd">{tail.command.slice(0, 600)}</p>}
    {!lines.length && <p className="bgs-none">{tail.loading ? text.loading : running ? text.noOutputYet : text.noOutput}</p>}
    {lines.map((l, i) => <p key={i}>{l || ' '}</p>)}
    {facts}
    {running && <p className="bgs-cursor" aria-hidden><i /></p>}
  </div></div>;
}
