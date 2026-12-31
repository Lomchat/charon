'use client';
// The words and marks the background-work views share: a kind's icon, a
// status, the key of a workflow's agent.
import type { ReactNode } from 'react';
import { backgroundWorkText as text } from '@/lib/providerText';
import { fmtDuration } from './taskTime';
import type { BgAgent, BgTask, BgTaskStatus } from './bgTasks';
import type { CodexTerminal, FriseKind, FriseStatus } from './bgFrise';
import type { CharonAgent } from './charonAgents';

export type Row = { t: BgTask; status: BgTaskStatus };
/** One background item, whatever it is. */
export type Item = {
  key: string; kind: FriseKind; title: string; start: number; end: number | null; st: FriseStatus;
  row?: Row; terminal?: CodexTerminal; charon?: CharonAgent;
};
export type WorkflowAgents = { agents: BgAgent[] | null; loading: boolean; error: string };

export const CHARON = 'charon:';
export const NATIVE = 'native:';
/** A workflow agent's selection key: its workflow's task id, then its own id. */
export const SEP = '\n';
export const agentKey = (a: BgAgent, i: number) => a.agentId ?? `${i}:${a.label ?? ''}`;
export const agentLabel = (a: BgAgent, i: number) => a.label || `agent ${(a.index ?? i) + 1}`;

const prompt = <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M3 4l4 4-4 4M8.5 12.5h5" /></svg>;
const ICON: Record<FriseKind, ReactNode> = {
  command: prompt, task: prompt,
  agent: <svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5l1.6 4.2 4.4.3-3.4 2.8 1.1 4.3L8 10.7 4.3 13.1l1.1-4.3L2 6l4.4-.3z" /></svg>,
  workflow: <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="3.5" cy="8" r="1.8" /><circle cx="12.5" cy="3.5" r="1.8" /><circle cx="12.5" cy="12.5" r="1.8" /><path d="M5.2 7.2l5.6-2.8M5.2 8.8l5.6 2.8" /></svg>,
  process: <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" /><path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2" /></svg>,
  charon: <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="1.5" y="1.5" width="9" height="9" rx="1.5" /><rect x="5.5" y="5.5" width="9" height="9" rx="1.5" /></svg>,
};
export const KIND_LABEL: Record<FriseKind, string> = {
  command: text.command, task: text.task, agent: text.agent, workflow: text.workflow, process: text.process, charon: text.charonAgent,
};
export function KindIcon({ kind }: { kind: FriseKind }) {
  return <span className={`bgw-kind ${kind}`} role="img" aria-label={KIND_LABEL[kind]}>{ICON[kind]}</span>;
}

export const STATUS: Record<FriseStatus, { pill: string; label: string }> = {
  running: { pill: 'running', label: text.wfRunning },
  done: { pill: 'completed', label: text.wfDone },
  failed: { pill: 'failed', label: text.wfFailed },
  negative: { pill: 'failed', label: text.wfNegative },
  stopped: { pill: 'killed', label: text.stopped },
  timelimit: { pill: 'killed', label: text.timeLimit },
  lost: { pill: 'stale', label: text.lost },
  unknown: { pill: 'stale', label: text.wfUnknown },
};
export function Pill({ st }: { st: FriseStatus }) {
  const s = STATUS[st];
  return <span className={`tm-pill ${s.pill}`} title={st === 'timelimit' ? text.timeLimitHint : st === 'lost' ? text.lostHint : undefined}><i aria-hidden />{s.label}</span>;
}

/** Seconds only while they say something. */
export const short = (ms: number) => fmtDuration(Math.max(0, ms), { seconds: ms < 600_000 });
export const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const taskTitle = (t: BgTask) => t.description || t.workflowName || t.command || t.taskId;
/** A failure is worth a look; a stop or a lost task is not news. */
export const isFailure = (st: FriseStatus) => st === 'failed' || st === 'timelimit';
