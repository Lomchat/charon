import 'server-only';
import { eq } from 'drizzle-orm';
import { db, agentSessions } from '@/lib/db';
import { accountProfileId } from '@/lib/accountProfiles';
import { PROVIDERS, SESSION_PROVIDERS, asSessionProvider, type SessionProvider } from '@/lib/sessionCapabilities';
import type { AgentEvent } from '@/lib/server/agent/types';
import type { AccountUsage } from '@/lib/server/hub/types';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { defaultAccountFor, publicAccounts } from '@/lib/server/accounts/store';
import { isBackendEnabled } from './settings';

// What is left of the plans, for the agents that hand out work (§14.93):
// charon_peer `usage_limits` (the transient `peer_usage_request`, answered by
// `peer_usage_resolve`) and `start_sub_session`'s `usage_warning`. An account is
// told by its number and the user's own name for it: never its email or the
// provider's display name. Informs, never blocks: a reading can lag a reset.

export type PlanWindow = { limit: string; left_percent: number; resets_at: string | null };

/** At or under this, a new sub-session is told. */
const WARN_LEFT_PERCENT = 10;
/** A fresh reading is asked for, but never waited on for long. */
const POLL_WAIT_MS = 6_000;

function limitName(kind: string, group?: string | null, scope?: string | null): string {
  const span = kind === 'session' || group === 'session' ? '5-hour' : 'weekly';
  return scope ? `${scope} ${span}` : span;
}

/** A reading's windows, as "left". 0 only when nothing is left; a window whose
 *  reset time is past has refilled since the reading: not reported. */
export function planWindows(usage: AccountUsage | null, now = Date.now()): PlanWindow[] {
  if (!usage?.ok) return [];
  const rows = usage.limits?.length
    ? usage.limits.map((l) => ({ limit: limitName(l.kind, l.group, l.scopeModel), used: l.percent as number | null, resetsAt: l.resetsAt ?? null }))
    : [
        { limit: '5-hour', used: usage.fiveHour?.utilization ?? null, resetsAt: usage.fiveHour?.resetsAt ?? null },
        { limit: 'weekly', used: usage.sevenDay?.utilization ?? null, resetsAt: usage.sevenDay?.resetsAt ?? null },
      ];
  return rows.flatMap(({ limit, used, resetsAt }) => {
    if (used == null || !Number.isFinite(used)) return [];
    const at = resetsAt ? Date.parse(resetsAt) : NaN;
    if (Number.isFinite(at) && at <= now) return [];
    const left = used >= 100 ? 0 : Math.min(100, Math.max(1, Math.round(100 - used)));
    return [{ limit, left_percent: left, resets_at: Number.isFinite(at) ? new Date(at).toISOString() : null }];
  });
}

/** The sentence a parent reads when its child's plan is nearly gone, or null.
 *  A model's own window counts only for a child on that model. */
export function usageWarning(provider: SessionProvider, windows: readonly PlanWindow[], model: string | null): string | null {
  const low = windows.filter((w) => w.left_percent <= WARN_LEFT_PERCENT).filter((w) => {
    const scope = /^(.+) (?:5-hour|weekly)$/.exec(w.limit)?.[1];
    return !scope || !!model?.toLowerCase().includes(scope.toLowerCase());
  }).sort((a, b) => a.left_percent - b.left_percent)[0];
  if (!low) return null;
  const until = low.resets_at ? ` until ${low.resets_at}` : '';
  return low.left_percent === 0
    ? `${PROVIDERS[provider].label}: the ${low.limit} limit is used up${until}. This sub-session can stop before it finishes.`
    : `${PROVIDERS[provider].label}: ${low.left_percent}% left of the ${low.limit} limit${until}. This sub-session can stop before it finishes.`;
}

/** The warning for a child just created, from the last reading of its account. */
export async function childUsageWarning(childId: string): Promise<string | null> {
  const row = db.select({ kind: agentSessions.kind, model: agentSessions.model, providerConfig: agentSessions.providerConfig })
    .from(agentSessions).where(eq(agentSessions.id, childId)).get();
  if (!row) return null;
  const { accountUsage } = await import('@/lib/server/accounts/engine');
  return usageWarning(asSessionProvider(row.kind), planWindows(accountUsage(accountProfileId(row.providerConfig))), row.model);
}

/** Every account of every enabled provider, with what is left of its plan.
 *  `default` = the one a sub-session of `sessionId` takes when it names none:
 *  the session's own for its provider, else the provider's first usable one. */
export async function planUsageFor(sessionId: string): Promise<Record<string, unknown>> {
  const row = db.select({ kind: agentSessions.kind, providerConfig: agentSessions.providerConfig })
    .from(agentSessions).where(eq(agentSessions.id, sessionId)).get();
  if (!row) throw new Error('session not found');
  const own = asSessionProvider(row.kind);
  const ownConfig = JSON.parse(row.providerConfig || 'null') as { customEndpoint?: unknown } | null;
  const { accountUsage, pollAccountUsage } = await import('@/lib/server/accounts/engine');
  const reading = async (id: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await Promise.race([
      pollAccountUsage(id).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(resolve, POLL_WAIT_MS, null); }),
    ]).finally(() => clearTimeout(timer)) ?? accountUsage(id);
  };
  const all = publicAccounts();
  const accounts = await Promise.all(SESSION_PROVIDERS.filter((p) => isBackendEnabled(p)).flatMap<Promise<Record<string, unknown>>>((provider) => {
    const name = PROVIDERS[provider].label;
    const accs = all.filter((a) => a.provider === provider);
    if (!accs.length) return [Promise.resolve({ provider, name, note: 'no account' })];
    // On a custom endpoint a child inherits the endpoint: it takes no account.
    const endpoint = provider === own && !!ownConfig?.customEndpoint;
    const mine = provider === own && !endpoint ? accs.find((a) => a.id === accountProfileId(row.providerConfig))?.id : undefined;
    const byDefault = endpoint ? null : mine ?? defaultAccountFor(provider);
    return accs.map(async (a) => {
      const windows = a.status === 'expired' ? [] : planWindows(await reading(a.id));
      return {
        provider, name, account: a.number, ...(a.name.trim() ? { account_name: a.name.trim() } : {}),
        ...(a.id === mine ? { this_session: true } : {}), ...(a.id === byDefault ? { default: true } : {}),
        windows,
        ...(a.status === 'expired' ? { note: 'signed out: unusable until the user signs in again' }
          : windows.length ? {} : { note: 'no reading' }),
      };
    });
  }));
  return { now: new Date().toISOString(), accounts };
}

type UsageRequest = Extract<AgentEvent, { event: 'peer_usage_request' }>;

export async function handlePeerUsageRequest(sessionId: string, ev: UsageRequest): Promise<void> {
  if (!ev.request_id) return;
  let answer: Record<string, unknown>;
  try {
    answer = { ok: true, result: await planUsageFor(sessionId) };
  } catch (e) {
    answer = { ok: false, error: ((e as Error)?.message ?? String(e)).slice(0, 300) };
  }
  const vpsId = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions)
    .where(eq(agentSessions.id, sessionId)).get()?.vpsId;
  if (vpsId) await getAgentClientForVpsId(vpsId).call('peer_usage_resolve', { request_id: ev.request_id, ...answer });
}
