'use client';
import { memo, type ReactNode } from 'react';
import { backgroundWorkText as text, providerText } from '@/lib/providerText';
import { asSessionProvider, providerLabel, type SessionProvider } from '@/lib/sessionCapabilities';
import type { SubSessionUsage } from '@/lib/types/api';
import { bgTaskOwnAgent, codexTerminalProcessId, type BgAgent, type BgTask } from './bgTasks';
import { fmtDuration, fmtMoment } from './taskTime';
import BgTaskOutput from './BgTaskOutput';
import BgAgentActivity from './BgAgentActivity';
import AgentRunTag, { sharedRun, type AgentRun } from './AgentRunTag';
import { AgentLine } from './BgScreen';
import type { NativeBgAgent } from './useBgSessionAgents';
import { outcomeText, type TimelineAgent, type WorkflowTimeline } from './bgWorkflowTimeline';
import { IconBoxArrowUpRight } from './icons';
import type { CharonAgent } from './charonAgents';
import { charonFriseStatus, fmtTokens, terminalId, type FriseStatus } from './bgFrise';
import { agentKey, agentLabel, CHARON, clock, KIND_LABEL, NATIVE, Pill, SEP, short, type Item, type WorkflowAgents } from './bgParts';

// ── BgDetail ─────────────────────────────────────────────────────────────────
// One background item in full: its state and facts, its action (stop, resume,
// interrupt, open), then its output or its transcript.

export function nativeName(a: NativeBgAgent, labels: ReadonlyMap<string, string>) {
  return a.name || a.role || labels.get(a.id) || a.id;
}

/** What the wall and the detail both need of the session, and its actions. */
export type BgContext = {
  sessionId: string; vpsId: string; cwd: string | null; provider: SessionProvider;
  killing: Record<string, string>; onStop: (taskId: string) => void;
  terminalKilling: Record<string, string>; onStopTerminal: (processId: string) => void;
  /** What each background agent runs on. */
  runs: ReadonlyMap<string, AgentRun>;
  agentLabels: ReadonlyMap<string, string>;
  /** Sub-sessions under this one, tree order (`useCharonAgents`). */
  charon: CharonAgent[];
  /** What each has used (read while the modal is open). */
  charonUsage?: Record<string, SubSessionUsage>;
  onOpenSession?: (id: string) => void;
  interrupting: Record<string, string>; onInterrupt: (id: string) => void;
  /** Claude: resume a stopped or failed workflow run (Workflow `resumeFromRunId`). */
  resuming?: Record<string, string>; onResume?: (taskId: string) => void;
};

type DetailProps = BgContext & {
  items: Item[]; selected: string; select: (key: string) => void; nowMs: number;
  agentsOf: (item: Item) => BgAgent[] | null; timelineOf: (item: Item) => WorkflowTimeline | null;
  wf: Record<string, WorkflowAgents>; inventory: NativeBgAgent[];
};

/** A workflow that ended without finishing can be resumed. */
const RESUMABLE: ReadonlySet<FriseStatus> = new Set(['failed', 'stopped', 'timelimit', 'lost']);

/** How an item is stopped, or null: it ended, or its provider cannot. */
export function stopOf(item: Item, ctx: BgContext): { state: string | undefined; stop: () => void; hint?: string } | null {
  if (item.end != null) return null;
  if (item.charon) {
    const { id, status } = item.charon;
    return status === 'thinking' || status === 'starting'
      ? { state: ctx.interrupting[id], stop: () => ctx.onInterrupt(id), hint: text.interruptHint } : null;
  }
  const t = item.row?.t;
  const pid = item.terminal ? terminalId(item.terminal) : t ? codexTerminalProcessId(t.taskId) : null;
  if (t) return ctx.provider !== 'codex' || pid || bgTaskOwnAgent(t, ctx.provider)
    ? { state: ctx.killing[t.taskId], stop: () => ctx.onStop(t.taskId) } : null;
  return pid ? { state: ctx.terminalKilling[pid], stop: () => ctx.onStopTerminal(pid), hint: 'Stop this process. The session keeps running.' } : null;
}

function Head({ st, kind, title, run, actions }: { st: FriseStatus; kind: string; title: string; run?: AgentRun; actions?: ReactNode }) {
  return <div className="bgw-head">
    <Pill st={st} /><span className="bgw-head-kind">{kind}</span><h3 title={title}>{title}</h3>
    {run && <AgentRunTag {...run} />}<span className="bgw-spacer" />{actions}
  </div>;
}

