/**
 * A fork still being made (§14.94).
 *
 * A branch is a session at once: its row, its newest history and its composer
 * are there when the fork is asked, while the native transcript is copied and
 * the visible one follows. What is sent meanwhile is held (§14.125).
 * Durable (`agent_sessions.fork_job`): a hub restart picks it up again.
 */

export type ForkJob = {
  sourceId: string;
  sourceName: string | null;
  /** running = no native session yet: nothing may start or resume it but the
   *  job. copying = it works; older rows still arrive. failed = `running` that
   *  stopped, waiting for a retry. */
  state: 'running' | 'copying' | 'failed';
  error?: string;
  /** Newest source row that belongs to the branch (pinned at the fork: the
   *  source may go on). */
  boundId: number;
  /** The newest copied row's id here: the block below it was reserved, so ids
   *  keep the conversation's order though the newest rows are copied first. */
  topId: number;
  copied?: boolean;
  /** The visible cut, when the branch ends before the source does. */
  cutoffId: number | null;
  /** The provider's own anchor for that cut, when it is known. */
  anchor?: string;
  /** Codex: the cut row's time, resolved to a native turn on the agent. */
  beforeTs?: number;
  /** The branch runs on another account than its source (Codex: no native path). */
  otherAccount?: boolean;
  /** A handoff's request, part of its first message. */
  prompt?: string;
  /** Retries so far (names the handoff files). */
  attempt?: number;
};

/** What a browser sees (`fork` on a session row). */
export type ForkInfo = { state: 'running' | 'failed'; from: string | null; error?: string };

export function parseForkJob(raw: unknown): ForkJob | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const v = JSON.parse(raw) as ForkJob;
    return v && typeof v === 'object' && typeof v.sourceId === 'string' ? v : null;
  } catch { return null; }
}

/** The branch has no native session yet: sends are held, nothing else may
 *  resume it (it would start an EMPTY conversation). */
export function forkPending(job: ForkJob | null): boolean {
  return job !== null && job.state !== 'copying';
}

export function publicFork(raw: unknown): ForkInfo | null {
  const job = parseForkJob(raw);
  if (!job || job.state === 'copying') return null;
  return { state: job.state, from: job.sourceName, ...(job.error ? { error: job.error } : {}) };
}
