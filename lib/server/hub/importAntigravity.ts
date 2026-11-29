import 'server-only';
import type { Vps } from '@/lib/db/schema';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import type { ImportedMessage } from './importJsonl';

// Import an existing Antigravity conversation's history.
//
// Like Cursor's (importCursorAgent), read through the provider, never off
// disk: agy's store is its own format, and `session/load` replays exactly the
// transcript a later `session/resume` continues. Only user/assistant prose is
// kept — tool traffic belongs to the run that produced it (§14.39).
export async function importAntigravityMessages(
  vps: Vps,
  nativeId: string,
  cwd?: string,
): Promise<{ ok: boolean; messages: ImportedMessage[]; error?: string }> {
  try {
    const client = getAgentClientForVpsId(vps.id);
    const r = await client.call<{
      ok?: boolean; messages?: { role: string; content: string }[]; error?: string;
    }>('antigravity_session_messages', { session_id: nativeId, ...(cwd ? { cwd } : {}) });
    if (!r?.ok) {
      return { ok: false, messages: [], error: r?.error ?? 'could not read the conversation' };
    }
    const messages: ImportedMessage[] = [];
    for (const m of r.messages ?? []) {
      const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
      const content = typeof m?.content === 'string' ? m.content : '';
      if (role && content) messages.push({ role, content, ts: null });
    }
    return { ok: true, messages };
  } catch (e: any) {
    const tooOld = e?.code === -32601;
    return {
      ok: false, messages: [],
      error: tooOld ? 'agent too old to read Antigravity history — update the agent'
        : String(e?.message ?? e),
    };
  }
}