function StopButton({ pending, onStop, hint = text.stopHint }: { pending: boolean; onStop: () => void; hint?: string }) {
  return <button type="button" className="st-btn sm danger" disabled={pending} onClick={onStop} title={hint}>{pending ? text.stopping : text.stop}</button>;
}

function BgDetail(props: DetailProps) {
  const { items, selected, nowMs } = props;
  if (selected.startsWith(CHARON)) {
    const agent = props.charon.find((a) => a.id === selected.slice(CHARON.length));
    return agent ? <CharonDetail {...props} agent={agent} /> : null;
  }
  if (selected.startsWith(NATIVE)) {
    const id = selected.slice(NATIVE.length);
    const agent = props.inventory.find((a) => a.id === id);
    return <section className="bgw-detail">
      <Head st="unknown" kind={text.sessionAgents} title={agent ? nativeName(agent, props.agentLabels) : id} />
      <BgTaskOutput key={selected} sessionId={props.sessionId} vpsId={props.vpsId} cwd={props.cwd} nativeAgentId={id}
        identity={selected} preview={agent?.preview} running />
    </section>;
  }
  const [key, sub] = selected.split(SEP);
  const item = items.find((i) => i.key === key);
  if (!item) return null;
  if (sub != null) return <WorkflowAgentDetail {...props} item={item} agentId={sub} />;
  if (item.kind === 'workflow') return <WorkflowDetail {...props} item={item} />;
  return <TaskDetail {...props} item={item} nowMs={nowMs} />;
}

/** The CLI's summary of a command is its description or its command line: not output. */
export function commandPreview(t: BgTask): string | null {
  return t.summary && t.summary !== t.description && t.summary !== t.command ? t.summary : null;
}

function Facts({ item, nowMs, extra }: { item: Item; nowMs: number; extra?: ReactNode }) {
  const t = item.row?.t;
  const running = item.end == null;
  return <div className="bgw-facts">
    {t && <span>{text.wfStartedAt} <b>{fmtMoment(item.start, nowMs)}</b></span>}
    {!running && <span>{text.ended.toLowerCase()} <b>{fmtMoment(item.end!, nowMs)}</b></span>}
    {t && <span>{running ? text.wfRunningFor : text.wfTook} <b>{fmtDuration((item.end ?? nowMs) - item.start)}</b></span>}
    {!!t?.usage?.tokens && <span><b>{t.usage.tokens >= 1000 ? `${(t.usage.tokens / 1000).toFixed(t.usage.tokens >= 10_000 ? 0 : 1)}k` : t.usage.tokens}</b> {text.tokens.toLowerCase()}</span>}
    {extra}
    {t && <span title={t.taskType ? `type: ${t.taskType}` : undefined}>id <code>{t.taskId}</code></span>}
  </div>;
}

function TaskDetail(props: DetailProps & { item: Item }) {
  const { item, nowMs, provider, sessionId, vpsId, cwd, runs } = props;
  const t = item.row?.t;
  const running = item.end == null;
  const term = item.terminal;
  const pid = term ? terminalId(term) : t ? codexTerminalProcessId(t.taskId) : null;
  const run = item.kind === 'agent' ? runs.get(item.key) : undefined;
  const stop = stopOf(item, props);
  const actions = stop ? <StopButton pending={stop.state === 'pending'} onStop={stop.stop} hint={stop.hint} />
    : running ? <span className="tm-nostop" title={providerText.noPerItemStop(provider)}>no per-item stop</span> : null;
  const cpu = term?.cpu_percent ?? term?.cpuPercent;
  const rss = term?.rss_kb ?? term?.rssKb;
  const ownAgent = t ? bgTaskOwnAgent(t, provider) : null;
  const isCommand = item.kind === 'command' || item.kind === 'process' || item.kind === 'task';
  return <section className="bgw-detail">
    <Head st={item.st} kind={KIND_LABEL[item.kind]} title={item.title} run={run} actions={actions} />
    <Facts item={item} nowMs={nowMs} />
    {item.st === 'timelimit' && <p className="bgw-note warn">{text.timeLimitHint}</p>}
    {item.st === 'lost' && <p className="bgw-note">{text.lostHint}</p>}
    {running && t?.waiting && <p className="bgw-note">{text.waitsForAgents}</p>}
    {!running && t?.stopCause && t.stopCause !== 'time_limit' && <p className="bgw-note warn">{text.stopCauseHint[t.stopCause]}</p>}
    {stop?.state && stop.state !== 'pending' && <div className="tm-error">Could not stop it: {stop.state}</div>}
    {t?.command && t.command !== item.title && <pre className="tm-code bgw-cmdline">{t.command}</pre>}
    {term && <dl className="bgw-proc">
      <div><dt>{text.cpu}</dt><dd>{cpu != null ? `${cpu}%` : '—'}</dd></div>
      <div><dt>{text.memory}</dt><dd>{rss != null ? `${Math.round(rss / 1024)} MB` : '—'}</dd></div>
      <div><dt>{text.pid}</dt><dd>{pid || '—'}</dd></div>
      {term.cwd && <div><dt>{text.folder}</dt><dd>{term.cwd}</dd></div>}
    </dl>}
    {t && (ownAgent
      // A Codex description is the agent's path: the head already says it.
      ? <BgTaskOutput key={`${t.taskId}:${t.startedAt}`} sessionId={sessionId} vpsId={vpsId} cwd={cwd} nativeAgentId={ownAgent}
        identity={`${t.taskId}:${t.startedAt}`} mission={provider === 'codex' ? null : t.description} preview={t.summary} running={running} />
      : <BgTaskOutput key={`${t.taskId}:${t.startedAt}`} sessionId={sessionId} vpsId={vpsId} cwd={cwd} outputFile={t.outputFile}
        taskId={t.taskId} command={isCommand ? t.command : null} startMs={item.start} endMs={item.end}
        plain={isCommand} preview={isCommand ? commandPreview(t) : t.summary} running={running}
        emptyHint={isCommand ? (running ? text.noCommandOutput : text.noCommandOutputEnded) : undefined} />)}
    {t?.outputFile && <div className="tm-path" title={t.outputFile}><span>Output</span><code>{t.outputFile}</code></div>}
  </section>;
}

