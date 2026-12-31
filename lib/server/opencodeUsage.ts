import 'server-only';
import { createHash } from 'node:crypto';
import type { AccountUsage, AccountUsageLimit } from '@/lib/server/hub/types';
import { isOpenCodeGo } from '@/lib/opencodeModels';
import { endpointToken, type StoredEndpoint } from './customEndpoints';

// OpenCode Go's limits (https://opencode.ai/docs/go/#usage), read by the HUB
// with the key it already holds, for a session on that endpoint. One reading
// per KEY, whatever sessions share it, and only while a session's header asks.

const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const FRESH_MS = 60_000;
/** Floor under the refresh button and the end of a turn. */
const MIN_GAP_MS = 5_000;
const BACKOFF_MS = 2 * 60_000;
const MAX_BODY = 64 * 1024;
const FIVE_HOURS = 5 * 3_600_000;

type KeyState = { last: AccountUsage | null; triedAt: number; retryAt: number; inflight: Promise<AccountUsage> | null };
const g = globalThis as unknown as { _opencodeGoUsage?: Map<string, KeyState> };
const states = (g._opencodeGoUsage ??= new Map());

type Meter = { percent: number; resetsAt: string | null; severity: string };
function meter(raw: unknown, now: number): Meter | null {
  const m = raw as { status?: unknown; percent?: unknown; resetsAt?: unknown } | null | undefined;
  if (typeof m?.percent !== 'number' || !Number.isFinite(m.percent)) return null;
  const percent = Math.min(100, Math.max(0, m.percent));
  const at = typeof m.resetsAt === 'string' ? Date.parse(m.resetsAt) : NaN;
  return {
    percent,
    resetsAt: Number.isFinite(at) && at > now ? new Date(at).toISOString() : null,
    severity: m.status === 'rate-limited' ? 'critical' : 'normal',
  };
}

/** Go's three meters → the gauges every provider shares; null = not that shape. */
export function parseOpenCodeGoUsage(body: unknown, now: number): AccountUsage | null {
  const usage = (body as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const rolling = meter(usage.rolling, now);
  const weekly = meter(usage.weekly, now);
  const monthly = meter(usage.monthly, now);
  if (!rolling && !weekly && !monthly) return null;
  // Before its first request the window "resets five hours from now": no clock runs.
  if (rolling?.percent === 0 && rolling.resetsAt && Date.parse(rolling.resetsAt) - now > FIVE_HOURS - 60_000) rolling.resetsAt = null;
  const limits: AccountUsageLimit[] = [];
  if (rolling) limits.push({ kind: 'session', group: 'session', ...rolling });
  if (weekly) limits.push({ kind: 'weekly_all', group: 'weekly', ...weekly });
  if (monthly) limits.push({ kind: 'monthly', group: 'monthly', ...monthly });
  return {
    ok: true, scope: 'endpoint', fetchedAt: now,
    fiveHour: rolling && { utilization: rolling.percent, resetsAt: rolling.resetsAt },
    sevenDay: weekly && { utilization: weekly.percent, resetsAt: weekly.resetsAt },
    limits,
  };
}

const failed = (error: string, statusCode: number | null = null): AccountUsage =>
  ({ ok: false, scope: 'endpoint', fetchedAt: Date.now(), error, statusCode });

const isRefusal = (status?: number | null) => status === 401 || status === 403;

async function read(token: string, state: KeyState): Promise<AccountUsage> {
  try {
    const r = await fetch(USAGE_URL, {
      signal: AbortSignal.timeout(10_000), redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'Charon' },
    });
    if (!r.ok) {
      const wait = Number(r.headers.get('retry-after'));
      await r.body?.cancel();
      // A refused key is an answer, not an outage: asked again as usual.
      state.retryAt = isRefusal(r.status) ? 0 : Date.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(wait * 1000, 3_600_000) : BACKOFF_MS);
      return failed('http_error', r.status);
    }
    const text = await r.text();
    const usage = text.length <= MAX_BODY ? parseOpenCodeGoUsage(JSON.parse(text), Date.now()) : null;
    if (usage) { state.retryAt = 0; return usage; }
  } catch { /* unreachable, or not JSON */ }
  state.retryAt = Date.now() + BACKOFF_MS;
  return failed('request_failed');
}

/** The endpoint's limits; null = it is not OpenCode Go, or holds no key.
 *  A failed read keeps the last good one, marked `degraded` (§14.72). */
export async function openCodeGoUsage(endpoint: StoredEndpoint | null | undefined, force = false): Promise<AccountUsage | null> {
  if (!endpoint || !isOpenCodeGo(endpoint.baseUrl)) return null;
  let token: string;
  try { token = endpointToken(endpoint); } catch { return null; }
  if (!token) return null;
  const key = createHash('sha256').update(token).digest('hex');
  let state = states.get(key);
  if (!state) {
    if (states.size >= 32) states.delete(states.keys().next().value!);
    states.set(key, state = { last: null, triedAt: 0, retryAt: 0, inflight: null });
  }
  const st = state;
  if (st.inflight) return st.inflight;
  const now = Date.now();
  if (st.last && (now < st.retryAt || now - st.triedAt < (force ? MIN_GAP_MS : FRESH_MS))) return st.last;
  st.triedAt = now;
  st.inflight = read(token, st).then((next) => {
    // A key Go refuses has no limits any more: its old gauges would lie.
    st.last = next.ok || isRefusal(next.statusCode) || !st.last?.ok ? next
      : { ...st.last, degraded: { reason: next.error ?? 'unknown', statusCode: next.statusCode ?? null, retryAt: st.retryAt } };
    return st.last;
  }).finally(() => { st.inflight = null; });
  return st.inflight;
}
