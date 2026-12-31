// Per-session BACKGROUND TASK registry (Bash run_in_background / background
// subagents launched by the Claude CLI on the VPS).
//
// Source of truth: the agent's `bg_task` events (agent >= 0.13.0), normalized
// from the SDK's first-class TaskStartedMessage / TaskUpdatedMessage /
// TaskNotificationMessage. They are persisted as role='event' rows
// ({type:'bg_task'}) so the registry can be rebuilt from history
// (sessionRebuild) and patched live from the SSE (useSessionStream) —
// the SAME reducer below serves both paths, mirroring the toolCalls pairing
// pattern (CLAUDE.md §14.39: change the live path ⇒ change the rebuild path;
// here they share the code instead).
//
// The launching `tool_use` (Bash, input.run_in_background) is correlated via
// tool_use_id to recover the actual COMMAND string (TaskStartedMessage only
// carries a human description). The tool_use arrives just before the
// 'started' event in stream order, so candidates are registered by the time
// they're consumed.

import type {
  BgStopCause,
  SessionBackgroundTask,
  SessionBackgroundTaskAgent,
  SessionBackgroundTaskStatus,
} from '@/lib/types/api';

// Keep the short UI vocabulary while the public API owns the wire shape.
export type BgTaskStatus = SessionBackgroundTaskStatus;
export type BgTask = SessionBackgroundTask;
export type BgAgent = SessionBackgroundTaskAgent;
export type BgTaskUsage = NonNullable<SessionBackgroundTask['usage']>;

// Wire/persisted shape (WorkerEvent 'bg_task' / role='event' row payload).
export type BgTaskEventLike = {
  kind: 'started' | 'updated' | 'finished';
  taskId: string;
  description?: string;
  toolUseId?: string;
  taskType?: string;
  status?: string;
  outputFile?: string;
  summary?: string;
  workflowName?: string;
  /** The SDK's own terminal verdict (agent >= 0.36.0). See eventIsTerminal. */
  terminal?: boolean;
  /** A command a SUB-AGENT runs itself (agent >= 0.98.3; see bgWorkItems). */
  ownedBySubagent?: boolean;
  /** The CLI stopped it itself (agent >= 0.134.0): its background time limit;
   *  how a sub-agent's run ended (agent >= 0.169.0). */
  stopCause?: BgStopCause;
  /** On `updated`: a sub-agent between passes, waiting for its own agents. */
  waiting?: boolean;
};

const STOP_CAUSES: ReadonlySet<string> = new Set<BgStopCause>(['time_limit', 'turn_limit', 'api_error', 'no_report']);
export function isBgStopCause(v: unknown): v is BgStopCause {
  return typeof v === 'string' && STOP_CAUSES.has(v);
}

// Transient bg_task_progress payload (broadcast-only; never persisted).
export type BgTaskProgressEventLike = {
  taskId: string;
  description?: string;
  lastToolName?: string;
  workflowName?: string;
  usage?: { tokens?: number | null; tool_uses?: number | null; duration_ms?: number | null };
  agents?: Array<{
    index?: number | null; label?: string | null; state?: string | null;
    model?: string | null; phaseTitle?: string | null; tokens?: number | null;
    toolCalls?: number | null; durationMs?: number | null; resultPreview?: string | null;
  }>;
  phases?: Array<{ index?: number | null; title?: string | null }>;
};

// Launch candidates: Bash tool_use with run_in_background, keyed by the SDK
// tool_use id, consumed by the matching 'started' event.
export type BgLaunchCandidate = { command: string | null; description: string | null };

// Codex has no per-task `stop_task`. A sub-agent stops by its own thread
// (`stop_bg_task`); a background command IS a row of the app-server's
// background-terminal registry, reconciled agent-side into the common bg_task
// lifecycle (§14.95) under this prefix. So its task id CARRIES the process id,
// which is exactly what `stop_background_terminal` takes — the one bridge
// between the two vocabularies, hence one definition shared by the bar (dedup
// vs the live registry) and by the hub's kill routing.
export const CODEX_TERMINAL_TASK_PREFIX = 'codex-terminal:';