function CharonDetail({ agent, nowMs, charon, charonUsage, onOpenSession, interrupting, onInterrupt }: DetailProps & { agent: CharonAgent }) {
  const used = charonUsage?.[agent.id];
  const st = charonFriseStatus(agent.status);
  const inTurn = agent.status === 'thinking' || agent.status === 'starting';
  const state = interrupting[agent.id];
  const parent = agent.depth > 0 ? charon.find((a) => a.id === agent.parentId) : undefined;
  const actions = <>
    {inTurn && <button type="button" className="st-btn sm danger" disabled={state === 'pending'} onClick={() => onInterrupt(agent.id)}
      title={text.interruptHint}>{state === 'pending' ? text.stopping : text.interrupt}</button>}
    {onOpenSession && <button type="button" className="st-btn sm" onClick={() => onOpenSession(agent.id)}>
      <IconBoxArrowUpRight />{text.open}</button>}
  </>;
  return <section className="bgw-detail">
    <Head st={st} kind={`${text.charonAgent} · ${providerLabel(asSessionProvider(agent.kind))}`} title={agent.name}
      run={{ model: agent.model, effort: agent.effort }} actions={actions} />
    <div className="bgw-facts">
      {agent.waiting && <span className="bgw-needs">needs you</span>}
      {agent.handle && <span><b>@{agent.handle}</b></span>}
      {parent && <span>{text.under} <b>{parent.handle ? `@${parent.handle}` : parent.name}</b></span>}
      <span>{text.wfStartedAt} <b>{fmtMoment(agent.startMs, nowMs)}</b></span>
      {agent.endMs != null && <span>{text.ended.toLowerCase()} <b>{fmtMoment(agent.endMs, nowMs)}</b></span>}
      <span>{agent.running ? text.wfRunningFor : text.wfTook} <b>{fmtDuration((agent.endMs ?? nowMs) - agent.startMs)}</b></span>
      {used?.tokens != null && <span><b>{fmtTokens(used.tokens)}</b> {text.tokens.toLowerCase()}</span>}
      {used && used.turns > 0 && <span><b>{used.turns}</b> turn{used.turns === 1 ? '' : 's'}</span>}
      {used?.costUsd != null && <span><b>${used.costUsd.toFixed(2)}</b></span>}
      <span>{agent.status}</span>
    </div>
    {state && state !== 'pending' && <div className="tm-error">{state}</div>}
    <BgAgentActivity key={agent.id} sessionId={agent.id} session={agent.id} runShown running={agent.running} identity={`${CHARON}${agent.id}`} cwd={null} />
  </section>;
}

const finished = (a: BgAgent) => ['done', 'completed'].includes((a.state ?? '').toLowerCase());
export function workflowDone(agents: BgAgent[] | null, tl: WorkflowTimeline | null): number {
  return tl ? tl.done : agents?.filter(finished).length ?? 0;
}

