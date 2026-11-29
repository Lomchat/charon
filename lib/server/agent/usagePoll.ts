import 'server-only';
import { eq } from 'drizzle-orm';
import { db, vps as vpsTable } from '@/lib/db';
import { getAgentClientForVpsId } from './AgentClientPool';
import {
  emitGlobalAccountUsage, emitGlobalVpsRuntimeFromDb, setUsagePollTrigger, setCodexUsagePollTrigger,
  setCodexUsagePushHandler,
  setUsageResetResolver, setUsageWindowsHandler,
} from './sessionOps';
import type { AgentUsageResult, AgentCodexUsageResult, CodexRateWindow } from './types';
import { getSetting, setSetting } from '@/lib/server/hub/settings';
import type { AccountUsage, AccountUsageWindow, AccountUsageLimit } from '@/lib/server/hub/types';
import { asSessionProvider, type SessionProvider } from '@/lib/sessionCapabilities';
import { DEFAULT_ACCOUNT_PROFILE, profileUsageKey } from '@/lib/accountProfiles';
import { profileStatuses, statusKey, listLegacyAccountProfiles as listAccountProfiles, readProfileStatus } from './accountProfiles';
import { identityChecked } from './accountProfileState';
import { getAccountRow, isGlobalAccountId } from '@/lib/server/accounts/store';

// Account quotas are scoped to confirmed local login identities, never only an
// organization id. The profile watcher invalidates old bindings independently
// of usage polling. Claude live windows are free; the endpoint adds model caps.
// Default profiles rotate polls across eligible VPSes on the same account;
// all Claude profiles share the account pacing and Retry-After wall. Good
// snapshots persist across hub restarts and survive transient poll failures.

const POLL_INTERVAL_MS = 90_000;      // Codex only (local app-server, unthrottled)
const MIN_GAP_MS = 8_000;             // Codex only — floor between app-server calls

// Claude account pacing.
const ACCOUNT_MIN_GAP_MS = 120_000;   // hard floor between ANY two polls of one account
const ACCOUNT_STEADY_MS = 300_000;    // steady refresh cadence per account
const TICK_MS = 60_000;               // per-VPS timer; almost always a no-op
// Escalating cool-down used ONLY when the agent gives us no Retry-After
// (< 0.22.0, or a non-429 failure). Indexed by consecutive-failure count.
const SOFT_BACKOFF_MS = [5, 10, 20, 40, 60].map((m) => m * 60_000);
const MAX_HARD_BACKOFF_MS = 60 * 60_000;
export const USAGE_STALE_MS = ACCOUNT_STEADY_MS; // GET route refreshes past this age

// Hub-GLOBAL floor between ANY two /api/oauth/usage calls. With per-account
// polling this only ever serializes DISTINCT accounts, so it can be small; it
// remains as a burst guard for the on-connect storm after a restart.
const GLOBAL_SLOT_GAP_MS = 10_000;
const gSlot = globalThis as unknown as { _usageGlobalSlotAt?: number };
function reserveGlobalSlot(): number {
  const now = Date.now();
  const next = Math.max(now, (gSlot._usageGlobalSlotAt ?? 0) + GLOBAL_SLOT_GAP_MS);
  gSlot._usageGlobalSlotAt = next;
  return next - now; // ms to wait before this caller may hit the endpoint
}

type VpsUsageState = {
  timer: ReturnType<typeof setInterval> | null;
  last: AccountUsage | null;
  lastPollAt: number;
  inflight: Promise<AccountUsage | null> | null;
  // When the pending inflight run will actually reach the endpoint (it may be
  // queued on the global slot) — lets late callers skip awaiting a long queue.
  slotReadyAt: number;
  backoffUntil: number;
  stopDebounce: ReturnType<typeof setTimeout> | null;
};

/** One account's poll state. Keyed by confirmed identity, or `vps:<id>` for a
 *  VPS whose account we haven't identified yet. */
type AccountState = {
  last: AccountUsage | null;
  lastPollAt: number;
  inflight: Promise<AccountUsage | null> | null;
  slotReadyAt: number;
  hardRetryAt: number;  // from Retry-After — a WALL, never bypassed
  softRetryAt: number;  // our own guess — `force` may bypass it
  failStreak: number;
  rotate: number;       // round-robin cursor over the account's VPSes
  live: LiveWindows | null; // latest windows off a rate_limit event (in memory)
};

/** 5h/7d windows as a session's CLI last read them off its API responses. */
type LiveWindows = { at: number; fiveHour: AccountUsageWindow | null; sevenDay: AccountUsageWindow | null };

const g = globalThis as unknown as {
  _usageAccounts?: Map<string, AccountState>;
  _usageVpsOrg?: Map<string, string>;
  _usageTimers?: Map<string, ReturnType<typeof setInterval>>;
  _usageStopDebounce?: Map<string, ReturnType<typeof setTimeout>>;
  _usageLoaded?: boolean;
};
if (!g._usageAccounts) g._usageAccounts = new Map();
if (!g._usageVpsOrg) g._usageVpsOrg = new Map();
if (!g._usageTimers) g._usageTimers = new Map();
if (!g._usageStopDebounce) g._usageStopDebounce = new Map();
const accounts: Map<string, AccountState> = g._usageAccounts;
const vpsOrg: Map<string, string> = g._usageVpsOrg;
const timers: Map<string, ReturnType<typeof setInterval>> = g._usageTimers;
const stopDebounce: Map<string, ReturnType<typeof setTimeout>> = g._usageStopDebounce;

function accountState(key: string): AccountState {
  let st = accounts.get(key);
  if (!st) {
    st = { last: null, lastPollAt: 0, inflight: null, slotReadyAt: 0, hardRetryAt: 0, softRetryAt: 0, failStreak: 0, rotate: 0, live: null };
    accounts.set(key, st);
  }
  return st;
}

/** v2 = live windows are filed under the profile that produced them. */
const SNAPSHOTS_VERSION = 2;

/** Restore the last good snapshot per account + the learned VPS→account map.
 *  Idempotent; called from every entry point (module init order is not
 *  guaranteed relative to the first poll). */
