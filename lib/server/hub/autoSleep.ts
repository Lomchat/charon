import 'server-only';
import { and, eq, inArray } from 'drizzle-orm';
import { db, agentSessions, sessionLogs, sessionScheduledResumes } from '@/lib/db';
import { AUTO_SLEEP_SETTING, autoSleepBlocker, autoSleepHours, scheduledTaskStillFires } from '@/lib/autoSleep';
import { getSetting } from '@/lib/server/hub/settings';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { runningSubSessionIds, setSessionStatusLocal } from '@/lib/server/agent/sessionOps';
import { visiblyFocusedSessionIds } from '@/lib/server/agent/eventConnections';
import { buildSessionSummaries } from '@/lib/server/sync/sessionSummaries';
import { markSummaryDirty } from '@/lib/server/sync/syncBus';
import { pruneStaleBgTasks, runningBgTasksFromDb } from './bgTaskState';
import { autoSleepState } from './autoSleepState';

// Auto-sleep (CLAUDE.md §14.137): every SWEEP_EVERY_MS the hub puts to sleep
// the sessions silent for longer than the `sessions.auto_sleep_hours` setting
// and doing nothing at all, through the agent's ATOMIC `sleep_session
// {only_if_idle}` (it refuses a session that just started a turn). The row
// then reads `sleeping` + `autoSleptAt`: every lifecycle path treats it as a
// paused session, only the display keeps it in the normal view ("dozing").
// No agent change: what the hub knows decides.

const SWEEP_EVERY_MS = 15 * 60_000;
/** After a hub start: browsers reconnect and refocus first. */
const FIRST_SWEEP_MS = 10 * 60_000;

function hasEntries(json: string | null): boolean {
  if (!json) return false;
  try { const v = JSON.parse(json); return Array.isArray(v) && v.length > 0; } catch { return false; }
}

/** One pass over the fleet. Sequential: a sleep costs the agent a teardown. */
export async function sweepAutoSleep(now = Date.now()): Promise<string[]> {
  const hours = autoSleepHours(getSetting(AUTO_SLEEP_SETTING));
  if (!hours) return [];
  const idleMs = hours * 3_600_000;
  const connected = new Set(listAgentClients().filter((c) => c.status === 'connected').map((c) => c.vps.id));
  if (!connected.size) return [];
  const rows = db.select().from(agentSessions).where(and(
    eq(agentSessions.archived, 0),
    eq(agentSessions.autoSleepExempt, 0),
    inArray(agentSessions.status, ['active', 'failed']),
  )).all().filter((r) => connected.has(r.vpsId));
  if (!rows.length) return [];
  const summaries = new Map(buildSessionSummaries(rows).map((s) => [s.id, s] as const));
  const resumes = new Set(db.select({ id: sessionScheduledResumes.sessionId }).from(sessionScheduledResumes)
    .where(and(inArray(sessionScheduledResumes.sessionId, rows.map((r) => r.id)),
      inArray(sessionScheduledResumes.status, ['scheduled', 'sending']))).all().map((r) => r.id));
  const onScreen = visiblyFocusedSessionIds();
  const slept: string[] = [];
  for (const row of rows) {
    const s = summaries.get(row.id);
    if (!s) continue;
    const blocker = autoSleepBlocker({
      status: s.liveStatus,
      unreadStop: !!row.unreadStop,
      exempt: !!row.autoSleepExempt,
      lastTouchMs: Math.max(s.lastActivityMs ?? 0, row.lastViewedMs ?? 0, row.createdAt * 1000),
      pendingBlocking: s.pendingBlocking,
      unreadInputs: hasEntries(row.heldInputsJson) || hasEntries(row.waitingInputsJson),
      scheduledTasks: (s.scheduledTasks?.tasks ?? []).filter((t) => scheduledTaskStillFires(t, now)).length,
      scheduledResume: resumes.has(row.id),
      onScreen: onScreen.has(row.id),
      backgroundWork: () => pruneStaleBgTasks(runningBgTasksFromDb(row.id), Math.floor(now / 1000))
        || runningSubSessionIds(row.id).length > 0,
    }, now, idleMs);
    if (blocker) continue;
    try {
      if (await autoSleepSession(row.id, row.vpsId)) slept.push(row.id);
    } catch (e) {
      console.warn(`[autoSleep] ${row.id}: not put to sleep`, (e as Error)?.message ?? e);
    }
  }
  if (slept.length) console.log(`[autoSleep] ${slept.length} idle session(s) dozing (${hours} h without activity)`);
  return slept;
}

/** Put ONE idle session to sleep. False when the agent found it busy. */
async function autoSleepSession(sessionId: string, vpsId: string): Promise<boolean> {
  const client = listAgentClients().find((c) => c.vps.id === vpsId);
  if (!client || client.status !== 'connected') return false;
  const S = autoSleepState();
  // The marker goes FIRST (inert while the row is not `sleeping`): a hub that
  // dies mid-RPC finds the agent's `sleeping` on reconnect and the row still
  // reads dozing, never a hidden manual pause.
  const at = Date.now();
  db.update(agentSessions).set({ autoSleptAt: at }).where(eq(agentSessions.id, sessionId)).run();
  const call = client.call<{ ok?: boolean; busy?: boolean }>('sleep_session', { session_id: sessionId, only_if_idle: true });
  S.inFlight.set(sessionId, call);
  try {
    const res = await call;
    if (res?.busy) {
      // A turn won the race: its `thinking` already cleared the marker, or this does.
      db.update(agentSessions).set({ autoSleptAt: null })
        .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.autoSleptAt, at))).run();
      return false;
    }
    // Durable intent like a manual sleep (§14.46): reconcile never resurrects it.
    db.update(agentSessions).set({ status: 'sleeping', autoSleptAt: at, sleepRequested: 1, resumePending: 0 })
      .where(eq(agentSessions.id, sessionId)).run();
    setSessionStatusLocal(sessionId, 'sleeping', { persist: false });
    // The agent's own `sleeping` may have come first: no status frame left
    // to carry `autoSleptAt` to the summary.
    markSummaryDirty(sessionId);
    try {
      db.insert(sessionLogs).values({ sessionId, level: 'info', event: 'auto_sleep', detail: null }).run();
    } catch {}
    return true;
  } finally {
    if (S.inFlight.get(sessionId) === call) S.inFlight.delete(sessionId);
  }
}

type SweepTimer = { timer: ReturnType<typeof setTimeout> | null; running: boolean };

export function armAutoSleep(): void {
  const g = globalThis as unknown as { __charonAutoSleepTimer?: SweepTimer };
  const state = (g.__charonAutoSleepTimer ??= { timer: null, running: false });
  if (state.timer) return;
  const tick = () => {
    state.timer = setTimeout(tick, SWEEP_EVERY_MS);
    state.timer.unref?.();
    if (state.running) return;
    state.running = true;
    sweepAutoSleep().catch((e) => console.warn('[autoSleep] sweep failed:', e))
      .finally(() => { state.running = false; });
  };
  state.timer = setTimeout(tick, FIRST_SWEEP_MS);
  state.timer.unref?.();
}
