import 'server-only';
import { eq } from 'drizzle-orm';
import { db, agentSessions } from '@/lib/db';

// What both the auto-sleep sweep (autoSleep.ts) and the send path
// (sessionOps `_deliverInput`) read, without importing each other (§14.137).
// ONE process-wide object (§14.106).

type AutoSleepState = {
  /** Sessions whose auto-sleep RPC is in flight: a send arriving meanwhile
   *  waits for it, then wakes the session. */
  inFlight: Map<string, Promise<unknown>>;
  /** Last `lastViewedMs` write per session (hub ms): views are throttled. */
  viewedWrite: Map<string, number>;
};

export function autoSleepState(): AutoSleepState {
  const g = globalThis as unknown as { __charonAutoSleep?: AutoSleepState };
  return g.__charonAutoSleep ??= { inFlight: new Map(), viewedWrite: new Map() };
}

/** The session dozes (asleep through auto-sleep) or is being put to sleep by
 *  it right now — a message to it must wake it first. Waits for an in-flight
 *  auto-sleep to settle. */
export async function settleAutoSleep(sessionId: string): Promise<boolean> {
  const pending = autoSleepState().inFlight.get(sessionId);
  if (pending) await pending.catch(() => {});
  const row = db.select({ status: agentSessions.status, autoSleptAt: agentSessions.autoSleptAt })
    .from(agentSessions).where(eq(agentSessions.id, sessionId)).get();
  return !!pending || (row?.status === 'sleeping' && row.autoSleptAt != null);
}

const VIEW_WRITE_EVERY_MS = 10 * 60_000;

/** A visible screen opened the session, or the user woke it: its idle clock
 *  restarts. Throttled (a focus is cheap and frequent) unless `force`. Never
 *  publishes: `lastViewedMs` is a volatile summary key. */
export function noteSessionViewed(sessionId: string, force = false): void {
  const now = Date.now();
  const S = autoSleepState();
  if (!force && now - (S.viewedWrite.get(sessionId) ?? 0) < VIEW_WRITE_EVERY_MS) return;
  S.viewedWrite.set(sessionId, now);
  try {
    db.update(agentSessions).set({ lastViewedMs: now }).where(eq(agentSessions.id, sessionId)).run();
  } catch (e) {
    console.warn(`[autoSleep] ${sessionId}: view not recorded`, (e as Error)?.message ?? e);
  }
}