function loadPersisted(): void {
  if (g._usageLoaded) return;
  g._usageLoaded = true;
  try {
    const raw = getSetting('usage.snapshots');
    if (!raw) return;
    const p = JSON.parse(raw) as { v?: number; vpsOrg?: Record<string, string>; accounts?: Record<string, AccountUsage> };
    for (const [v, o] of Object.entries(p.vpsOrg ?? {})) if (v && o) vpsOrg.set(v, o);
    // Before v2 a profile session's untagged live windows landed on its VPS's
    // DEFAULT account: only an account that is the default of a VPS carrying
    // an extra Claude profile can hold another account's live overlay.
    let exposed: Set<string> | null = null;
    if ((p.v ?? 1) < SNAPSHOTS_VERSION) {
      try {
        const withProfiles = new Set(listAccountProfiles()
          .filter((x) => x.provider === 'claude' && x.id !== DEFAULT_ACCOUNT_PROFILE).map((x) => x.vpsId));
        exposed = new Set([...vpsOrg].filter(([v]) => withProfiles.has(v)).map(([, o]) => o));
      } catch { exposed = new Set(Object.keys(p.accounts ?? {})); } // unknown ⇒ every one may be
    }
    for (const [k, snap] of Object.entries(p.accounts ?? {})) {
      if (!/^[a-f0-9]{64}$/.test(k) || !snap || !snap.ok) continue;
      if (exposed?.has(k) && (snap.windowsAt ?? 0) > snap.fetchedAt) continue;
      accountState(k).last = snap;
    }
  } catch { /* a corrupt cache is not worth a boot failure */ }
}

/** Persist the good snapshots (called on every success — a handful per hour). */
function persistSnapshots(): void {
  try {
    const out: Record<string, AccountUsage> = {};
    for (const [k, st] of accounts) if (st.last?.ok) out[k] = st.last;
    setSetting('usage.snapshots', JSON.stringify({ v: SNAPSHOTS_VERSION, vpsOrg: Object.fromEntries(vpsOrg), accounts: out }));
  } catch { /* best-effort */ }
}

function accountKeyFor(vpsId: string): string {
  loadPersisted();
  // A saved association can predate an external login change. Never share
  // its gauges until this process has verified the VPS's current identity.
  return profileStatuses.get(statusKey(vpsId, 'claude'))?.account_key ?? `vps:${vpsId}`;
}

/** Every VPS known to sit on this account (stable order → fair rotation). */
function vpsesForAccount(key: string): string[] {
  if (key.startsWith('vps:')) return [key.slice(4)];
  const out: string[] = [];
  for (const [v, o] of vpsOrg) {
    if (o === key && profileStatuses.get(statusKey(v, 'claude'))?.account_key === key) out.push(v);
  }
  return out.sort();
}

/** The account's VPSes that could actually carry the RPC right now. */
function eligibleVpses(key: string): string[] {
  const out: string[] = [];
  for (const vpsId of vpsesForAccount(key)) {
    try {
      const [row] = db.select({ loggedIn: vpsTable.claudeLoggedIn })
        .from(vpsTable).where(eq(vpsTable.id, vpsId)).all();
      if (!row || row.loggedIn !== 1) continue;
    } catch { continue; }
    try {
      if (getAgentClientForVpsId(vpsId).status !== 'connected') continue;
    } catch { continue; }
    out.push(vpsId);
  }
  return out;
}

/** Fan one account's snapshot to every VPS on it — the SSE event is keyed by
 *  vpsId, so each tab updates whichever VPS its selected session lives on. */
function fanOut(key: string, usage: AccountUsage): void {
  for (const vpsId of vpsesForAccount(key)) {
    try { emitGlobalAccountUsage(vpsId, { ...usage, accountProfile: "default", accountKey: profileStatuses.get(statusKey(vpsId, "claude"))?.account_key ?? null }); } catch { /* bus is best-effort */ }
  }
  for (const profile of listAccountProfiles().filter((p) => p.provider === 'claude' && p.id !== DEFAULT_ACCOUNT_PROFILE)) {
    if (profileStatuses.get(statusKey(profile.vpsId, 'claude', profile.id))?.account_key === key) {
      emitGlobalAccountUsage(profile.vpsId, { ...usage, provider: 'claude', accountProfile: profile.id, accountKey: key });
    }
  }
}

/** Learn which account a VPS belongs to and fold its private bucket into the
 *  shared one. Returns the state the fresh snapshot belongs in. */
