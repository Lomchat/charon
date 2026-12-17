import 'server-only';
import { and, eq } from 'drizzle-orm';
import { agentSessions, db } from '@/lib/db';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { AgentRpcError } from '@/lib/server/agent/types';
import { safeParseSettingSources } from '@/lib/settingSources';

// Shared by the Memory tab's routes (`/api/vps/[id]/claude/memory[/search]`,
// agent claude_memory.py): which account home a session reads its memory
// from, and the agent to ask.

/** Thrown -32601: the VPS's agent predates the method asked. */
const tooOld = (version: string) => `this machine runs an agent older than ${version} — update it to read the memory`;

/** The session's account home and setting sources, when it is a Claude
 *  session of this VPS. */
export function sessionContext(vpsId: string, sessionId: string | null): {
  account: string; sources: string[] | null;
} {
  if (!sessionId) return { account: 'default', sources: null };
  const row = db.select({ kind: agentSessions.kind, providerConfig: agentSessions.providerConfig })
    .from(agentSessions)
    .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.vpsId, vpsId)))
    .get();
  if (!row || row.kind !== 'claude') return { account: 'default', sources: null };
  let config: Record<string, unknown> = {};
  try { config = JSON.parse(row.providerConfig ?? '{}') ?? {}; } catch { /* no config */ }
  const profile = typeof config.accountProfile === 'string' && /^[a-f0-9]{16}$/.test(config.accountProfile)
    ? config.accountProfile : 'default';
  // Persisted at create (§14.100); a session older than that ran ['project'].
  const sources = safeParseSettingSources(config.settingSources) ?? ['project'];
  return { account: profile, sources };
}

export function agentFor(id: string) {
  const client = getAgentClientForVpsId(id);
  // Checked BEFORE calling: `call` waits up to 30s for a connection.
  return client && client.status === 'connected' ? client : null;
}

export function failure(e: unknown, version = '0.163.0'): string {
  if (e instanceof AgentRpcError && e.code === -32601) return tooOld(version);
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}