/** A step far slower than its earlier rounds: the one to look at. */
export function SlowAlert({ timeline, nowMs }: { timeline: WorkflowTimeline; nowMs: number }) {
  const slow = timeline.slow!;
  return <p className="bgw-alert">{text.wfSlow(slow.agent.agent.label || '', fmtDuration(slow.elapsed, { seconds: false }),
    short(slow.usual), text.wfAgo(fmtDuration(Math.max(0, nowMs - (slow.agent.agent.lastActivityAt ?? nowMs)), { seconds: false })))}</p>;
}

/** Cells that say what their agent is doing: each one is a transcript read. */
const MAX_LIVE_CELLS = 8;

/** A workflow's agents, a cell each, under their phase. */
export function WorkflowScreen({ item, agents, timeline, state, nowMs, sessionId, cwd, provider, select }: {
  item: Item; agents: BgAgent[] | null; timeline: WorkflowTimeline | null; state?: WorkflowAgents; nowMs: number;
  sessionId: string; cwd: string | null; provider: SessionProvider; select: (key: string) => void;
}) {
  if (!agents?.length) return <p className="bgs-none">{state?.loading ? text.wfReading : state?.error || text.missingProgress}</p>;
  const t = item.row!.t, running = item.end == null;
  const timed = new Map(timeline?.agents.map((a) => [a.id, a]) ?? []);
  type Cell = { id: string; agent: BgAgent; label: string; st: FriseStatus; took: number | null };
  const phases = new Map<string, Cell[]>();
  agents.forEach((agent, i) => {
    const id = agentKey(agent, i), at = timed.get(id);
    const st: FriseStatus = at ? at.status : finished(agent) ? 'done'
      : ['failed', 'error'].includes((agent.state ?? '').toLowerCase()) ? 'failed' : running ? 'running' : 'unknown';
    const cell: Cell = { id, agent, label: agentLabel(agent, i), st,
      took: at ? (st === 'running' ? nowMs : at.end) - at.start : agent.durationMs ?? null };
    const phase = agent.phaseTitle || '';
    const list = phases.get(phase);
    if (list) list.push(cell); else phases.set(phase, [cell]);
  });
  const live = new Set([...phases.values()].flat().filter((c) => c.st === 'running' && c.agent.agentId).slice(0, MAX_LIVE_CELLS).map((c) => c.id));
  return <div className="bgw-flow">{[...phases].map(([phase, cells]) => {
    const run = sharedRun(cells.map((c) => c.agent));
    return <section key={phase}>
      <h4>{phase || text.agents}<small>{cells.filter((c) => c.st !== 'running' && c.st !== 'unknown').length}/{cells.length}</small>{run && <AgentRunTag {...run} />}</h4>
      <div>{cells.map((c) => {
        const reads = provider === 'claude' && live.has(c.id);
        const said = c.st === 'running' ? '' : outcomeText(c.agent.outcome) || c.agent.resultPreview || '';
        return <button type="button" key={c.id} className={`bgw-cell ${c.st}`} onClick={(e) => { e.stopPropagation(); select(`${item.key}${SEP}${c.id}`); }}
          title={[c.label, c.agent.model, c.agent.effort].filter(Boolean).join(' · ')}>
          <span className="bgw-cell-h"><i aria-hidden /><b>{c.label}</b>{!run && <AgentRunTag model={c.agent.model} effort={c.agent.effort} />}{c.took != null && <time>{short(c.took)}</time>}</span>
          {reads && <AgentLine source={workflowSource(sessionId, t, c.agent.agentId!)} cwd={cwd} />}
          {said && <span className="bgw-cell-out">{said}</span>}
        </button>;
      })}</div>
    </section>;
  })}</div>;
}

export const workflowSource = (sessionId: string, t: BgTask, agentId: string) =>
  ({ sessionId, query: { task: t.taskId, agent: agentId }, identity: `${t.taskId}:${t.startedAt}:${agentId}` });