function adoptOrg(vpsId: string, orgId: string | null | undefined, from: AccountState, fromKey: string): AccountState {
  const confirmed = profileStatuses.get(statusKey(vpsId, 'claude'))?.account_key;
  if (confirmed) orgId = confirmed;
  else return from; // An organization alone does not identify a person's quota.
  if (!orgId || fromKey === orgId) return from;
  vpsOrg.set(vpsId, orgId);
  const dst = accountState(orgId);
  // Carry the pacing forward so the merge can't hand out a free extra call.
  dst.lastPollAt = Math.max(dst.lastPollAt, from.lastPollAt);
  dst.hardRetryAt = Math.max(dst.hardRetryAt, from.hardRetryAt);
  if (from.live && (!dst.live || from.live.at > dst.live.at)) dst.live = from.live;
  if (fromKey.startsWith('vps:')) accounts.delete(fromKey);
  return dst;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

function normalizeWindow(w: any): AccountUsageWindow | null {
  if (!w || typeof w !== 'object') return null;
  return { utilization: numOrNull(w.utilization), resetsAt: strOrNull(w.resets_at) };
}

/** Map the raw `get_usage` envelope → the client-facing AccountUsage. */
function normalize(raw: AgentUsageResult): AccountUsage {
  const fetchedAt = Date.now();
  if (!raw || !raw.ok) {
    return {
      ok: false,
      fetchedAt,
      error: (raw && (raw as any).error) || 'unknown',
      statusCode: (raw && (raw as any).status_code) ?? null,
    };
  }
  const u = (raw.usage && typeof raw.usage === 'object') ? raw.usage : {};
  const limits: AccountUsageLimit[] | null = Array.isArray(u.limits)
    ? u.limits.map((l: any): AccountUsageLimit => ({
        kind: String(l?.kind ?? ''),
        group: l?.group ?? null,
        percent: numOrNull(l?.percent) ?? 0,
        severity: String(l?.severity ?? 'normal'),
        resetsAt: strOrNull(l?.resets_at),
        scopeModel: l?.scope?.model?.display_name ?? null,
        isActive: Boolean(l?.is_active),
      }))
    : null;
  const eu = (u.extra_usage && typeof u.extra_usage === 'object') ? u.extra_usage : null;
  return {
    ok: true,
    fetchedAt,
    subscriptionType: raw.subscription_type ?? null,
    orgId: raw.org_id ?? null,
    accountKey: (raw as { account_key?: string }).account_key,
    degraded: null,
    fiveHour: normalizeWindow(u.five_hour),
    sevenDay: normalizeWindow(u.seven_day),
    limits,
    extraUsage: eu ? { isEnabled: Boolean(eu.is_enabled), utilization: numOrNull(eu.utilization) } : null,
  };
}

/**
 * Refresh the account-usage gauges for the ACCOUNT that `vpsId` belongs to.
 *
 * Gating, in order (all of it per-ACCOUNT, not per-VPS — see the header):
 *   inflight → Retry-After wall → 2-min floor → soft backoff → steady cadence.
 * `force` (the ↻ button, a session switch) skips the soft backoff and the
 * steady cadence, but NEVER the 2-min floor or a server-dictated Retry-After:
 * retrying inside the server's own wall is guaranteed to 429 again, and each
 * such attempt used to re-cache the error as the widget's state.
 *
 * `steady` marks the background tick, which additionally waits out
 * ACCOUNT_STEADY_MS. Returns the fresh (or cached) snapshot, or null.
 */
export function pollUsageForVps(vpsId: string, opts?: { force?: boolean; steady?: boolean }): Promise<AccountUsage | null> {
  const key = accountKeyFor(vpsId);
  const st = accountState(key);
  const force = opts?.force ?? false;
  const now = Date.now();

  if (st.inflight) {
    // A run is pending. If it's still queued far out on the global slot, don't
    // make this caller (e.g. the GET route) hang on the queue — serve the cache;
    // the fresh result lands via the `account_usage` SSE when the run completes.
    if (st.slotReadyAt - now > 3_000) return Promise.resolve(st.last);
    return st.inflight;
  }
  // Identity first: before this process has heard which account the VPS is
  // on, the poll would land in its private bucket and be discarded when the
  // identity arrives — one wasted call per VPS per hub restart. The account
  // watch polls again the moment its first probe answers.
  if (!profileStatuses.has(statusKey(vpsId, 'claude')) && !identityChecked.has(vpsId)) {
    return Promise.resolve(st.last);
  }
  if (now < st.hardRetryAt) return Promise.resolve(st.last);
  if (now - st.lastPollAt < ACCOUNT_MIN_GAP_MS) return Promise.resolve(st.last);
  if (!force && now < st.softRetryAt) return Promise.resolve(st.last);
  if (opts?.steady && now - st.lastPollAt < ACCOUNT_STEADY_MS) return Promise.resolve(st.last);

  // Rotate the RPC over the account's eligible VPSes: the throttle is keyed on
  // the SOURCE IP, so spreading the calls buys the account N times the budget.
  const candidates = eligibleVpses(key);
  if (!candidates.length) return Promise.resolve(st.last);
  const target = candidates[st.rotate++ % candidates.length];

  const wait = reserveGlobalSlot();
  st.slotReadyAt = Date.now() + wait;

  const run = (async (): Promise<AccountUsage | null> => {
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    let client;
    try { client = getAgentClientForVpsId(target); } catch { return st.last; }
    if (client.status !== 'connected') return st.last; // dropped while queued
    const startedAt = Date.now();
    st.lastPollAt = startedAt;
    let raw: AgentUsageResult;
    try {
      raw = await client.call<AgentUsageResult>('get_usage');
    } catch {
      // RPC timeout / disconnect — a transport failure, not an endpoint
      // verdict: don't burn a backoff over it.
      return st.last;
    }
    const receivedKey = (raw as { account_key?: string | null }).account_key;
    // The identity may have landed while the RPC ran. A reading the agent
    // stamped with that very identity is this account's: adoptOrg folds it in
    // below instead of spending another call. Any other change discards it.
    const keyNow = accountKeyFor(target);
    if (keyNow !== key && !(key.startsWith('vps:') && receivedKey && receivedKey === keyNow)) return st.last;
    const confirmedKey = profileStatuses.get(statusKey(target, 'claude'))?.account_key;
    if (receivedKey !== undefined && confirmedKey && receivedKey !== confirmedKey) {
      await readProfileStatus(target, 'claude', 'default', true).catch(() => {});
      return st.last;
    }
    const usage = normalize(raw);

    if (!usage.ok) {
      st.failStreak = Math.min(st.failStreak + 1, SOFT_BACKOFF_MS.length);
      const retryAfter = (raw && !raw.ok) ? raw.retry_after : undefined;
      if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
        // The exact wall the server gave us (+1s of slack for clock skew).
        st.hardRetryAt = Date.now() + Math.min(retryAfter * 1000, MAX_HARD_BACKOFF_MS) + 1_000;
      } else if (usage.statusCode === 429) {
        // Agent < 0.22.0, or the short burst bucket (which answers
        // `Retry-After: 0` — no information) → escalating guess.
        st.softRetryAt = Date.now() + SOFT_BACKOFF_MS[st.failStreak - 1];
      } else {
        st.softRetryAt = Date.now() + ACCOUNT_MIN_GAP_MS;
      }
      // Never blank working gauges over a transient failure: keep the last good
      // snapshot and just mark it stale, so the widget shows real numbers with
      // an age instead of an error. Only cache the failure itself when there is
      // nothing better to show.
      if (st.last?.ok) {
        st.last = {
          ...st.last,
          degraded: {
            reason: usage.error ?? 'unknown',
            statusCode: usage.statusCode ?? null,
            retryAt: st.hardRetryAt || st.softRetryAt || null,
          },
        };
      } else {
        st.last = usage;
      }
      fanOut(key, st.last);
      return st.last;
    }

    st.failStreak = 0;
    st.hardRetryAt = 0;
    st.softRetryAt = 0;
    // First success for this VPS teaches us its account; its private bucket is
    // folded into the shared one and every sibling VPS is served from here on.
    const dst = adoptOrg(target, usage.orgId, st, key);
    // A live reading that landed while the RPC was in flight is newer than
    // the endpoint's answer: keep it on top.
    const fresh = dst.live && dst.live.at > startedAt ? withLiveWindows(usage, dst.live) : usage;
    dst.last = fresh;
    dst.lastPollAt = Date.now();
    dst.failStreak = 0;
    dst.hardRetryAt = 0;
    dst.softRetryAt = 0;
    const dstKey = accountKeyFor(target);
    fanOut(dstKey, fresh);
    persistSnapshots();
    return fresh;
  })();

  st.inflight = run.finally(() => { st.inflight = null; });
  // Same no-hang rule for the caller that created a long-queued run.
  if (wait > 3_000) return Promise.resolve(st.last);
  return st.inflight;
}

/**
 * Ensure a steady poll loop for a VPS. Idempotent per vpsId (a single interval
 * regardless of how many times the agent reconnects). Called from
 * armAgentClientHooks on every `connected` transition. The tick is cheap and
 * frequent but the ACCOUNT gating decides whether it actually calls out, so N
 * VPSes on one account still produce one poll per ACCOUNT_STEADY_MS between
 * them — not N.
 */
