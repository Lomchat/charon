import 'server-only';
import { seedInitialData } from '@/lib/server/seed';
import { startLoopLagMonitor } from '@/lib/server/perf/loopLag';
import { warmSessionFoldsAtBoot } from '@/lib/server/hub/sessionFoldWarmup';
import { startWalCheckpointer } from '@/lib/db/walCheckpointer';
import { resumeForkCopies } from '@/lib/server/hub/forkJobs';
import { resumeMessagePurges } from '@/lib/server/hub/messagePurge';

// Process boot, BEFORE the first request (§14.45): the agents connect and
// reconcile now, not when a browser first loads a page — a tab that survives
// a restart only reconnects its SSE, and push/Telegram must work with no tab.
// seedInitialData is idempotent; GET /api/events calls it too.
export function bootHub(): void {
  // WAL checkpoints (and their fsyncs) leave the event loop before the boot's
  // own writes start.
  try {
    startWalCheckpointer();
  } catch (e) {
    console.error('[charon] boot: wal checkpointer failed', e);
  }
  try {
    seedInitialData();
    console.log('[charon] agents armed at boot (seedInitialData)');
  } catch (e) {
    console.error('[charon] boot: seed failed', e);
  }
  // `[eventloop]` journal lines, GET /api/perf. Its own try: a failed seed
  // still gets it.
  try {
    startLoopLagMonitor();
  } catch (e) {
    console.error('[charon] boot: loop lag monitor failed', e);
  }
  // Cold folds paced in the background, not inside the first requests.
  try {
    warmSessionFoldsAtBoot();
  } catch (e) {
    console.error('[charon] boot: fold warm-up failed', e);
  }
  // Forks whose history was still being copied: before the purges, a copy
  // reads its source's rows even once that source is deleted.
  try {
    const n = resumeForkCopies();
    if (n) console.log(`[charon] boot: ${n} fork(s) still copying their history`);
  } catch (e) {
    console.error('[charon] boot: fork copies failed', e);
  }
  // Deleted sessions' messages a restart left behind, in slices.
  try {
    const n = resumeMessagePurges();
    if (n) console.log(`[charon] boot: purging the messages of ${n} deleted session(s)`);
  } catch (e) {
    console.error('[charon] boot: message purge failed', e);
  }
}