function WorkflowDetail({ item, nowMs, provider, sessionId, cwd, killing, onStop, resuming, onResume, agentsOf, timelineOf, wf, select }: DetailProps & { item: Item }) {
  const t = item.row!.t;
  const running = item.end == null;
  const agents = agentsOf(item);
  const tl = timelineOf(item);
  const done = workflowDone(agents, tl);
  const actions = running ? (provider !== 'codex'
    ? <StopButton pending={killing[t.taskId] === 'pending'} onStop={() => onStop(t.taskId)} />
    : <span className="tm-nostop" title={providerText.noPerItemStop(provider)}>no per-item stop</span>)
    : onResume && RESUMABLE.has(item.st)
      ? <button type="button" className="st-btn sm" disabled={resuming?.[t.taskId] === 'pending'}
        title={text.resumeHint} onClick={() => onResume(t.taskId)}>
        {resuming?.[t.taskId] === 'pending' ? text.resuming : text.resume}</button>
      : null;
  const resumeError = resuming?.[t.taskId] && resuming[t.taskId] !== 'pending' ? resuming[t.taskId] : null;
  return <section className="bgw-detail">
    <Head st={item.st} kind={`${text.workflow} · ${t.workflowName ?? ''}`} title={t.description || t.workflowName || t.taskId} actions={actions} />
    <Facts item={item} nowMs={nowMs} extra={<>
      {agents?.length ? <span><b>{done}/{agents.length}</b> {text.wfAgentsDone}</span> : null}
      {tl?.lastActivityAt != null && <span>{text.wfLastActivity} <b>{text.wfAgo(fmtDuration(Math.max(0, nowMs - tl.lastActivityAt), { seconds: false }))}</b></span>}
    </>} />
    {killing[t.taskId] && killing[t.taskId] !== 'pending' && <div className="tm-error">Could not stop it: {killing[t.taskId]}</div>}
    {resumeError && <div className="tm-error">Could not resume it: {resumeError}</div>}
    {tl && tl.phases.length > 1 && <div className="bgw-phases">{tl.phases.map((p) =>
      <div key={p.name} className={`bgw-phase ${p.status}`} style={{ flexGrow: p.size }}><i /><span><b>{p.name || '—'}</b> {p.size}</span></div>)}</div>}
    <WorkflowScreen item={item} agents={agents} timeline={tl} nowMs={nowMs} state={wf[item.key]} sessionId={sessionId} cwd={cwd}
      provider={provider} select={select} />
    {tl?.slow && <SlowAlert timeline={tl} nowMs={nowMs} />}
  </section>;
}

function WorkflowAgentDetail({ item, agentId, nowMs, provider, sessionId, vpsId, cwd, agentsOf, timelineOf }: DetailProps & { item: Item; agentId: string }) {
  const t = item.row!.t;
  const agents = agentsOf(item) ?? [];
  const index = agents.findIndex((a, i) => agentKey(a, i) === agentId);
  const agent = agents[index];
  if (!agent) return <section className="bgw-detail"><p className="bgw-note">{text.wfPickAgent}</p></section>;
  const timed: TimelineAgent | undefined = timelineOf(item)?.agents.find((a) => a.id === agentId);
  const st: FriseStatus = timed?.status ?? (item.end == null ? 'running' : 'unknown');
  const running = st === 'running';
  const label = agentLabel(agent, index);
  return <section className="bgw-detail">
    <Head st={st} kind={`${text.agent} · ${t.workflowName ?? ''}`} title={label} run={{ model: agent.model, effort: agent.effort }}
      actions={running ? <span className="tm-nostop" title={text.parentStop}>{text.noPerAgentStop}</span> : null} />
    <div className="bgw-facts">
      {agent.phaseTitle && <span>{text.phase.toLowerCase()} <b>{agent.phaseTitle}</b></span>}
      {timed && <span>{clock(timed.start)} → <b>{running ? text.wfNow : clock(timed.end)}</b></span>}
      {timed && <span>{running ? text.wfRunningFor : text.wfTook} <b>{short((running ? nowMs : timed.end) - timed.start)}</b></span>}
      {outcomeText(agent.outcome) && <span className="bgw-outcome">{outcomeText(agent.outcome)}</span>}
    </div>
    {provider === 'claude' && agent.agentId
      ? <BgAgentActivity key={`${t.taskId}:${agent.agentId}`} sessionId={sessionId} task={t.taskId} workflowAgent={agent.agentId}
        phase={agent.phaseTitle || undefined} running={running} identity={`${t.taskId}:${t.startedAt}:${agent.agentId}`} cwd={cwd} />
      : <BgTaskOutput key={`${t.taskId}:${agentId}`} sessionId={sessionId} vpsId={vpsId} cwd={cwd}
        workflowTask={provider === 'claude' && agent.label ? t.taskId : undefined} workflowLabel={agent.label || undefined}
        workflowPhase={agent.phaseTitle || undefined} identity={`${t.taskId}:${t.startedAt}:${agentId}`}
        preview={agent.resultPreview} running={running} />}
  </section>;
}

export default memo(BgDetail);