export function armUsageWatch(vpsId: string): void {
  // Hub-owned accounts (§14.115): gauges are polled once per ACCOUNT by the
  // accounts engine; a VPS no longer has a login of its own to poll.
  void vpsId;
  return;
  loadPersisted();
  void pollUsageForVps(vpsId, { steady: true });
  if (timers.has(vpsId)) return;
  const t = setInterval(() => { void pollUsageForVps(vpsId, { steady: true }); }, TICK_MS);
  // Don't keep the event loop alive just for the poll (Node).
  (t as any).unref?.();
  timers.set(vpsId, t);
}

/** Latest cached snapshot for the GET hydration route (may be null/stale). */
export function getUsageSnapshot(vpsId: string): AccountUsage | null {
  return accounts.get(accountKeyFor(vpsId))?.last ?? null;
}

export function usageSnapshotAge(vpsId: string): number {
  const at = accounts.get(accountKeyFor(vpsId))?.last?.fetchedAt ?? 0;
  return at ? Date.now() - at : Infinity;
}

/**
 * Opportunistic refresh a beat after a turn finishes (the quota just moved).
 * Debounced per ACCOUNT so a burst of stops across sibling sessions/VPSes
 * coalesces into one poll. Wired into sessionOps' `stop` handler via
 * setUsagePollTrigger (injection avoids an import cycle).
 */
export function triggerUsagePoll(vpsId: string, profile = 'default'): void {
  if (isGlobalAccountId(profile)) {
    setTimeout(() => void import('@/lib/server/accounts/engine').then((e) => e.pollAccountUsage(profile)), 5_000).unref?.();
    return;
  }
  if (profile !== 'default') {
    const st = accounts.get(profileBucket(vpsId, 'claude', profile));
    if (!st?.live) setTimeout(() => void pollAccountProfileUsage(vpsId, 'claude', profile), 5_000).unref?.();
    return;
  }
  const key = accountKeyFor(vpsId);
  // This account's turns report their 5h/7d windows live; what the poll adds
  // (per-model caps) is the steady tick's job — every extra call feeds the
  // escalating 429 lockouts.
  if (accounts.get(key)?.live) return;
  if (stopDebounce.has(key)) return;
  const t = setTimeout(() => {
    stopDebounce.delete(key);
    void pollUsageForVps(vpsId, {});
  }, 5_000);
  (t as any).unref?.();
  stopDebounce.set(key, t);
}

/** One `windows` entry (fraction + unix seconds) → a gauge window, or null.
 *  An expired window describes a past period, never the current one. */
function liveWindow(w: unknown, now: number): AccountUsageWindow | null {
  if (!w || typeof w !== 'object') return null;
  const { utilization: u, resets_at: r } = w as { utilization?: unknown; resets_at?: unknown };
  if (typeof u !== 'number' || !Number.isFinite(u) || typeof r !== 'number' || !Number.isFinite(r)) return null;
  if (r * 1000 <= now) return null;
  return { utilization: Math.round(u * 1000) / 10, resetsAt: new Date(r * 1000).toISOString() };
}

/** Lay live windows over a snapshot: the headline 5h/7d AND their limits[]
 *  rows, which the popover prefers. Per-model rows are left as polled. */
function withLiveWindows(base: AccountUsage, live: LiveWindows): AccountUsage {
  const byKind: Record<string, AccountUsageWindow | null> = { session: live.fiveHour, weekly_all: live.sevenDay };
  return {
    ...base,
    windowsAt: live.at,
    fiveHour: live.fiveHour ?? base.fiveHour,
    sevenDay: live.sevenDay ?? base.sevenDay,
    limits: base.limits?.map((l) => {
      const w = byKind[l.kind];
      if (!w || w.utilization == null) return l;
      // The endpoint's severity judged the OLD percent; let the widget's
      // thresholds judge a new one.
      return { ...l, percent: w.utilization, resetsAt: w.resetsAt, severity: w.utilization === l.percent ? l.severity : 'normal' };
    }) ?? null,
  };
}

/**
 * Fold a Claude session's live 5h/7d windows (its `rate_limit` event) into
 * the gauges of the account its VPS belongs to. Free and unthrottled: the CLI
 * reads them off its own API responses. Replay feeds old events through here
 * too, so only a reading newer than the one on screen wins. Before any
 * successful poll it builds a windows-only snapshot (fetchedAt 0, no limits).
 */
export function ingestUsageWindows(vpsId: string, windows: unknown, observedAt: number): AccountUsage | null {
  if (!windows || typeof windows !== 'object') return null;
  const now = Date.now();
  const w = windows as Record<string, unknown>;
  const fiveHour = liveWindow(w.five_hour, now);
  const sevenDay = liveWindow(w.seven_day, now);
  if (!fiveHour && !sevenDay) return null;
  const key = accountKeyFor(vpsId);
  const st = accountState(key);
  const at = Math.min(observedAt, now);
  const prev = st.last?.ok ? st.last : null;
  if (prev && at <= Math.max(prev.fetchedAt, prev.windowsAt ?? 0)) return null;
  st.live = { at, fiveHour, sevenDay };
  const failed = st.last && !st.last.ok ? st.last : null;
  const base: AccountUsage = prev ?? {
    ok: true, fetchedAt: 0, subscriptionType: null, orgId: null,
    degraded: failed ? {
      reason: failed.error ?? 'unknown', statusCode: failed.statusCode ?? null,
      retryAt: st.hardRetryAt || st.softRetryAt || null,
    } : null,
    fiveHour: null, sevenDay: null, limits: null, extraUsage: null,
  };
  const next = withLiveWindows(base, st.live);
  st.last = next;
  fanOut(key, next);
  const same = (a?: AccountUsageWindow | null, b?: AccountUsageWindow | null) =>
    a?.utilization === b?.utilization && a?.resetsAt === b?.resetsAt;
  // N sessions report the same move; one write per actual change.
  if (!prev || !same(prev.fiveHour, next.fiveHour) || !same(prev.sevenDay, next.sevenDay)) persistSnapshots();
  return next;
}

// Wire the post-stop trigger into sessionOps (one-directional: sessionOps owns
// the bus + the stop handler, this module owns the poll). Runs at import time;
// autoConnect imports armUsageWatch, so this module is loaded at boot.
setUsagePollTrigger(triggerUsagePoll);
setUsageWindowsHandler((vpsId, windows, atMs) => { ingestUsageWindows(vpsId, windows, atMs); });

