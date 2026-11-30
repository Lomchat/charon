import 'server-only';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, agentSessions, sessionMessages } from '@/lib/db';
import { connectionConfig, type ConnectionConfig } from '@/lib/server/customEndpoints';
import { batchCodexHistoryItems, codexItemsFromForkHistory, FORK_MODEL_ROLES } from '@/lib/server/hub/forkHistory';

/** What the agent dropped before starting (`resume_session`/`start_session`
 *  answer `rethreaded`): the old thread and the providers involved. */
export type Rethreaded = { from_thread?: string | null; thread_provider?: string | null; provider?: string | null };
export type Handover = NonNullable<ConnectionConfig['historyHandover']>;
type Notice = { provider: string; kind: string; summary: string; details?: string };

/** What a resume/start asks the agent (Codex only): drop a thread this
 *  connection's provider cannot resume, or, with a handover still owed after
 *  a failure, whatever thread the session holds. */
export function codexRethreadRequest(kind: string, providerConfig: string | null | undefined): {
  handover: Handover | null; params: Record<string, boolean>;
} {
  if (kind !== 'codex') return { handover: null, params: {} };
  const handover = connectionConfig(providerConfig).historyHandover ?? null;
  return { handover, params: { rethread_on_provider_change: true, ...(handover ? { fresh_thread: true } : {}) } };
}

function writeHandover(sessionId: string, value: Handover | null): void {
  const row = db.select({ providerConfig: agentSessions.providerConfig }).from(agentSessions)
    .where(eq(agentSessions.id, sessionId)).get();
  if (!row) return;
  const cfg = connectionConfig(row.providerConfig);
  if (value) cfg.historyHandover = value; else delete cfg.historyHandover;
  db.update(agentSessions).set({ providerConfig: JSON.stringify(cfg) })
    .where(eq(agentSessions.id, sessionId)).run();
}

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI', charon_custom: 'the custom endpoint', default: 'the standard connection',
};
const providerLabel = (id: string | null) => (id && PROVIDER_LABELS[id]) || id || 'another provider';

/**
 * Hand a fresh Codex thread this session's visible conversation (§14.131).
 * Codex binds a thread to the model provider that created it and refuses to
 * resume it under another; the agent then starts a fresh thread and this
 * injects what the transcript shows, as a cross-account fork does. Durable
 * until done: the flag is written FIRST and survives a failure, so the next
 * resume asks for a fresh thread again (`fresh_thread`) rather than talk to a
 * half-filled one.
 */
export async function handOverCodexHistory(opts: {
  sessionId: string;
  client: { call: (method: any, params?: Record<string, any>) => Promise<any> };
  rethreaded: Rethreaded;
  previous: Handover | null;
  notice: (notice: Notice) => void;
}): Promise<void> {
  const { sessionId } = opts;
  const handover: Handover = {
    // A retry still names the thread the conversation left.
    fromThread: opts.previous?.fromThread ?? opts.rethreaded.from_thread ?? null,
    threadProvider: opts.previous?.threadProvider ?? opts.rethreaded.thread_provider ?? null,
    provider: opts.rethreaded.provider ?? null,
  };
  writeHandover(sessionId, handover);
  const rows = db.select({
    id: sessionMessages.id,
    role: sessionMessages.role,
    content: sql<string>`coalesce(${sessionMessages.wireContent}, ${sessionMessages.content})`,
    tsMs: sessionMessages.tsMs,
  }).from(sessionMessages)
    .where(and(eq(sessionMessages.sessionId, sessionId), inArray(sessionMessages.role, [...FORK_MODEL_ROLES])))
    .orderBy(asc(sessionMessages.id)).all();
  const items = codexItemsFromForkHistory(rows);
  let threadId: string | null = null;
  try {
    for (const batch of items.length ? batchCodexHistoryItems(sessionId, items) : []) {
      const res = await opts.client.call('inject_history', { session_id: sessionId, items: batch }) as { thread_id?: string };
      if (typeof res?.thread_id === 'string' && res.thread_id) threadId = res.thread_id;
    }
  } catch (e) {
    throw new Error(`Codex could not take this conversation over: ${(e as Error)?.message ?? e}`);
  }
  // The agent's `session_id` event says it too; the answer is already proof.
  if (threadId) {
    db.update(agentSessions).set({ nativeSessionId: threadId }).where(eq(agentSessions.id, sessionId)).run();
  }
  writeHandover(sessionId, null);
  // Information, not a warning (kind `connection` renders neutral): what
  // changed, in a few words; the mechanism stays in the details.
  opts.notice({
    provider: 'codex', kind: 'connection',
    summary: `New thread on ${providerLabel(handover.provider)}`
      + (items.length ? ', conversation carried over' : ''),
    details: `Thread ${handover.fromThread ?? '?'} (${providerLabel(handover.threadProvider)}) → `
      + `${threadId ?? 'new thread'} (${items.length} items). A Codex thread runs only on the provider that `
      + 'created it; its reasoning and tool state stay there.',
  });
}
