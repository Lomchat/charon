import 'server-only';
// What a Claude safeguards refusal does (`claude.switch_on_flag`, CLAUDE.md
// §14.143): hand the session to another model ('' = the CLI's own default) or
// stop the turn in error ('false'). Sent with every start
// (`withClaudeFleetConfig`); a change also reaches the sessions running now.
import { and, eq, inArray } from 'drizzle-orm';
import { db, agentSessions } from '@/lib/db';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { getSetting } from './settings';

export const SWITCH_ON_FLAG_SETTING = 'claude.switch_on_flag';

export function switchesOnFlag(): boolean {
  return getSetting(SWITCH_ON_FLAG_SETTING) !== 'false';
}

/** Hand the current choice to running Claude sessions: all of them (the
 *  setting changed), a machine's (it reconnected: it may have missed the
 *  change) or one (moved to a new runtime, its saved config may predate it).
 *  Unchanged = nothing done there. An agent too old (-32601) or gone gets it
 *  at the session's next start. */
export async function pushSwitchOnFlag(only: { vpsId?: string; sessionId?: string } = {}): Promise<void> {
  const on = switchesOnFlag();
  await Promise.all(listAgentClients().map(async (client) => {
    if (client.status !== 'connected' || (only.vpsId && client.vps.id !== only.vpsId)) return;
    const ids = db.select({ id: agentSessions.id }).from(agentSessions).where(and(
      eq(agentSessions.vpsId, client.vps.id), eq(agentSessions.kind, 'claude'), eq(agentSessions.archived, 0),
      inArray(agentSessions.status, ['starting', 'active', 'thinking', 'background', 'failed']),
      ...(only.sessionId ? [eq(agentSessions.id, only.sessionId)] : []),
    )).all().map((r) => r.id);
    for (const id of ids) {
      await client.call('set_switch_on_flag', { session_id: id, on }, { timeoutMs: 20_000 }).catch(() => {});
    }
  }));
}