/** The Codex process id inside a reconciled bg task id, or null when this row
 *  is not a background terminal (a sub-agent, say). */
export function codexTerminalProcessId(taskId: string): string | null {
  if (!taskId.startsWith(CODEX_TERMINAL_TASK_PREFIX)) return null;
  return taskId.slice(CODEX_TERMINAL_TASK_PREFIX.length) || null;
}

// The SDK's own vocabulary spans TWO lifecycles that must be read the same
// way: `task_notification` reports completed|failed|stopped, `task_updated`
// reports pending|running|paused|completed|failed|killed (the CLI maps killed
// → stopped only on the notification). Terminal-ness is therefore a matter of
// the WORD, not of which message carried it — the SDK documents that a
// terminal state can arrive on either, and that a task stopped via stop_task
// reports `killed` on task_updated with the notification suppressed. Hence
// `stop` sits in the killed branch: without it the kill button would look
// like a no-op forever.
function normStatus(raw: string | undefined, fallback: BgTaskStatus): BgTaskStatus {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('kill') || s.includes('stop') || s.includes('cancel') || s.includes('abort')) return 'killed';
  if (s.includes('fail') || s.includes('error') || s.includes('timeout')) return 'failed';
  if (s.includes('complet') || s.includes('success') || s.includes('done')) return 'completed';
  if (s.includes('run') || s.includes('start') || s.includes('pending')) return 'running';
  return fallback;
}

const TERMINAL: ReadonlySet<BgTaskStatus> = new Set(['completed', 'failed', 'killed']);

/** THE terminal-word oracle, shared with the server reducer
 *  (`lib/server/hub/bgTaskState.ts § isBgTaskDone`) so the two cannot
 *  drift. They used to keep separate lists and disagreed on `error`/`timeout`:
 *  the client ended the task while the hub kept the session pinned violet
 *  `background` forever — and on `stop`, the mirror image. One list, one
 *  answer, because that answer decides both what the bar shows AND whether a
 *  VPS may be restarted from under a running task. */
export function isTerminalBgStatus(raw: unknown): boolean {
  return TERMINAL.has(normStatus(typeof raw === 'string' ? raw : undefined, 'running'));
}

/** Terminal-ness of ONE event, preferring the SDK's own verdict.
 *
 *  agent >= 0.36.0 stamps `terminal` on the wire, read from the SDK's exported
 *  `TERMINAL_TASK_STATUSES`. That is the real oracle; the word list below is a
 *  reimplementation of it and only exists for older agents on the fleet. When
 *  the flag is present it WINS — including when it disagrees with us, which is
 *  the entire point (a status word we never anticipated is exactly the case
 *  that wedged the bar). `fallback` is the already-normalised status. */
export function eventIsTerminal(
  ev: { terminal?: boolean },
  fallback: BgTaskStatus,
): boolean {
  if (typeof ev.terminal === 'boolean') return ev.terminal;
  return TERMINAL.has(fallback);
}

/** A "running" task older than this is no longer believed: a lost terminal
 *  event would otherwise wedge the bar (and the session) forever. Shared with
 *  the server prune — the cap used to exist ONLY server-side, so past 24h the
 *  hub had quietly buried the task (session green, auto-update unblocked)
 *  while the bar still counted up "running for 30h12m" on nothing. */
export const BG_TASK_MAX_AGE_S = 24 * 60 * 60;

/** Display status: a running task past the age cap reads as `stale`, i.e.
 *  "unknown (session restarted)", never as live work. Derived at render time
 *  rather than written into the map, because nothing re-runs the reducer just
 *  because time passed. */
export function effectiveBgStatus(t: BgTask, nowS: number): BgTaskStatus {
  if (t.status === 'running' && nowS - t.startedAt >= BG_TASK_MAX_AGE_S) return 'stale';
  return t.status;
}

/** Apply one bg_task event to the registry (mutates `map`). Returns true if
 *  anything changed — callers use it to decide whether to refresh state. */
