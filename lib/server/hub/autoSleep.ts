import 'server-only';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db, agentSessions, sessionLogs, sessionMessages, sessionScheduledResumes } from '@/lib/db';
import {
  AUTO_SLEEP_SETTING, SUB_DELETE_SETTING, SUB_SLEEP_SETTING, autoSleepBlocker, autoSleepHours,
  scheduledTaskStillFires, subDeleteBlocker, subDeleteHours, subSleepHours, type AutoSleepFacts,
} from '@/lib/autoSleep';
import { getSetting } from '@/lib/server/hub/settings';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { deleteSession, runningSubSessionIds, setSessionStatusLocal } from '@/lib/server/agent/sessionOps';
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

type Row = typeof agentSessions.$inferSelect;

/** What the hub knows of each row's idleness; a row without a summary is absent. */
function idleFacts(rows: Row[], now: number): Map<string, AutoSleepFacts> {
  const summaries = new Map(buildSessionSummaries(rows).map((s) => [s.id, s] as const));
  const resumes = new Set(db.select({ id: sessionScheduledResumes.sessionId }).from(sessionScheduledResumes)
    .where(and(inArray(sessionScheduledResumes.sessionId, rows.map((r) => r.id)),
      inArray(sessionScheduledResumes.status, ['scheduled', 'sending']))).all().map((r) => r.id));
  const onScreen = visiblyFocusedSessionIds();
  const out = new Map<string, AutoSleepFacts>();
  for (const row of rows) {
    const s = summaries.get(row.id);
    if (!s) continue;
    out.set(row.id, {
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
    });
  }
  return out;
}

const connectedClients = () => listAgentClients().filter((c) => c.status === 'connected');

function userWroteIn(sessionId: string): boolean {
  return !!db.select({ id: sessionMessages.id }).from(sessionMessages)
    .where(and(eq(sessionMessages.sessionId, sessionId), eq(sessionMessages.role, 'user'))).limit(1).get();
}

/** One pass over the fleet. Sequential: a sleep costs the agent a teardown.
 *  A sub-session only its parent used sleeps sooner (`sub_sleep_hours`), where
 *  the agent wakes it on its parent's next message. */
export async function sweepAutoSleep(now = Date.now()): Promise<string[]> {
  const idleMs = autoSleepHours(getSetting(AUTO_SLEEP_SETTING)) * 3_600_000;
  const subIdleMs = subSleepHours(getSetting(SUB_SLEEP_SETTING)) * 3_600_000;
  if (!idleMs && !subIdleMs) return [];
  const clients = connectedClients();
  const connected = new Set(clients.map((c) => c.vps.id));
  const wakesSubs = new Set(clients.filter((c) => c.hello?.sub_wake).map((c) => c.vps.id));
  if (!connected.size) return [];
  const rows = db.select().from(agentSessions).where(and(
    eq(agentSessions.archived, 0),
    eq(agentSessions.autoSleepExempt, 0),
    inArray(agentSessions.status, ['active', 'failed']),
  )).all().filter((r) => connected.has(r.vpsId));
  if (!rows.length) return [];
  const facts = idleFacts(rows, now);
  const slept: string[] = [];
  for (const row of rows) {
    const f = facts.get(row.id);
    if (!f) continue;
    const idle = (ms: number) => ms > 0 && autoSleepBlocker(f, now, ms) === null;
    if (!idle(idleMs) && !(row.parentSessionId && wakesSubs.has(row.vpsId) && idle(subIdleMs)
      && !userWroteIn(row.id))) continue;
    try {
      if (await autoSleepSession(row.id, row.vpsId)) slept.push(row.id);
    } catch (e) {
      console.warn(`[autoSleep] ${row.id}: not put to sleep`, (e as Error)?.message ?? e);
    }
  }
  if (slept.length) console.log(`[autoSleep] ${slept.length} idle session(s) dozing`);
  return slept;
}

/** Deletes the sub-sessions that answered and were left alone since: the
 *  parent has the answer, like a native sub-agent's (§14.137). The provider's
 *  own transcript stays on the machine. */
export async function sweepFinishedSubSessions(now = Date.now()): Promise<string[]> {
  const hours = subDeleteHours(getSetting(SUB_DELETE_SETTING));
  if (!hours) return [];
  const connected = new Set(connectedClients().map((c) => c.vps.id));
  if (!connected.size) return [];
  // Newest first: a child is younger than its parent, which may then follow.
  const rows = db.select().from(agentSessions).where(and(
    isNotNull(agentSessions.parentSessionId),
    eq(agentSessions.archived, 0),
    inArray(agentSessions.status, ['active', 'failed', 'sleeping']),
  )).orderBy(desc(agentSessions.createdAt)).all().filter((r) => connected.has(r.vpsId));
  if (!rows.length) return [];
  const facts = idleFacts(rows, now);
  const deleted: string[] = [];
  for (const row of rows) {
    const f = facts.get(row.id);
    if (!f || subDeleteBlocker({
      ...f,
      dozing: f.status === 'sleeping' && row.autoSleptAt != null,
      hasChildren: !!db.select({ id: agentSessions.id }).from(agentSessions)
        .where(eq(agentSessions.parentSessionId, row.id)).limit(1).get(),
      userWrote: () => userWroteIn(row.id),
    }, now, hours * 3_600_000)) continue;
    try {
      // Asleep first, atomically: a message its parent just sent wins.
      if (f.status !== 'sleeping' && !(await autoSleepSession(row.id, row.vpsId))) continue;
      if (visiblyFocusedSessionIds().has(row.id)) continue;
      if ((await deleteSession(row.id)).deleted) deleted.push(row.handle ?? row.id);
    } catch (e) {
      console.warn(`[sub-sessions] ${row.id}: not deleted`, (e as Error)?.message ?? e);
    }
  }
  if (deleted.length) console.log(`[sub-sessions] deleted after ${hours} h idle: ${deleted.join(', ')}`);
  return deleted;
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
    sweepFinishedSubSessions().catch((e) => console.warn('[sub-sessions] sweep failed:', e))
      .then(() => sweepAutoSleep()).catch((e) => console.warn('[autoSleep] sweep failed:', e))
      .finally(() => { state.running = false; });
  };
  state.timer = setTimeout(tick, FIRST_SWEEP_MS);
  state.timer.unref?.();
}
