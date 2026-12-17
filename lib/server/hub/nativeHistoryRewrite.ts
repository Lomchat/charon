import 'server-only';
import type { agentSessions } from '@/lib/db';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { AgentRpcError } from '@/lib/server/agent/types';
import { parseProviderConfig, peekStream, resumeSession, setSessionStatusLocal } from '@/lib/server/agent/sessionOps';
import { historyEditConfig, type HistoryChange } from './historyEdit';

/**
 * Rewriting a session's NATIVE transcript in place (§14.133), shared by the
 * history editor and a stop that takes its input back (retractInput.ts). The
 * CLI holds its history in memory: a live session sleeps first, comes back on
 * the new file — or, when it will not start with it, gets its old one back.
 */

type SessionRow = typeof agentSessions.$inferSelect;

const LIVE = new Set(['active', 'failed']);
const BUSY = new Set(['thinking', 'starting', 'background']);
const APPLY_TIMEOUT_MS = 10 * 60_000;

export type RewriteFailure = { ok: false; status: number; error: string };
export type RewriteResult = { ok: true; changes: HistoryChange[] } | RewriteFailure;

export function historyAgentParams(session: SessionRow): Record<string, unknown> {
  return {
    session_id: session.id,
    kind: session.kind,
    native_id: session.nativeSessionId,
    config: historyEditConfig(parseProviderConfig(session.providerConfig)),
  };
}

export function agentFailure(e: unknown): RewriteFailure {
  const msg = String((e as Error)?.message || e);
  return /-32601|no such method|unknown method/i.test(msg)
    ? { ok: false, status: 501, error: "This machine's agent is too old to edit histories. Update the agent first." }
    : { ok: false, status: 502, error: msg };
}

/** Poll the live status until the resume settles. */
async function settled(sessionId: string, ms = 60_000): Promise<string> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const status = peekStream(sessionId)?.status;
    if (status && status !== 'starting') return status;
    await new Promise((r) => setTimeout(r, 250));
  }
  return 'starting';
}

export async function rewriteNativeHistory(
  session: SessionRow,
  change: { version: unknown; edits: Array<{ id: string; text: string }>; deletes: string[] },
): Promise<RewriteResult> {
  const id = session.id;
  const client = getAgentClientForVpsId(session.vpsId);
  const status = peekStream(id)?.status ?? session.status;
  if (BUSY.has(status)) return { ok: false, status: 409, error: 'wait for the turn (and its background work) to end' };
  const wasRunning = LIVE.has(status);
  if (wasRunning) {
    try {
      await client.call('sleep_session', { session_id: id });
    } catch (e) {
      if (!(e instanceof AgentRpcError && (e.code === -32000 || e.code === -32001))) return agentFailure(e);
    }
    setSessionStatusLocal(id, 'sleeping');
  }
  const base = historyAgentParams(session);
  const backToWork = async () => { if (wasRunning) await resumeSession(id).catch(() => {}); };
  let applied: { ok?: boolean; error?: string; reason?: string; changes?: HistoryChange[] };
  try {
    applied = await client.call('history_edit_apply', {
      ...base, version: change.version, edits: change.edits, deletes: change.deletes,
    }, { timeoutMs: APPLY_TIMEOUT_MS }) as typeof applied;
  } catch (e) {
    await backToWork();
    return agentFailure(e);
  }
  if (!applied?.ok) {
    await backToWork();
    return { ok: false, status: applied?.reason === 'stale' ? 409 : 400, error: applied?.error || 'the history could not be saved' };
  }
  // A running session proves the new file loads BEFORE Charon's rows follow;
  // one that will not come back gets its old history back.
  if (wasRunning) {
    let outcome = 'error';
    try {
      await resumeSession(id);
      outcome = await settled(id);
    } catch { outcome = 'error'; }
    if (outcome === 'error' || outcome === 'sleeping') {
      await client.call('history_edit_finish', { ...base, restore: true }).catch(() => {});
      await resumeSession(id).catch(() => {});
      return { ok: false, status: 502, error: 'the session did not start with the edited history: it was put back as it was' };
    }
  }
  await client.call('history_edit_finish', { ...base, restore: false }).catch(() => {});
  return { ok: true, changes: applied.changes ?? [] };
}