export function applyBgTaskEvent(
  map: Map<string, BgTask>,
  ev: BgTaskEventLike,
  at: number,
  launchCandidates?: Map<string, BgLaunchCandidate>,
): boolean {
  if (!ev || !ev.taskId) return false;
  let t = map.get(ev.taskId);
  const launchedBy = t?.toolUseId ?? null;
  if (!t) {
    // 'updated'/'finished' for a task whose 'started' we never saw (history
    // truncated by pagination) still materializes an entry — better a
    // command-less row than a silent drop.
    t = {
      taskId: ev.taskId,
      description: ev.description ?? null,
      command: null,
      toolUseId: ev.toolUseId ?? null,
      taskType: ev.taskType ?? null,
      status: 'running',
      startedAt: at,
      endedAt: null,
      outputFile: ev.outputFile ?? null,
      summary: null,
      workflowName: ev.workflowName ?? null,
      usage: null,
      lastToolName: null,
      agents: null,
    };
    map.set(ev.taskId, t);
  }
  if (ev.description) t.description = ev.description;
  if (ev.ownedBySubagent === true) t.ownedBySubagent = true;
  // The launcher is the tool_use of the latest `started`; later events only
  // fill it in, so the relaunch test below compares against the right run.
  if (ev.toolUseId && (ev.kind === 'started' || !t.toolUseId)) t.toolUseId = ev.toolUseId;
  if (ev.taskType) t.taskType = ev.taskType;
  if (ev.workflowName) t.workflowName = ev.workflowName;
  if (ev.outputFile) t.outputFile = ev.outputFile;
  if (ev.summary) t.summary = ev.summary;
  if (ev.stopCause) t.stopCause = ev.stopCause;
  if (t.toolUseId && !t.command && launchCandidates) {
    const cand = launchCandidates.get(t.toolUseId);
    if (cand) {
      t.command = cand.command;
      if (!t.description && cand.description) t.description = cand.description;
    }
  }
  // Between two passes a sub-agent waits for its own agents (CLI ≥ 2.1.333):
  // its next started or notification, or a terminal update, ends the wait.
  if (ev.kind !== 'updated' || ev.waiting === true || isTerminalBgStatus(ev.status) || ev.terminal === true) {
    if (ev.kind === 'updated' && ev.waiting === true) t.waiting = true;
    else delete t.waiting;
  }
  if (ev.kind === 'finished') {
    t.status = normStatus(ev.status, 'completed');
    if (!TERMINAL.has(t.status)) t.status = 'completed';
    t.endedAt = at;
  } else if (ev.kind === 'updated') {
    let next = normStatus(ev.status, t.status);
    // Metadata-only Codex activity must not resurrect a finished child.
    // The native terminal flag also controls the DISPLAY status, not merely
    // endedAt; otherwise the hub and bar disagree on unknown SDK words.
    if (typeof ev.terminal === 'boolean') {
      if (ev.terminal && !TERMINAL.has(next)) next = 'completed';
      if (!ev.terminal && TERMINAL.has(next)) next = 'running';
    }
    if (TERMINAL.has(next) && !TERMINAL.has(t.status)) t.endedAt = at;
    if (next === 'running' && TERMINAL.has(t.status)) {
      t.startedAt = at;
      t.endedAt = null;
    }
    t.status = next;
  } else if (ev.kind === 'started') {
    // A Claude sub-agent resumed by SendMessage re-announces the SAME taskId,
    // launched by a NEW tool_use: that is a new run. The same launcher again is
    // a duplicate or late `started`, which must not resurrect a finished task.
    const relaunched = TERMINAL.has(t.status) && !!ev.toolUseId
      && launchedBy != null && ev.toolUseId !== launchedBy;
    if (relaunched) {
      t.status = 'running';
      t.endedAt = null;
      t.summary = null;
      t.stopCause = null;
      t.usage = null;
      t.lastToolName = null;
      t.agents = null;
    } else if (!TERMINAL.has(t.status)) t.status = 'running';
    t.startedAt = at;
  }
  return true;
}