// ── Codex account-usage poller (the Codex `/usage` gauges) — §14.58 ──────────
//
// Parallel to the Claude poller above, for VPSes that run Codex. Source: the
// agent's `get_codex_usage` RPC (app-server rate-limit utilization). Emits the
// SAME `account_usage` synthetic event (sessionId = vpsId) but with
// provider='codex' set — the client's UsageMeter routes by provider (a VPS can
// have BOTH gauges). Snapshots are stored in a separate per-VPS map so the GET
// hydration route can return {usage (claude), codexUsage (codex)}. Best-effort;
// never throws. Login-state discovery is a side effect (vps.codexLoggedIn).

const cg = globalThis as unknown as { _codexUsageWatch?: Map<string, VpsUsageState> };
if (!cg._codexUsageWatch) cg._codexUsageWatch = new Map();
const codexStates: Map<string, VpsUsageState> = cg._codexUsageWatch;

function codexStateFor(vpsId: string): VpsUsageState {
  let st = codexStates.get(vpsId);
  if (!st) {
    // slotReadyAt unused here: the Codex poll hits the agent's LOCAL app-server,
    // not Anthropic's per-account endpoint — no global slot needed.
    st = { timer: null, last: null, lastPollAt: 0, inflight: null, slotReadyAt: 0, backoffUntil: 0, stopDebounce: null };
    codexStates.set(vpsId, st);
  }
  return st;
}

/** Normalize one Codex rate-limit window → AccountUsageWindow. resets_at is
 *  unix SECONDS from the agent → ISO string. */
function normalizeCodexWindow(w: CodexRateWindow | null | undefined): AccountUsageWindow | null {
  if (!w) return null;
  const utilization = numOrNull(w.used_percent);
  const resetsAt = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)
    ? new Date(w.resets_at * 1000).toISOString()
    : null;
  if (utilization === null && resetsAt === null) return null;
  return { utilization, resetsAt };
}

/** Map the raw `get_codex_usage` envelope → the client-facing AccountUsage
 *  (provider='codex'). Codex exposes rate-limit windows only — no per-model
 *  `limits[]` / `extra_usage` like Anthropic's endpoint. */
function normalizeCodex(raw: AgentCodexUsageResult): AccountUsage {
  const fetchedAt = Date.now();
  if (!raw || !raw.ok) {
    return {
      ok: false,
      provider: 'codex',
      fetchedAt,
      error: (raw && (raw as { error?: string }).error) || 'unknown',
      statusCode: null,
    };
  }
  return {
    ok: true,
    provider: 'codex',
    fetchedAt,
    subscriptionType: raw.plan_type ?? null,
    accountKey: (raw as { account_key?: string }).account_key,
    fiveHour: normalizeCodexWindow(raw.five_hour),
    sevenDay: normalizeCodexWindow(raw.seven_day),
    limits: null,
    extraUsage: null,
  };
}

function pushField(obj: Record<string, unknown>, snake: string, camel: string): unknown {
  return obj[snake] ?? obj[camel];
}

/** Normalize one AccountRateLimitsUpdated payload from the app-server FIFO.
 * Generated SDK models currently dump snake_case; accepting camelCase too
 * keeps this path tolerant of a future alias/default change. */
function pushedCodexWindow(value: unknown): CodexRateWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const w = value as Record<string, unknown>;
  const used = numOrNull(pushField(w, 'used_percent', 'usedPercent'));
  const resets = numOrNull(pushField(w, 'resets_at', 'resetsAt'));
  const minutes = numOrNull(pushField(w, 'window_duration_mins', 'windowDurationMins'))
    ?? numOrNull(pushField(w, 'window_minutes', 'windowMinutes'));
  if (used === null && resets === null) return null;
  return { used_percent: used, resets_at: resets, window_minutes: minutes };
}

/** Consume a pushed rate-limit snapshot without another RPC. Polling remains
 * the cold-start/offline fallback; a running Codex thread now updates gauges
 * immediately when app-server announces a change. */
export function ingestCodexUsagePush(vpsId: string, detail: unknown, emit = true): AccountUsage | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  // Every model bucket is pushed on the same FIFO. Only the account bucket
  // belongs in the headline gauges; Spark's unused quota is often 0/0.
  // Older app-servers omit the id on their single account bucket.
  const limitId = pushField(d, 'limit_id', 'limitId');
  if (limitId != null && limitId !== 'codex') return null;
  const windows = [pushedCodexWindow(d.primary), pushedCodexWindow(d.secondary)]
    .filter((w): w is CodexRateWindow => w !== null);
  if (windows.length === 0) return null;
  let fiveHour: CodexRateWindow | null = null;
  let sevenDay: CodexRateWindow | null = null;
  for (const w of windows) {
    if (w.window_minutes != null && w.window_minutes <= 360) fiveHour = w;
    else sevenDay = w;
  }
  const raw: AgentCodexUsageResult = {
    ok: true,
    provider: 'codex',
    plan_type: strOrNull(pushField(d, 'plan_type', 'planType')),
    five_hour: fiveHour,
    seven_day: sevenDay,
    windows,
    fetched_at: Date.now() / 1000,
  };
  const usage = normalizeCodex(raw);
  const st = codexStateFor(vpsId);
  st.last = usage;
  st.lastPollAt = Date.now();
  if (emit) try { emitGlobalAccountUsage(vpsId, usage); } catch {}
  return usage;
}

/** Best-effort classification of a codex-usage failure as an auth problem
 *  (→ mark vps.codexLoggedIn=0). The agent returns a free-form
 *  "ExcType: message" string, so we keyword-match. A non-auth failure
 *  (transient app-server error) leaves the login flag untouched. */
function looksLikeCodexAuthFailure(err: string | null | undefined): boolean {
  if (!err) return false;
  return /auth|credential|login|logged|token|unauthor|401|no account|sign[\s-]?in/i.test(err);
}

function setCodexLoggedIn(vpsId: string, val: 0 | 1, current: number | null): void {
  // §14.115: the login columns mirror the hub's accounts (accounts engine).
  void vpsId; void val; void current;
  return;
  if (current === val) return; // no churn
  try {
    db.update(vpsTable)
      .set({ codexLoggedIn: val, codexLoggedInCheckedAt: Math.floor(Date.now() / 1000) })
      .where(eq(vpsTable.id, vpsId)).run();
  } catch { return; }
  // Every VPS write owes its `vps_status` (§14.52, V1): real stored values.
  emitGlobalVpsRuntimeFromDb(vpsId);
}

/**
 * Poll one VPS's Codex account usage. Gated on: connected agent + the agent's
 * LIVE hello reporting codex_available (avoids a first-connect DB-write ordering
 * race — hello is set before the DB persist) + MIN_GAP + 429 backoff. When not
 * forced, also skips VPSes we've confirmed are NOT logged into Codex
 * (codexLoggedIn===0) so we don't hammer the app-server. Caches + broadcasts on
 * success. Discovers/persists the login state as a side effect. Returns the
 * fresh (or cached) snapshot, or null when it couldn't/shouldn't poll.
 */
