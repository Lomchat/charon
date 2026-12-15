import 'server-only';
import { eq, isNotNull } from 'drizzle-orm';
import { db, agentSessions } from '@/lib/db';
import { forkPending, parseForkJob, type ForkJob } from '@/lib/forkJob';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import {
  emitGlobalTranscriptReset, getOrCreateStream, resumeSession, setSessionStatusLocal,
} from '@/lib/server/agent/sessionOps';
import { invalidateSessionRowCaches } from '@/lib/server/agent/sessionRowCache';
import { forgetFirstUserMessage } from '@/lib/server/sync/sessionSummaries';
import { markSummaryDirty } from '@/lib/server/sync/syncBus';
import { runForkTransport } from './forkTransports';
import { copyTranscript, reserveCopyBlock } from './transcriptCopy';

// The work behind a fork (§14.94). The route creates the branch and answers;
// this makes it real: the native fork (seconds on a big transcript, a wake-up
// or an injection on top for Codex) and, beside it, the copy of the visible
// rows (transcriptCopy.ts). `agent_sessions.fork_job` is the durable state:
//   running → the branch can talk: copying → (rows all there) NULL
//   running → failed → (retry = resume) running
// Until it can talk, its sends are held (SessionStream.forkHold) and
// `resumeSession` waits for the job instead of starting an empty session.

class BranchGone extends Error { constructor() { super('the branch was deleted'); } }

type JobsState = { live: Map<string, Promise<void>>; copies: Map<string, { tail: Promise<void> }> };
const g = globalThis as typeof globalThis & { __charonForkJobs?: JobsState };
const state = (): JobsState => g.__charonForkJobs ??= { live: new Map(), copies: new Map() };

const readRow = (id: string) => db.select().from(agentSessions).where(eq(agentSessions.id, id)).get();

function branch(id: string): { row: typeof agentSessions.$inferSelect; job: ForkJob } {
  const row = readRow(id);
  const job = parseForkJob(row?.forkJobJson);
  if (!row || !job) throw new BranchGone();
  return { row, job };
}

function save(id: string, job: ForkJob | null): void {
  db.update(agentSessions).set({ forkJobJson: job ? JSON.stringify(job) : null }).where(eq(agentSessions.id, id)).run();
  markSummaryDirty(id);
}

/** A copy is still reading or writing rows of this branch. */
export function isForkCopying(id: string): boolean {
  return state().copies.has(id);
}

/** The visible rows, newest first. `tail`: those the first window shows. */
export function startForkCopy(id: string): { tail: Promise<void> } {
  const { copies } = state();
  const running = copies.get(id);
  if (running) return running;
  const { row, job } = branch(id);
  if (!job.topId) {
    job.topId = reserveCopyBlock(job.sourceId, job.boundId, id, JSON.stringify({
      type: 'fork_point', fromId: job.sourceId, fromName: job.sourceName, targetKind: row.kind,
      ...(job.cutoffId != null ? { partial: true } : {}),
    }));
    save(id, job);
  }
  const { tail, done } = copyTranscript({ from: job.sourceId, to: id, boundId: job.boundId, topId: job.topId });
  const copy = { tail };
  copies.set(id, copy);
  void done.then(() => true, (e: Error) => {
    // What is there stays usable, and the next boot takes it up where it stopped.
    console.warn(`[fork] ${id}: history copy stopped: ${e.message}`);
    return false;
  }).then((complete) => {
    copies.delete(id);
    const now = parseForkJob(readRow(id)?.forkJobJson);
    if (!now) return;
    // Rows arrived BELOW the ids these folds had passed.
    invalidateSessionRowCaches(id);
    forgetFirstUserMessage(id);
    if (complete) save(id, now.state === 'copying' ? null : { ...now, copied: true });
    emitGlobalTranscriptReset(id, 'fork');
  });
  return copy;
}

/** Runs the job, or joins it: resolves once the branch can talk. */
export function completeFork(id: string): Promise<void> {
  const { live } = state();
  const running = live.get(id);
  if (running) return running;
  const job = run(id).finally(() => { live.delete(id); });
  live.set(id, job);
  return job;
}

async function run(id: string): Promise<void> {
  const vpsId = readRow(id)?.vpsId;
  try {
    const first = branch(id);
    if (!forkPending(first.job)) return;
    if (first.job.state === 'failed') {
      const { error: _error, ...again } = first.job;
      save(id, { ...again, state: 'running', attempt: (first.job.attempt ?? 0) + 1 });
    }
    if (!first.job.copied) startForkCopy(id);
    const source = readRow(first.job.sourceId);
    if (!source) throw new Error('the source session was deleted');

    const made = await runForkTransport({ source, ...branch(id) });
    const { row, job } = branch(id);
    const stream = getOrCreateStream(id);
    if (!stream) throw new BranchGone();
    if (made.nativeId) {
      db.update(agentSessions).set({ nativeSessionId: made.nativeId }).where(eq(agentSessions.id, id)).run();
      stream.nativeSessionId = made.nativeId;
    }
    save(id, job.copied ? null : { ...job, state: 'copying' });
    if (!made.started) {
      // Paused meanwhile: it stays asleep, its history ready.
      if (row.sleepRequested) { stream.endForkHold(made.firstMessage, false); return; }
      // The fork itself worked: a start that fails leaves an ordinary
      // sleeping session, and what was sent is retried (§14.125).
      await resumeSession(id).catch((e: Error) => {
        console.warn(`[fork] ${id}: made, not started: ${e.message}`);
        if (readRow(id)) setSessionStatusLocal(id, 'sleeping');
      });
    }
    if (!readRow(id)) throw new BranchGone();
    stream.endForkHold(made.firstMessage);
  } catch (e) {
    const row = readRow(id);
    if (!row) {
      // Deleted under the job: whatever it started on the box goes too.
      if (vpsId) void getAgentClientForVpsId(vpsId).call('kill_session', { session_id: id }).catch(() => {});
      return;
    }
    const error = (e as Error)?.message ?? String(e);
    console.warn(`[fork] ${id} (${row.kind}): ${error.slice(0, 300)}`);
    const job = parseForkJob(row.forkJobJson);
    if (job) save(id, { ...job, state: 'failed', error: error.slice(0, 300) });
    // Red and unread: the user is likely elsewhere by now.
    db.update(agentSessions).set({ unreadStop: 1 }).where(eq(agentSessions.id, id)).run();
    setSessionStatusLocal(id, 'error');
    throw e;
  }
}

/** The user asks a branch that stopped (or was paused) while being made to go
 *  on: true = it is on its way, nothing to wait for. */
export function retryFork(id: string): boolean {
  const row = readRow(id);
  if (!row || !forkPending(parseForkJob(row.forkJobJson))) return false;
  db.update(agentSessions).set({ sleepRequested: 0, unreadStop: 0 }).where(eq(agentSessions.id, id)).run();
  setSessionStatusLocal(id, 'starting');
  completeFork(id).catch(() => { /* the branch says why */ });
  return true;
}

/** Boot: the copies a restart cut short. (A branch that cannot talk yet is
 *  `starting`: the boot's own resume takes its job up, `resumeSession`.) */
export function resumeForkCopies(): number {
  const rows = db.select({ id: agentSessions.id, job: agentSessions.forkJobJson }).from(agentSessions)
    .where(isNotNull(agentSessions.forkJobJson)).all();
  let n = 0;
  for (const r of rows) {
    const job = parseForkJob(r.job);
    if (!job || job.copied) continue;
    startForkCopy(r.id);
    n++;
  }
  return n;
}