/** Apply one TRANSIENT bg_task_progress event: live usage + (for a Workflow
 *  run) the per-sub-agent fan-out. Never touches status (progress must not
 *  resurrect a terminal task); materializes a running entry if the 'started'
 *  was missed. Returns true if anything changed. */
export function applyBgTaskProgress(
  map: Map<string, BgTask>,
  ev: BgTaskProgressEventLike,
  at: number,
): boolean {
  if (!ev || !ev.taskId) return false;
  let t = map.get(ev.taskId);
  if (!t) {
    t = {
      taskId: ev.taskId, description: ev.description ?? null, command: null,
      toolUseId: null, taskType: null, status: 'running', startedAt: at,
      endedAt: null, outputFile: null, summary: null,
      workflowName: ev.workflowName ?? null, usage: null, lastToolName: null, agents: null,
    };
    map.set(ev.taskId, t);
  }
  if (ev.description) t.description = ev.description;
  if (ev.workflowName) t.workflowName = ev.workflowName;
  if (ev.lastToolName) t.lastToolName = ev.lastToolName;
  if (ev.usage) {
    t.usage = {
      tokens: ev.usage.tokens ?? null,
      toolUses: ev.usage.tool_uses ?? null,
      durationMs: ev.usage.duration_ms ?? null,
    };
  }
  if (Array.isArray(ev.agents)) {
    t.agents = ev.agents.map((a) => ({
      index: a.index ?? null, label: a.label ?? null, state: a.state ?? null,
      model: a.model ?? null, phaseTitle: a.phaseTitle ?? null, tokens: a.tokens ?? null,
      toolCalls: a.toolCalls ?? null, durationMs: a.durationMs ?? null,
      resultPreview: a.resultPreview ?? null,
    }));
  }
  return true;
}

/** The CLI process died or restarted (session sleeping/error): its background
 *  children are gone with it — running tasks can never notify again. */
export function markRunningBgTasksStale(map: Map<string, BgTask>): boolean {
  let changed = false;
  const now = Math.floor(Date.now() / 1000);
  for (const t of map.values()) {
    if (t.status === 'running') {
      t.status = 'stale';
      t.endedAt = t.endedAt ?? now;
      changed = true;
    }
  }
  return changed;
}

/** Stable display order: running first (oldest first — longest-running on
 *  top), then ended ones newest first. Returns a NEW array (React state). */
export function bgTasksToArray(map: Map<string, BgTask>): BgTask[] {
  const arr = Array.from(map.values(), (t) => ({ ...t }));
  arr.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1;
    const br = b.status === 'running' ? 0 : 1;
    if (ar !== br) return ar - br;
    return ar === 0 ? a.startedAt - b.startedAt : (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
  });
  return arr;
}

/** Reconcile the paginated chat rebuild with the server's full-history active
 * snapshot. Recent completed rows stay visible for the normal completion
 * grace, but the server alone decides which tasks are still running. */
export function reconcileAuthoritativeBgTasks(
  rebuilt: BgTask[],
  authoritative: BgTask[] | undefined,
): BgTask[] {
  if (!Array.isArray(authoritative)) return rebuilt;

  const next = new Map<string, BgTask>();
  const localById = new Map(rebuilt.map((task) => [task.taskId, task] as const));
  for (const task of rebuilt) {
    // A running row absent from the full-history snapshot is incomplete
    // pagination, a terminal event we did not load, or an aged-out task. In
    // every case it must not be presented as live work.
    if (task.status !== 'running') next.set(task.taskId, { ...task });
  }
  for (const task of authoritative) {
    const local = localById.get(task.taskId);
    next.set(task.taskId, {
      ...(local ?? task),
      ...task,
      // The compact server projection has lifecycle metadata but deliberately
      // does not scan every tool_use just to recover a command. Keep richer
      // fields already present in the visible window/live progress stream.
      description: task.description ?? local?.description ?? null,
      command: task.command ?? local?.command ?? null,
      outputFile: task.outputFile ?? local?.outputFile ?? null,
      workflowName: task.workflowName ?? local?.workflowName ?? null,
      usage: task.usage ?? local?.usage ?? null,
      lastToolName: task.lastToolName ?? local?.lastToolName ?? null,
      agents: task.agents ?? local?.agents ?? null,
      status: 'running',
      endedAt: null,
    });
  }
  return bgTasksToArray(next);
}