export function pollCodexUsageForVps(vpsId: string, opts?: { force?: boolean }): Promise<AccountUsage | null> {
  const st = codexStateFor(vpsId);
  const force = opts?.force ?? false;
  const now = Date.now();
  if (st.inflight) return st.inflight;
  if (!force) {
    if (now - st.lastPollAt < MIN_GAP_MS) return Promise.resolve(st.last);
    if (now < st.backoffUntil) return Promise.resolve(st.last);
  }

  const run = (async (): Promise<AccountUsage | null> => {
    let client;
    try { client = getAgentClientForVpsId(vpsId); } catch { return st.last; }
    if (client.status !== 'connected') return st.last;
    // Live availability from hello (set before the DB persist → no first-connect
    // race). Old agents (< 0.15.0) omit codex_available → falsy → skip.
    if (!client.hello?.codex_available) return st.last;

    // Read the current login flag: skip the steady poll once we've confirmed
    // NOT logged in (a forced poll — connect / GET route — still re-checks).
    let loggedIn: number | null = null;
    try {
      const [row] = db.select({ loggedIn: vpsTable.codexLoggedIn })
        .from(vpsTable).where(eq(vpsTable.id, vpsId)).all();
      loggedIn = row?.loggedIn ?? null;
    } catch { loggedIn = null; }
    if (!force && loggedIn === 0) return st.last;

    const identityBeforePoll = profileStatuses.get(statusKey(vpsId, "codex"))?.account_key;
    const snapshotBeforePoll = st.last;
    st.lastPollAt = Date.now();
    let raw: AgentCodexUsageResult;
    try {
      raw = await client.call<AgentCodexUsageResult>('get_codex_usage');
    } catch {
      return st.last; // RPC timeout / disconnect / method-not-found → keep last
    }
    if (identityBeforePoll !== profileStatuses.get(statusKey(vpsId, "codex"))?.account_key) return st.last;
    const receivedKey = (raw as { account_key?: string | null }).account_key;
    if (receivedKey !== undefined && identityBeforePoll && receivedKey !== identityBeforePoll) {
      await readProfileStatus(vpsId, 'codex', 'default', true).catch(() => {});
      return st.last;
    }
    // A live push received during the RPC is newer than its captured reading.
    if (st.last !== snapshotBeforePoll) return st.last;
    let usage = normalizeCodex(raw);
    // Login-state side effect: ok ⇒ logged in; a clear auth failure ⇒ not.
    if (raw?.ok) {
      setCodexLoggedIn(vpsId, 1, loggedIn);
    } else if (looksLikeCodexAuthFailure((raw as { error?: string })?.error)) {
      setCodexLoggedIn(vpsId, 0, loggedIn);
    }
    if (usage.ok && !usage.fiveHour && !usage.sevenDay) {
      usage = { ok: false, provider: 'codex', fetchedAt: usage.fetchedAt, error: 'usage_unavailable' };
    }
    if (!usage.ok && st.last?.ok) {
      usage = {
        ...st.last,
        degraded: { reason: usage.error ?? 'unknown', retryAt: Date.now() + POLL_INTERVAL_MS },
      };
    }
    st.last = usage;
    try { emitGlobalAccountUsage(vpsId, usage); } catch {}
    return usage;
  })();

  st.inflight = run.finally(() => { st.inflight = null; });
  return st.inflight;
}

/**
 * Ensure a steady Codex-usage poll loop for a VPS. Idempotent per vpsId. Called
 * from armAgentClientHooks on `connected` for Codex-capable VPSes: immediate
 * forced poll (fresh gauges + login discovery) + install the interval once.
 */
export function armCodexUsageWatch(vpsId: string): void {
  // §14.115: see armUsageWatch.
  void vpsId;
  return;
  const st = codexStateFor(vpsId);
  void pollCodexUsageForVps(vpsId, { force: true });
  if (st.timer) return;
  st.timer = setInterval(() => { void pollCodexUsageForVps(vpsId, {}); }, POLL_INTERVAL_MS);
  (st.timer as any).unref?.();
}

/** Latest cached Codex snapshot for the GET hydration route (may be null/stale). */
export function getCodexUsageSnapshot(vpsId: string): AccountUsage | null {
  return codexStates.get(vpsId)?.last ?? null;
}

export function codexUsageSnapshotAge(vpsId: string): number {
  const at = codexStates.get(vpsId)?.last?.fetchedAt ?? 0;
  return at ? Date.now() - at : Infinity;
}

/** Opportunistic Codex-usage refresh a beat after a Codex turn finishes.
 *  Debounced; respects MIN_GAP. Wired into sessionOps' `stop` handler (only
 *  fired for kind==='codex' sessions) via setCodexUsagePollTrigger. */
export function triggerCodexUsagePoll(vpsId: string, profile = 'default'): void {
  if (isGlobalAccountId(profile)) {
    setTimeout(() => void import('@/lib/server/accounts/engine').then((e) => e.pollAccountUsage(profile)), 2_500).unref?.();
    return;
  }
  if (profile !== 'default') {
    setTimeout(() => void pollAccountProfileUsage(vpsId, 'codex', profile), 2_500).unref?.();
    return;
  }
  const st = codexStateFor(vpsId);
  if (st.stopDebounce) return;
  st.stopDebounce = setTimeout(() => {
    st.stopDebounce = null;
    void pollCodexUsageForVps(vpsId, {});
  }, 2500);
  (st.stopDebounce as any).unref?.();
}

// ── Per-provider usage adapters — THE seam ──────────────────────────────────
// The POLLING stays per-provider on purpose: Claude's is account-scoped with
// org-id grouping and Retry-After walls (§14.72), Codex's reads its own
// app-server rate-limit windows (§14.59). Only the LOOKUP is unified, so every
// consumer (the GET route, the reset resolver) stops asking "which provider is
// this" and a new backend registers once. `Record` over the union ⇒ a missing
// adapter is a compile error, not silently absent gauges.
export type ProviderUsageAdapter = {
  snapshot: (vpsId: string) => AccountUsage | null;
  ageMs: (vpsId: string) => number;
  poll: (vpsId: string, opts: { force?: boolean }) => Promise<AccountUsage | null>;
  /** Whether a cached snapshot is good enough to skip a poll. Claude counts a
   *  cached FAILURE as "nothing to show" so the ↻ can recover it (§14.72). */
  needsForce: (cached: AccountUsage | null) => boolean;
};

