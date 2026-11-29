import 'server-only';
import { callSessionRpc } from './sessionRpc';
import type { AgentActivity, AgentTranscriptInfo } from '@/lib/subagentActivity';
import type { AgentRunConfig } from './workflowTranscript';

/** A Codex sub-agent's work in the background-work reader (§14.91): its
 *  thread, projected by the agent into AgentActivity pages
 *  (`codex_subagent_activity.py`). Cursors are native item ordinals. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = new Set(['tool', 'tool_result', 'text', 'result']);
const UNAVAILABLE = 'This sub-agent has no saved transcript yet.';

const cursor = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

export async function readCodexSubagentActivity(sessionId: string, agentId: string, before?: number,
  options: { after?: number; fileId?: string; expectedAgent?: string } = {}) {
  if (!THREAD_ID.test(agentId)) return { ok: false, reason: 'unavailable', error: UNAVAILABLE };
  if (options.expectedAgent && options.expectedAgent !== agentId)
    return { ok: false, reason: 'reset', error: 'The node now points to a different agent. Reloading activity.' };
  const r = await callSessionRpc(sessionId, 'get_subagent_messages', { agent_id: agentId, activity: true, before, after: options.after });
  if (!r?.ok) return { ok: false, reason: r?.reason === 'unsupported' ? 'unsupported' : 'unavailable', error: String(r?.error || UNAVAILABLE) };
  // An agent from before the reader answers `messages` alone: its words, re-read whole.
  const legacy = !Array.isArray(r.entries);
  const fileId = legacy ? `${agentId}:messages` : `${agentId}:${r.source === 'legacy' ? 'legacy' : 'paginated'}`;
  if (options.fileId && options.fileId !== fileId)
    return { ok: false, reason: 'reset', error: 'The transcript changed. Reloading its latest activity.' };
  const entries: AgentActivity[] = legacy
    ? (Array.isArray(r.messages) ? r.messages : []).flatMap((m: any, i: number): AgentActivity[] =>
      m?.role === 'assistant' && typeof m.content === 'string' && m.content ? [{ id: `${i}:0`, kind: 'text', at: null, content: m.content }] : [])
    : r.entries.filter((e: any) => e && typeof e.id === 'string' && /^\d+:\d+$/.test(e.id) && KINDS.has(e.kind));
  const info: AgentTranscriptInfo = {};
  if (typeof r.info?.model === 'string') info.model = r.info.model;
  if (typeof r.info?.effort === 'string') info.effort = r.info.effort;
  return {
    ok: true as const, agentId, blocks: [], entries, info,
    nextBefore: legacy ? null : cursor(r.next_before),
    nextAfter: legacy ? 0 : cursor(r.next_after) ?? options.after ?? 0,
    moreAfter: !legacy && r.more_after === true, fileId, cursor: '', source: 'codex_thread' as const,
  };
}

/** Model + effort of a Codex session's sub-agents, read from each thread
 *  (`thread/list` does not list the sub-agents current CLIs spawn). */
export async function readCodexAgentRunConfigs(sessionId: string, ids: string[]) {
  const configs: Record<string, AgentRunConfig> = {};
  for (const id of [...new Set(ids)].filter((id) => THREAD_ID.test(id)).slice(0, 20)) {
    const r = await callSessionRpc(sessionId, 'get_subagent_messages', { agent_id: id, activity: true, info_only: true });
    const model = r?.ok ? r.info?.model : null;
    if (typeof model === 'string' && model)
      configs[id] = { model, effort: typeof r.info.effort === 'string' && r.info.effort ? r.info.effort : null };
  }
  return { ok: true as const, configs };
}