/** The registry a root window answer leaves the view with. The server's
 * full-history active set when it gave one (reconcileAuthoritativeBgTasks).
 * While that registry still warms (`backgroundTasksPending`): the window's
 * rebuild, plus the RUNNING tasks this view already holds that the window does
 * not mention — a task launched before the window is invisible to it (§14.91)
 * — until the warm set arrives (`bg_tasks_snapshot`). An older hub's answer
 * (neither field): the rebuild. */
export function bgTasksAfterWindowAnswer(
  rebuilt: BgTask[],
  answer: { backgroundTasks?: BgTask[]; backgroundTasksPending?: boolean },
  held: Iterable<BgTask>,
): BgTask[] {
  if (Array.isArray(answer.backgroundTasks) || !answer.backgroundTasksPending) {
    return reconcileAuthoritativeBgTasks(rebuilt, answer.backgroundTasks);
  }
  const next = new Map<string, BgTask>(rebuilt.map((task) => [task.taskId, { ...task }]));
  for (const task of held) {
    if (task.status === 'running' && !next.has(task.taskId)) next.set(task.taskId, { ...task });
  }
  return bgTasksToArray(next);
}

/** Task kinds that run tools of their own, hence can own a sub-agent's command. */
export const BG_OWNER_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'local_workflow', 'in_process_teammate']);

/** THE rule for what counts as background WORK (composer bar, its modal, the
 *  sidebar count, the "still running" notice — `bgTaskState § bgWorkCount`).
 *  A command a SUB-AGENT runs (`ownedBySubagent`) is a STEP of its owner, whose
 *  transcript shows it: a busy workflow reports one per tool call, thousands per
 *  session. An ended step is dropped; a running one too while an owner runs
 *  (the owner stands for it). An orphan still running is real work nothing else
 *  shows, so it stays. */
export function bgWorkItems<V extends { t: Pick<BgTask, 'taskType' | 'ownedBySubagent'>; status: BgTaskStatus }>(view: V[]): V[] {
  const ownerRunning = view.some((v) => v.status === 'running' && BG_OWNER_TASK_TYPES.has(v.t.taskType ?? ''));
  return view.filter((v) => !v.t.ownedBySubagent || (v.status === 'running' && !ownerRunning));
}

/** A background SHELL command: no sub-agents and no tokens; its command line
 *  and output file are the whole story. */
export function isBgCommandTask(t: Pick<BgTask, 'taskType'>): boolean {
  return t.taskType === 'local_bash';
}

/** The native sub-agent a task IS, readable while it runs (§14.91): a Claude
 *  `local_agent` task id names its transcript `subagents/agent-<taskId>.jsonl`;
 *  a Codex sub-agent/collab task id is its thread id. Null for every other task. */
export function bgTaskOwnAgent(t: Pick<BgTask, 'taskType' | 'taskId'>, provider: string): string | null {
  if (provider === 'claude') return t.taskType === 'local_agent' && /^[A-Za-z0-9_-]+$/.test(t.taskId) ? t.taskId : null;
  if (provider === 'codex') return (t.taskType === 'codex_subagent' || t.taskType === 'codex_collab')
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t.taskId) ? t.taskId : null;
  // An ACP sub-agent's task id is its conversation id (agent-paged).
  if (provider === 'antigravity' || provider === 'grok') return t.taskType === `${provider}_subagent`
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t.taskId) ? t.taskId : null;
  return null;
}

/** True when the tool_use can launch a background command: its command line is
 *  kept for the 'started' event that names it. Any Bash call: one sent without
 *  `run_in_background` becomes a task too, once it lasts. */
export function isBgLaunchToolUse(name: string | undefined, input: any): boolean {
  return name === 'Bash' && typeof input?.command === 'string';
}
/** Candidates kept by a live view: `started` follows its call closely. */
export const MAX_BG_LAUNCHES = 200;