export const PROVIDER_USAGE: Record<SessionProvider, ProviderUsageAdapter> = {
  claude: {
    snapshot: getUsageSnapshot,
    ageMs: usageSnapshotAge,
    poll: (vpsId, opts) => pollUsageForVps(vpsId, opts),
    needsForce: (cached) => !cached || !cached.ok || !!cached.degraded,
  },
  codex: {
    snapshot: getCodexUsageSnapshot,
    ageMs: codexUsageSnapshotAge,
    poll: (vpsId, opts) => pollCodexUsageForVps(vpsId, opts),
    needsForce: (cached) => !cached,
  },
  cursor: {
    // Cursor reports per-AGENT token counts and dollar cost (`get_usage`), not
    // the account-level rate-limit WINDOWS these gauges render (§14.58/72).
    // Answering "no snapshot" is the honest result: the widget shows nothing
    // rather than a meter whose scale does not exist. Per-turn tokens still
    // reach the transcript through the `turn_usage` event (`turnUsage` is a
    // native capability), which is the part that has a real meaning here.
    snapshot: () => null,
    ageMs: () => Infinity,
    poll: async () => null,
    needsForce: () => false,
  },
  // agy serves no quota read yet (its `_antigravity/quota` answers -32601),
  // so there are no windows to draw; per-turn tokens still ride `turn_usage`.
  antigravity: {
    snapshot: () => null,
    ageMs: () => Infinity,
    poll: async () => null,
    needsForce: () => false,
  },
};

/** Latest cached gauges for one (VPS, provider), whatever the mechanism. */
export function providerUsageSnapshot(
  vpsId: string, p: SessionProvider,
): AccountUsage | null {
  return PROVIDER_USAGE[p].snapshot(vpsId);
}

/** `announce` = the login really moved. A process's FIRST sight of an
 *  identity (`{ firstSighting }`) announces only when it differs from the
 *  identity persisted before it (Claude default: the saved VPS→account map;
 *  extra profile: `priorKey` from its row) — a same-login marker would outdate
 *  the account's own good snapshot, a changed one must evict the old gauges. */
export function invalidateAccountProfileUsage(vpsId: string, provider: SessionProvider, profile: string, accountKey: string | null,
  announce: boolean | { firstSighting: true; priorKey?: string | null } = true): void {
  if (typeof announce === 'object') {
    let prior = announce.priorKey ?? null;
    if (provider === 'claude' && profile === DEFAULT_ACCOUNT_PROFILE) { loadPersisted(); prior = vpsOrg.get(vpsId) ?? null; }
    announce = !!prior && prior !== accountKey;
  }
  if (provider === 'claude' && profile === DEFAULT_ACCOUNT_PROFILE) {
    loadPersisted();
    vpsOrg.delete(vpsId);
    if (accountKey) vpsOrg.set(vpsId, accountKey);
    accounts.delete(`vps:${vpsId}`);
    persistSnapshots();
  }
  if (provider === 'codex') {
    const key = profile === DEFAULT_ACCOUNT_PROFILE ? vpsId : profileUsageKey(vpsId, provider, profile);
    const st = codexStates.get(key);
    if (st) { st.last = null; st.lastPollAt = 0; }
  }
  if (!announce) return;
  emitGlobalAccountUsage(vpsId, { ok: false, provider, accountProfile: profile, accountKey,
    fetchedAt: Date.now(), error: 'account_changed' });
}

function profileBucket(vpsId: string, provider: SessionProvider, profile: string): string {
  return profileStatuses.get(statusKey(vpsId, provider, profile))?.account_key
    ?? profileUsageKey(vpsId, provider, profile);
}

export function getAccountProfileUsage(vpsId: string, provider: SessionProvider, profile = DEFAULT_ACCOUNT_PROFILE): AccountUsage | null {
  if (isGlobalAccountId(profile)) return globalAccountUsage(profile);
  const snapshot = profile === DEFAULT_ACCOUNT_PROFILE ? PROVIDER_USAGE[provider].snapshot(vpsId)
    : provider === 'claude' ? accounts.get(profileBucket(vpsId, provider, profile))?.last
    : codexStates.get(profileUsageKey(vpsId, provider, profile))?.last;
  return snapshot ? { ...snapshot, provider, accountProfile: profile,
    accountKey: profileStatuses.get(statusKey(vpsId, provider, profile))?.account_key ?? null } : null;
}

export async function pollAccountProfileUsage(vpsId: string, provider: SessionProvider, profile = DEFAULT_ACCOUNT_PROFILE,
  opts: { force?: boolean; steady?: boolean } = {}): Promise<AccountUsage | null> {
  if (isGlobalAccountId(profile)) {
    const engine = await import('@/lib/server/accounts/engine');
    return engine.pollAccountUsage(profile, opts);
  }
  if (profile === DEFAULT_ACCOUNT_PROFILE) {
    await PROVIDER_USAGE[provider].poll(vpsId, opts);
    return getAccountProfileUsage(vpsId, provider, profile);
  }
  if (provider === 'cursor' || provider === 'antigravity') return null;
  const auth = profileStatuses.get(statusKey(vpsId, provider, profile));
  if (!auth?.logged_in) return getAccountProfileUsage(vpsId, provider, profile);
  const bucket = profileBucket(vpsId, provider, profile);
  const st = provider === 'claude' ? accountState(bucket) : codexStateFor(profileUsageKey(vpsId, provider, profile));
  if (st.inflight) {
    if (provider === 'claude' && st.slotReadyAt - Date.now() > 3_000) return getAccountProfileUsage(vpsId, provider, profile);
    await st.inflight;
    return getAccountProfileUsage(vpsId, provider, profile);
  }
  const now = Date.now();
  const floor = provider === 'claude' ? ACCOUNT_MIN_GAP_MS : MIN_GAP_MS;
  const cadence = provider === 'claude' ? ACCOUNT_STEADY_MS : POLL_INTERVAL_MS;
  if (now - st.lastPollAt < floor || (opts.steady && now - st.lastPollAt < cadence)
      || (provider === 'claude' && now < (st as AccountState).hardRetryAt)) return getAccountProfileUsage(vpsId, provider, profile);
  const keyBefore = auth.account_key;
  const wait = provider === 'claude' ? reserveGlobalSlot() : 0;
  st.slotReadyAt = Date.now() + wait;
  const run = (async () => {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (profileStatuses.get(statusKey(vpsId, provider, profile))?.account_key !== keyBefore) return null;
    const client = getAgentClientForVpsId(vpsId);
    if (client.status !== 'connected') return st.last;
    st.lastPollAt = Date.now();
    try {
      const raw = await client.call<any>(provider === 'claude' ? 'get_usage' : 'get_codex_usage', { account_profile: profile });
      // Every agent that knows profiles stamps the answer; an unstamped one
      // read the DEFAULT login and must never fill this profile's bucket.
      if (raw?.account_profile !== profile) return st.last;
      if (raw.account_key !== undefined && raw.account_key !== keyBefore) {
        await readProfileStatus(vpsId, provider, profile, true).catch(() => {});
        return null;
      }
      if (profileStatuses.get(statusKey(vpsId, provider, profile))?.account_key !== keyBefore) return null;
      let next = provider === 'claude' ? normalize(raw) : normalizeCodex(raw);
      if (!raw?.ok && provider === 'claude') {
        (st as AccountState).hardRetryAt = Date.now() + Math.max(ACCOUNT_MIN_GAP_MS, (raw?.retry_after ?? 300) * 1000);
      }
      if (!next.ok && st.last?.ok) next = { ...st.last, degraded: { reason: next.error ?? 'unknown' } };
      next = { ...next, provider, accountProfile: profile, accountKey: keyBefore };
      st.last = next;
      if (provider === 'claude') { fanOut(bucket, next); persistSnapshots(); }
      else emitGlobalAccountUsage(vpsId, next);
      return next;
    } catch { return st.last; }
  })();
  st.inflight = run.finally(() => { st.inflight = null; });
  if (wait > 3_000) return getAccountProfileUsage(vpsId, provider, profile);
  await st.inflight;
  return getAccountProfileUsage(vpsId, provider, profile);
}

