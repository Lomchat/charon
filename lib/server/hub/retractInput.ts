import 'server-only';
import { eq } from 'drizzle-orm';
import { agentSessions, db } from '@/lib/db';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { peekStream, type SessionStream } from '@/lib/server/agent/sessionOps';
import { forgetFirstUserMessage } from '@/lib/server/sync/sessionSummaries';
import { asSessionProvider, supportsSessionCapability } from '@/lib/sessionCapabilities';
import { historyAgentParams, rewriteNativeHistory } from './nativeHistoryRewrite';

/**
 * The stop button (§14.127). Pressed before the turn the composer's last
 * input opened produced anything, it takes that input back: the row leaves
 * every view, its text goes back to the composer of the tab that pressed it,
 * and the provider's own history drops it — Claude and Codex through the
 * history editor (a sleep → rewrite → resume, sends held meanwhile); Cursor
 * and Antigravity cannot, they keep it.
 */

/** How long the stopped turn's `stop` may take to come. */
const STOP_WAIT_MS = 20_000;

export async function stopSession(stream: SessionStream): Promise<{ retracted?: { content: string } }> {
  const candidate = stream.retractCandidate();
  if (!candidate) {
    await stream.sendInterrupt(true);
    return {};
  }
  stream.beginRetract(candidate);
  try {
    await stream.sendInterrupt(true);
  } catch (e) {
    stream.abandonRetract();
    throw e;
  }
  const until = Date.now() + STOP_WAIT_MS;
  while (!stream.retractStopSeen() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  if (!stream.retractStopSeen()) {
    stream.abandonRetract();
    return {};
  }
  const content = stream.settleRetract();
  if (content == null) return {};
  forgetFirstUserMessage(stream.id);
  void dropFromProviderHistory(stream.id, content);
  return { retracted: { content } };
}

type HistoryItem = { id: string; role: string; text?: string; deletable?: boolean };

/** The native items of a taken-back input: its own (the LAST user item with
 *  its exact text among the trailing user items) and what the stop appended
 *  after it (Claude's "[Request interrupted by user]"). None if anything else
 *  follows it or one of them may not be deleted. */
export function retractedItemIds(items: readonly HistoryItem[], content: string): string[] {
  let start = items.length;
  while (start > 0 && items[start - 1]!.role === 'user') start--;
  const want = content.trim();
  for (let at = items.length - 1; at >= start; at--) {
    if (items[at]!.text?.trim() !== want) continue;
    const drop = items.slice(at);
    return drop.every((i) => i.deletable !== false) ? drop.map((i) => i.id) : [];
  }
  return [];
}

async function dropFromProviderHistory(sessionId: string, content: string): Promise<void> {
  const [session] = db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).all();
  if (!session?.nativeSessionId || session.archived) return;
  if (!supportsSessionCapability(asSessionProvider(session.kind), 'historyEdit')) return;
  const stream = peekStream(sessionId);
  // A sleep would end that work.
  if (!stream || stream.hasBackgroundWork()) return;
  stream.holdForRetract(true);
  try {
    const read = await getAgentClientForVpsId(session.vpsId)
      .call('history_edit_read', historyAgentParams(session), { timeoutMs: 120_000 }) as
      { ok?: boolean; version?: unknown; items?: HistoryItem[] } | null;
    if (!read?.ok || !Array.isArray(read.items)) return;
    const deletes = retractedItemIds(read.items, content);
    if (!deletes.length) return;
    const res = await rewriteNativeHistory(session, { version: read.version, edits: [], deletes });
    if (!res.ok) console.warn(`[retract] ${sessionId}: native history kept the input: ${res.error}`);
  } catch (e) {
    console.warn(`[retract] ${sessionId}: native history kept the input:`, e);
  } finally {
    stream.holdForRetract(false);
  }
}