/** Whether a live reading belongs to another login than the profile's
 *  verified one. `undefined` = an old agent, `null` = a session whose own
 *  identity probe failed: neither is evidence of ANOTHER account. */
function fromOtherAccount(observed: { logged_in?: boolean; account_key?: string | null } | undefined,
  accountKey: string | null | undefined): boolean {
  if (!observed || accountKey === undefined) return false;
  if (!observed.logged_in) return true;
  return accountKey !== null && observed.account_key !== accountKey;
}

export function ingestProfileUsageWindows(vpsId: string, windows: unknown, at: number, profile = DEFAULT_ACCOUNT_PROFILE, accountKey?: string | null): void {
  if (isGlobalAccountId(profile)) { void import('@/lib/server/accounts/engine').then((e) => e.ingestAccountWindows(profile, windows, at)); return; }
  const observed = profileStatuses.get(statusKey(vpsId, 'claude', profile));
  if (fromOtherAccount(observed, accountKey)) return;
  if (profile === DEFAULT_ACCOUNT_PROFILE) { ingestUsageWindows(vpsId, windows, at); return; }
  if (!observed?.logged_in) return;
  const w = windows as Record<string, unknown>;
  const fiveHour = liveWindow(w?.five_hour, Date.now());
  const sevenDay = liveWindow(w?.seven_day, Date.now());
  if (!fiveHour && !sevenDay) return;
  const key = profileBucket(vpsId, 'claude', profile);
  const st = accountState(key);
  if (at <= Math.max(st.last?.fetchedAt ?? 0, st.last?.windowsAt ?? 0)) return;
  st.live = { at, fiveHour, sevenDay };
  st.last = withLiveWindows(st.last?.ok ? st.last : { ok: true, fetchedAt: 0 }, st.live);
  fanOut(key, st.last);
  persistSnapshots();
}

export function ingestProfileCodexPush(vpsId: string, detail: unknown, profile = DEFAULT_ACCOUNT_PROFILE, accountKey?: string | null): void {
  if (isGlobalAccountId(profile)) { void import('@/lib/server/accounts/engine').then((e) => e.ingestAccountCodexPush(profile, detail)); return; }
  const observed = profileStatuses.get(statusKey(vpsId, 'codex', profile));
  if (fromOtherAccount(observed, accountKey)) return;
  if (profile === DEFAULT_ACCOUNT_PROFILE) { ingestCodexUsagePush(vpsId, detail); return; }
  // Reuse normalization while isolating the profile's cache and SSE address.
  const key = profileUsageKey(vpsId, 'codex', profile);
  const result = ingestCodexUsagePush(key, detail, false);
  if (result) emitGlobalAccountUsage(vpsId, { ...result, accountProfile: profile, accountKey: observed?.account_key });
}

setCodexUsagePollTrigger(triggerCodexUsagePoll);
setCodexUsagePushHandler(ingestProfileCodexPush);
setUsageWindowsHandler(ingestProfileUsageWindows);
setUsageResetResolver((vpsId, kind, profile = 'default') => {
  const snapshot = getAccountProfileUsage(vpsId, asSessionProvider(kind), profile);
  if (!snapshot?.ok) return null;
  const exhausted: number[] = [];
  const future: number[] = [];
  const add = (percent: number | null | undefined, reset: string | null | undefined) => {
    const at = reset ? Date.parse(reset) : NaN;
    if (!Number.isFinite(at) || at < Date.now() - 60_000) return;
    (percent != null && percent >= 100 ? exhausted : future).push(at);
  };
  add(snapshot.fiveHour?.utilization, snapshot.fiveHour?.resetsAt);
  add(snapshot.sevenDay?.utilization, snapshot.sevenDay?.resetsAt);
  for (const limit of snapshot.limits ?? []) add(limit.percent, limit.resetsAt);
  return exhausted.length ? Math.max(...exhausted) : future.length ? Math.min(...future) : null;
});

// ── Shared with the accounts engine (§14.115) ────────────────────────────────
export const normalizeClaudeUsage = normalize;
export const normalizeCodexUsage = normalizeCodex;
export const layLiveWindows = withLiveWindows;
export function liveUsageWindows(windows: unknown, observedAt: number): LiveWindows | null {
  if (!windows || typeof windows !== 'object') return null;
  const now = Date.now();
  const w = windows as Record<string, unknown>;
  const fiveHour = liveWindow(w.five_hour, now);
  const sevenDay = liveWindow(w.seven_day, now);
  if (!fiveHour && !sevenDay) return null;
  return { at: Math.min(observedAt, now), fiveHour, sevenDay };
}

/** A global account's cached gauges, read straight from the engine's
 *  process-wide state (importing the engine here would be a cycle). */
function globalAccountUsage(id: string): AccountUsage | null {
  const last = (globalThis as unknown as { _accountsEngine?: { usage: Map<string, { last: AccountUsage | null }> } })
    ._accountsEngine?.usage.get(id)?.last;
  const row = getAccountRow(id);
  return row && last ? { ...last, provider: row.provider as SessionProvider, accountProfile: row.id, accountKey: row.accountKey, scope: 'account' } : null;
}
