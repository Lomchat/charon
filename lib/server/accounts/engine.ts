import 'server-only';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, providerAccounts, vps as vpsTable } from '@/lib/db';
import { SESSION_PROVIDERS, providerBackendState, providerLoginPatch, type SessionProvider } from '@/lib/sessionCapabilities';
import type { AccountResetOutcome, AccountUsage } from '@/lib/server/hub/types';
import type { AccountLoginAttempt, ProviderAccount } from '@/lib/providerAccounts';
import type { AgentClient } from '@/lib/server/agent/AgentClient';
import { getAgentClientForVpsId, listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { ANTIGRAVITY_QUOTA_POOLS, providerName } from '@/lib/providerText';
import { emitGlobalAccountProfiles, emitGlobalHubAccountUsage, emitGlobalVpsRuntimeFromDb } from '@/lib/server/agent/sessionOps';
import {
  accountKeyFor, agentAccount, getAccountRow, listAccountRows, newAccountId, openSecret, publicAccounts, sealSecret,
  type AccountRow, type AntigravitySecret, type ClaudeSecret, type CodexSecret, type GrokSecret,
} from './store';
import {
  ProviderHttpError, claudeAuthorize, claudeClaimReset, claudeExchange, claudeProfile, claudeRefresh, claudeSecretFrom, claudeUsage, claudePlan,
  codexConsumeReset, codexDevicePoll, codexDeviceStart, codexIdentity, codexRefresh, codexResetCredits, codexUsage,
  type ClaudeAuthorize, type CodexDevice,
} from './oauth';
import { recordAccountGauges, recordAccountReset } from '@/lib/server/usage/store';
import { claudeClaimOutcome, claudeResets, codexClaimOutcome, codexResets, spendGrant } from './resets';

/**
 * Hub-owned accounts, the live half (CLAUDE.md §14.115): sign-in attempts, the
 * refresh loop (the ONLY place a login rotates), pushing the short-lived part
 * to every agent, the per-ACCOUNT usage gauges and the VPS launcher columns.
 *
 * ⚠ A Claude refresh REVOKES the previous access token at once: persist, then
 * push to every connected agent in the same breath (an agent reached later
 * answers 401 until its push — it recovers in-process, no restart).
 */

// ── Process-wide state (§14.106) ─────────────────────────────────────────────

type Attempt = {
  id: string; provider: SessionProvider; accountId: string | null; createdAt: number;
  kind: 'code' | 'device' | 'link';
  url: string; userCode?: string;
  phase: 'pending' | 'verifying' | 'success' | 'error';
  error?: string; account?: ProviderAccount;
  claude?: ClaudeAuthorize; codex?: CodexDevice;
  grok?: { vpsId: string; loginId: string };
  /** Antigravity: the agy process holding the link's verifier (one VPS). */
  agy?: { vpsId: string; loginId: string };
  cancelled?: boolean;
};
type UsageState = {
  last: AccountUsage | null; lastPollAt: number; hardRetryAt: number; inflight: Promise<AccountUsage | null> | null;
  /** Codex reset credits in detail, re-read when their count moves or this ages (§14.126). */
  creditDetails?: { body: unknown; count: number; at: number } | null;
};
export type ResetClaim = { outcome: AccountResetOutcome; reason: string | null; usage: AccountUsage | null };
type EngineState = {
  attempts: Map<string, Attempt>;
  refreshing: Map<string, Promise<AccountRow | undefined>>;
  usage: Map<string, UsageState>;
  timer: ReturnType<typeof setInterval> | null;
  pushFailures: Map<string, number>;
  /** One reset claim in flight per account: a double click spends ONE. */
  claims?: Map<string, Promise<ResetClaim>>;
};
const g = globalThis as unknown as { _accountsEngine?: EngineState };
const state: EngineState = g._accountsEngine ??= {
  attempts: new Map(), refreshing: new Map(), usage: new Map(), timer: null, pushFailures: new Map(), claims: new Map(),
};
state.claims ??= new Map();

const ATTEMPT_TTL_MS = 20 * 60_000;
const TICK_MS = 60_000;
/** Claude access tokens live 8h: refresh with this much left. */
const CLAUDE_REFRESH_LEAD_MS = 75 * 60_000;
/** Codex access tokens live 10 days: refresh with this much left. */
const CODEX_REFRESH_LEAD_MS = 3 * 86_400_000;
const REFRESH_RETRY_MS = 5 * 60_000;
const USAGE_STEADY_MS: Record<SessionProvider, number> = {
  // Antigravity, Grok Build: each reading starts their CLI on one VPS (~3 s).
  claude: 10 * 60_000, codex: 5 * 60_000, grok: 10 * 60_000, antigravity: 10 * 60_000,
};
const USAGE_MIN_GAP_MS = 2 * 60_000;

// ── Public reads ─────────────────────────────────────────────────────────────

export function listProviderAccounts(): ProviderAccount[] {
  return publicAccounts();
}

export function providerAccountsFor(provider: SessionProvider): ProviderAccount[] {
  return publicAccounts().filter((a) => a.provider === provider);
}

export function emitAccountsChanged(): void {
  try { emitGlobalAccountProfiles('global'); } catch { /* bus is best-effort */ }
}

// ── Persisting a sign-in ─────────────────────────────────────────────────────

type AccountSecretOf = ClaudeSecret | CodexSecret | GrokSecret | AntigravitySecret;

type Identity = { email: string | null; displayName: string | null; organization: string | null; plan: string | null;
  accountKey: string | null; accessExpiresAt: number | null; loginExpiresAt: number | null; earliestRefreshAt?: number | null };

/** Insert a new account, or — same provider + identity, or the account being
 *  re-signed — replace its credentials. Returns the stored row. */
function saveLogin(provider: SessionProvider, secret: AccountSecretOf, id: Identity, reloginId: string | null): AccountRow {
  const rows = listAccountRows();
  const existing = (reloginId ? rows.find((r) => r.id === reloginId && r.provider === provider) : undefined)
    ?? (id.accountKey ? rows.find((r) => r.provider === provider && r.accountKey === id.accountKey) : undefined);
  const now = Date.now();
  const values = {
    email: id.email, displayName: id.displayName, organization: id.organization, plan: id.plan, accountKey: id.accountKey,
    credentials: sealSecret(secret), accessExpiresAt: id.accessExpiresAt, loginExpiresAt: id.loginExpiresAt,
    earliestRefreshAt: id.earliestRefreshAt ?? null, lastRefreshAt: now, status: 'ok', lastError: null,
  };
  if (existing) {
    // Another row may already own this identity (re-signing account A into
    // account B's login): keep ONE row per login — the re-signed one wins.
    const clash = id.accountKey ? rows.find((r) => r.id !== existing.id && r.provider === provider && r.accountKey === id.accountKey) : undefined;
    db.transaction((tx) => {
      if (clash) tx.delete(providerAccounts).where(eq(providerAccounts.id, clash.id)).run();
      tx.update(providerAccounts).set(values).where(eq(providerAccounts.id, existing.id)).run();
    });
    if (clash) void removeFromAgents(clash);
    return getAccountRow(existing.id)!;
  }
  const position = rows.filter((r) => r.provider === provider).reduce((m, r) => Math.max(m, r.position + 1), 0);
  const fresh = newAccountId();
  db.insert(providerAccounts).values({ id: fresh, provider, name: '', position, ...values }).run();
  return getAccountRow(fresh)!;
}

async function afterLogin(row: AccountRow): Promise<ProviderAccount> {
  await pushToAgents([row]);
  syncVpsLoginColumns();
  emitAccountsChanged();
  void pollAccountUsage(row.id, { force: true }).catch(() => {});
  try { (await import('./migration')).scheduleMigration(); } catch { /* migration is best-effort, retried on tick */ }
  return publicAccounts().find((a) => a.id === row.id)!;
}

// ── Sign-in attempts ─────────────────────────────────────────────────────────

function sweepAttempts(): void {
  const now = Date.now();
  for (const [id, a] of state.attempts) if (now - a.createdAt > ATTEMPT_TTL_MS) {
    a.cancelled = true;
    state.attempts.delete(id);
    if (a.grok) void cancelGrokAgentLogin(a.grok).catch(() => {});
    if (a.agy) void cancelAgyLogin(a.agy).catch(() => {});
  }
}

export type AttemptView = AccountLoginAttempt;

function view(a: Attempt): AttemptView {
  return { id: a.id, provider: a.provider, kind: a.kind, url: a.url, userCode: a.userCode, phase: a.phase, error: a.error,
    account: a.account, accountId: a.accountId };
}

export async function startLogin(provider: SessionProvider, accountId: string | null): Promise<AttemptView> {
  sweepAttempts();
  if (accountId) {
    const row = getAccountRow(accountId);
    if (!row || row.provider !== provider) throw new Error('Unknown account');
  }
  const base = { id: randomUUID(), provider, accountId, createdAt: Date.now(), phase: 'pending' as const };
  let attempt: Attempt;
  if (provider === 'claude') {
    const claude = claudeAuthorize();
    attempt = { ...base, kind: 'code', url: claude.url, claude };
  } else if (provider === 'codex') {
    const codex = await codexDeviceStart();
    attempt = { ...base, kind: 'device', url: codex.url, userCode: codex.userCode, codex };
    void pollCodexDevice(attempt);
  } else if (provider === 'antigravity') {
    // Claude's shape (a link, then the code the landing page shows), run by
    // an agent: only the agy process that printed the link can redeem it.
    const agy = await startAgyLogin();
    attempt = { ...base, kind: 'code', url: agy.url, agy: { vpsId: agy.vpsId, loginId: agy.loginId } };
  } else {
    const grok = await startGrokAgentLogin();
    attempt = { ...base, kind: 'link', url: grok.url, grok: { vpsId: grok.vpsId, loginId: grok.loginId } };
    void pollGrokAgentLogin(attempt);
  }
  state.attempts.set(attempt.id, attempt);
  return view(attempt);
}

export function loginStatus(attemptId: string): AttemptView | null {
  const a = state.attempts.get(attemptId);
  return a ? view(a) : null;
}

export async function cancelLogin(attemptId: string): Promise<void> {
  const a = state.attempts.get(attemptId);
  if (!a) return;
  a.cancelled = true;
  state.attempts.delete(attemptId);
  if (a.grok && a.phase === 'pending') await cancelGrokAgentLogin(a.grok).catch(() => {});
  if (a.agy && a.phase !== 'success') await cancelAgyLogin(a.agy).catch(() => {});
}

export async function submitLoginCode(attemptId: string, code: string): Promise<AttemptView> {
  const a = state.attempts.get(attemptId);
  if (a?.provider === 'antigravity' && a.agy) return submitAgyCode(a, code);
  if (!a || a.provider !== 'claude' || !a.claude) throw new Error('This sign-in attempt is over — start again.');
  if (a.phase === 'verifying' || a.phase === 'success') return view(a);
  a.phase = 'verifying'; a.error = undefined;
  try {
    const now = Date.now();
    const tokens = await claudeExchange(code, a.claude);
    const profile = await claudeProfile(tokens.access_token);
    const secret = claudeSecretFrom(tokens, now, undefined, profile);
    const row = saveLogin('claude', secret, {
      email: profile.account?.email ?? tokens.account?.email_address ?? null,
      displayName: profile.account?.display_name ?? null,
      organization: profile.organization?.name ?? null,
      plan: profile.organization?.plan_display_name ?? claudePlan(profile),
      accountKey: accountKeyFor('claude', { accountUuid: profile.account?.uuid, organizationUuid: profile.organization?.uuid }),
      accessExpiresAt: secret.expiresAt, loginExpiresAt: secret.refreshTokenExpiresAt ?? null,
    }, a.accountId);
    a.account = await afterLogin(row);
    a.phase = 'success';
  } catch (e) {
    // A wrong code costs nothing: the same link keeps accepting codes.
    a.phase = 'pending';
    a.error = e instanceof Error ? e.message : 'Sign-in failed';
  }
  return view(a);
}

async function pollCodexDevice(a: Attempt): Promise<void> {
  const d = a.codex!;
  while (!a.cancelled && Date.now() < d.expiresAt) {
    await new Promise((r) => setTimeout(r, d.intervalMs));
    if (a.cancelled) return;
    try {
      const secret = await codexDevicePoll(d);
      if (!secret) continue;
      a.phase = 'verifying';
      const who = codexIdentity(secret);
      const row = saveLogin('codex', secret, {
        email: who.email, displayName: null, organization: null, plan: who.plan,
        accountKey: accountKeyFor('codex', { accountId: who.accountId, email: who.email }),
        accessExpiresAt: who.accessExp, loginExpiresAt: null,
      }, a.accountId);
      a.account = await afterLogin(row);
      a.phase = 'success';
      return;
    } catch (e) {
      a.phase = 'error'; a.error = e instanceof Error ? e.message : 'Sign-in failed';
      return;
    }
  }
  if (!a.cancelled && a.phase === 'pending') { a.phase = 'error'; a.error = 'The code expired — start again.'; }
}

// Grok Build: `grok login` on a connected VPS with the CLI, in a throwaway
// home; the login comes back to the hub and the box keeps nothing.

async function startGrokAgentLogin(): Promise<{ vpsId: string; loginId: string; url: string }> {
  const vpsId = capableVpsIds('grok_available')[0];
  if (!vpsId) throw new Error(`${providerName('grok')} sign-in needs one connected machine with its CLI (update that machine's agent).`);
  const r = await getAgentClientForVpsId(vpsId).call<{ ok: boolean; login_id: string; url: string }>('grok_login_start', {}, { timeoutMs: 60_000 });
  if (!r?.ok || !r.url) throw new Error(`${providerName('grok')} did not return a sign-in link`);
  return { vpsId, loginId: r.login_id, url: r.url };
}

async function cancelGrokAgentLogin(c: { vpsId: string; loginId: string }): Promise<void> {
  await getAgentClientForVpsId(c.vpsId).call('grok_login_cancel', { login_id: c.loginId });
}

async function pollGrokAgentLogin(a: Attempt): Promise<void> {
  const c = a.grok!;
  while (!a.cancelled && Date.now() - a.createdAt < ATTEMPT_TTL_MS) {
    await new Promise((r) => setTimeout(r, 3_000));
    if (a.cancelled) return;
    try {
      const r = await getAgentClientForVpsId(c.vpsId).call<{ ok: boolean; status: string; error?: string; email?: string;
        credentials?: Omit<GrokSecret, 'expiresAt'> & { expiresAt?: string | null } }>('grok_login_status', { login_id: c.loginId });
      if (r.status === 'pending') continue;
      if (r.status !== 'success' || !r.credentials?.accessToken) { a.phase = 'error'; a.error = r.error ?? 'Sign-in failed'; return; }
      a.phase = 'verifying';
      const ends = Date.parse(r.credentials.expiresAt ?? '');
      const secret: GrokSecret = { ...r.credentials, expiresAt: Number.isFinite(ends) ? ends : null };
      const row = saveLogin('grok', secret, {
        email: r.email ?? null, displayName: null, organization: null, plan: null,
        accountKey: accountKeyFor('grok', { email: r.email }), accessExpiresAt: secret.expiresAt ?? null, loginExpiresAt: secret.expiresAt ?? null,
      }, a.accountId);
      a.account = await afterLogin(row);
      a.phase = 'success';
      return;
    } catch (e) {
      // The agent link dropped mid-attempt: its helper died with it.
      a.phase = 'error'; a.error = e instanceof Error ? e.message : 'Sign-in failed';
      return;
    }
  }
}

// Antigravity: `agy acp --login` on a connected VPS with the runtime, in a
// throwaway home; the token comes back to the hub and the box keeps nothing.
function capableVpsIds(cli: 'antigravity_available' | 'grok_available'): string[] {
  // The hub's own box first: a usage reading starts the CLI every time, and a
  // customer's VPS should not pay for it while the hub's can.
  const local = new Set(['127.0.0.1', 'localhost', '::1', ...Object.values(networkInterfaces())
    .flatMap((list) => (list ?? []).map((a) => a.address))]);
  return db.select().from(vpsTable).all()
    .filter((v) => {
      const client = getAgentClientForVpsId(v.id);
      return client.status === 'connected' && !!client.hello?.[cli] && !!client.hello?.global_accounts;
    })
    .sort((a, b) => Number(local.has(b.ip)) - Number(local.has(a.ip)))
    .map((v) => v.id);
}

async function startAgyLogin(): Promise<{ vpsId: string; loginId: string; url: string }> {
  const vpsId = capableVpsIds('antigravity_available')[0];
  if (!vpsId) throw new Error(`${providerName('antigravity')} sign-in needs one connected machine with its CLI (update that machine's agent).`);
  const r = await getAgentClientForVpsId(vpsId).call<{ ok: boolean; login_id: string; url: string }>(
    'antigravity_login_start', {}, { timeoutMs: 90_000 });
  if (!r?.ok || !r.url) throw new Error(`${providerName('antigravity')} did not return a sign-in link`);
  return { vpsId, loginId: r.login_id, url: r.url };
}

async function cancelAgyLogin(c: { vpsId: string; loginId: string }): Promise<void> {
  await getAgentClientForVpsId(c.vpsId).call('antigravity_login_cancel', { login_id: c.loginId });
}

async function submitAgyCode(a: Attempt, code: string): Promise<AttemptView> {
  if (a.phase === 'verifying' || a.phase === 'success') return view(a);
  a.phase = 'verifying'; a.error = undefined;
  try {
    const r = await getAgentClientForVpsId(a.agy!.vpsId).call<{ ok: boolean; status: string; error?: string;
      email?: string; credentials?: AntigravitySecret }>('antigravity_login_submit',
      { login_id: a.agy!.loginId, code: code.trim() }, { timeoutMs: 120_000 });
    if (r?.status !== 'success' || !r.credentials?.token?.refresh_token) {
      // agy reads ONE code per link: a refused one ends this attempt.
      a.phase = 'error';
      a.error = r?.error ?? 'Sign-in failed';
      state.attempts.delete(a.id);
      return view(a);
    }
    const email = r.email ?? r.credentials.id_token_email ?? null;
    const expiry = Date.parse(r.credentials.token.expiry ?? '');
    const row = saveLogin('antigravity', r.credentials, {
      email, displayName: null, organization: null, plan: null,
      accountKey: accountKeyFor('antigravity', { email }),
      accessExpiresAt: Number.isFinite(expiry) ? expiry : null, loginExpiresAt: null,
    }, a.accountId);
    a.account = await afterLogin(row);
    a.phase = 'success';
  } catch (e) {
    a.phase = 'error';
    a.error = e instanceof Error ? e.message : 'Sign-in failed';
  }
  return view(a);
}

// ── Account management ───────────────────────────────────────────────────────

/** An empty name is a choice: logo and gauges alone in the header. */
export function renameAccount(id: string, name: string): void {
  const next = name.trim().slice(0, 80);
  db.update(providerAccounts).set({ name: next, hideName: next ? 0 : 1 }).where(eq(providerAccounts.id, id)).run();
  const row = getAccountRow(id);
  if (row) void pushToAgents([row], { credentials: false });
  emitAccountsChanged();
}

/** Header button always, or only while one of its sessions is live. */
export function setAccountAlwaysShow(id: string, on: boolean): void {
  db.update(providerAccounts).set({ alwaysShow: on ? 1 : 0 }).where(eq(providerAccounts.id, id)).run();
  emitAccountsChanged();
}

export function reorderAccounts(provider: SessionProvider, ids: string[]): void {
  db.transaction((tx) => {
    ids.forEach((id, i) => tx.update(providerAccounts).set({ position: i })
      .where(sql`${providerAccounts.id} = ${id} AND ${providerAccounts.provider} = ${provider}`).run());
  });
  emitAccountsChanged();
}

export async function removeAccount(id: string): Promise<void> {
  const row = getAccountRow(id);
  if (!row) return;
  db.delete(providerAccounts).where(eq(providerAccounts.id, id)).run();
  state.usage.delete(id);
  await removeFromAgents(row);
  syncVpsLoginColumns();
  emitAccountsChanged();
}

// ── Pushing to agents ────────────────────────────────────────────────────────

function supportsAccounts(client: AgentClient): boolean {
  return client.status === 'connected' && !!client.hello?.global_accounts;
}

function rpcAccount(row: AccountRow, credentials: boolean): Record<string, unknown> {
  const a = agentAccount(row);
  if (!credentials) delete a.credentials;
  return a;
}

/** Push to every connected agent. Failures are retried by the next tick. */
async function pushToAgents(rows: AccountRow[], opts: { credentials?: boolean } = {}): Promise<void> {
  if (!rows.length) return;
  const accounts = rows.map((r) => rpcAccount(r, opts.credentials !== false));
  await Promise.all(listAgentClients().filter(supportsAccounts).map(async (client) => {
    try { await client.call('accounts_set', { accounts }, { timeoutMs: 30_000 }); state.pushFailures.delete(client.vps.id); }
    catch { state.pushFailures.set(client.vps.id, Date.now()); }
  }));
}

async function removeFromAgents(row: AccountRow): Promise<void> {
  await Promise.all(listAgentClients().filter(supportsAccounts).map((client) =>
    client.call('accounts_set', { accounts: [], remove: [{ provider: row.provider, id: row.id }] }, { timeoutMs: 30_000 }).catch(() => {})));
}

/** On every (re)connect, BEFORE reconcile resumes anything: the box gets the
 *  whole list (and drops what the hub no longer has). */
export async function pushAccountsToClient(client: AgentClient): Promise<void> {
  if (!client.hello?.global_accounts) return;
  const rows = listAccountRows();
  await client.call('accounts_set', { accounts: rows.map((r) => rpcAccount(r, true)), replace: true }, { timeoutMs: 30_000 });
  state.pushFailures.delete(client.vps.id);
}

/** A session on this account hit an auth error: its box may hold a token a
 *  refresh just revoked (push it again), or the token is about to lapse. */
export function repairAfterAuthError(id: string, vpsId: string, live = true): void {
  const row = getAccountRow(id);
  if (!row) return;
  if (!hubRefreshes(row)) {
    // A replayed old failure must not expire a login signed in since.
    if (!live) return;
    // No hub refresh to try (`hubRefreshes`): a refused sign-in means the
    // provider dropped the login. The account says so everywhere and asks for
    // a new sign-in (saveLogin sets it back to ok).
    if (row.status !== 'expired') {
      db.update(providerAccounts).set({ status: 'expired', lastError: `${row.provider === 'antigravity' ? 'Google' : providerName(row.provider as SessionProvider)} refused the sign-in — sign in again` })
        .where(eq(providerAccounts.id, id)).run();
      syncVpsLoginColumns();
      emitAccountsChanged();
    }
    return;
  }
  const client = getAgentClientForVpsId(vpsId);
  if (supportsAccounts(client)) void client.call('accounts_set', { accounts: [rpcAccount(row, true)] }, { timeoutMs: 30_000 }).catch(() => {});
  if (hubRefreshes(row) && (!row.accessExpiresAt || row.accessExpiresAt - Date.now() < CLAUDE_REFRESH_LEAD_MS)) void refreshAccount(id);
}

// ── Refresh ──────────────────────────────────────────────────────────────────

/** Only Claude and Codex logins rotate through the hub. Grok Build's lasts 60
 *  days and is signed in again; Antigravity's agy refreshes on the box itself
 *  (see AntigravitySecret). */
function hubRefreshes(row: AccountRow): boolean {
  return row.provider === 'claude' || row.provider === 'codex';
}

function needsRefresh(row: AccountRow, now: number): boolean {
  if (row.status === 'expired') return false;
  if (row.status === 'error' && row.lastRefreshAt && now - row.lastRefreshAt < REFRESH_RETRY_MS) return false;
  if (row.provider === 'claude') return !row.accessExpiresAt || row.accessExpiresAt - now < CLAUDE_REFRESH_LEAD_MS;
  if (row.provider === 'codex') {
    if (row.earliestRefreshAt && now < row.earliestRefreshAt) return false;
    return !row.accessExpiresAt || row.accessExpiresAt - now < CODEX_REFRESH_LEAD_MS;
  }
  return false;
}

export function refreshAccount(id: string): Promise<AccountRow | undefined> {
  const running = state.refreshing.get(id);
  if (running) return running;
  const run = (async () => {
    const row = getAccountRow(id);
    if (!row || !hubRefreshes(row)) return row;
    const now = Date.now();
    try {
      if (row.provider === 'claude') {
        const previous = openSecret<ClaudeSecret>(row);
        const tokens = await claudeRefresh(previous);
        const secret = claudeSecretFrom(tokens, now, previous);
        // Persist FIRST: the old refresh token is spent the moment this answered.
        db.update(providerAccounts).set({ credentials: sealSecret(secret), accessExpiresAt: secret.expiresAt,
          loginExpiresAt: secret.refreshTokenExpiresAt ?? row.loginExpiresAt, lastRefreshAt: now, status: 'ok', lastError: null })
          .where(eq(providerAccounts.id, id)).run();
      } else {
        const previous = openSecret<CodexSecret>(row);
        const { secret, earliestRefreshAt } = await codexRefresh(previous);
        const who = codexIdentity(secret);
        db.update(providerAccounts).set({ credentials: sealSecret(secret), accessExpiresAt: who.accessExp,
          earliestRefreshAt, lastRefreshAt: now, status: 'ok', lastError: null, plan: who.plan ?? row.plan })
          .where(eq(providerAccounts.id, id)).run();
      }
      const fresh = getAccountRow(id)!;
      await pushToAgents([fresh]);
      if (row.status !== 'ok') { syncVpsLoginColumns(); emitAccountsChanged(); }
      return fresh;
    } catch (e) {
      const revoked = e instanceof ProviderHttpError && e.revoked;
      db.update(providerAccounts).set({ status: revoked ? 'expired' : 'error', lastRefreshAt: now,
        lastError: (e instanceof Error ? e.message : String(e)).slice(0, 300) }).where(eq(providerAccounts.id, id)).run();
      if (revoked) syncVpsLoginColumns();
      emitAccountsChanged();
      return getAccountRow(id);
    }
  })().finally(() => state.refreshing.delete(id));
  state.refreshing.set(id, run);
  return run;
}

async function tick(): Promise<void> {
  sweepAttempts();
  const now = Date.now();
  let changed = false;
  for (const row of listAccountRows()) {
    if (row.status !== 'expired' && row.loginExpiresAt && row.loginExpiresAt <= now) {
      db.update(providerAccounts).set({ status: 'expired', lastError: 'The sign-in reached its end of life — sign in again.' })
        .where(eq(providerAccounts.id, row.id)).run();
      changed = true;
      continue;
    }
    if (needsRefresh(row, now)) await refreshAccount(row.id).catch(() => {});
    if (row.status !== 'expired') void pollAccountUsage(row.id, { steady: true }).catch(() => {});
  }
  if (changed) { syncVpsLoginColumns(); emitAccountsChanged(); }
  // A box that missed a push (busy link) gets the whole list again.
  for (const [vpsId] of state.pushFailures) {
    const client = getAgentClientForVpsId(vpsId);
    if (supportsAccounts(client)) await pushAccountsToClient(client).catch(() => {});
  }
}

/** Idempotent; armed at boot (autoConnect). */
export function ensureAccountsEngine(): void {
  if (state.timer) return;
  state.timer = setInterval(() => { void tick().catch(() => {}); }, TICK_MS);
  state.timer.unref?.();
  setTimeout(() => { void tick().catch(() => {}); }, 5_000).unref?.();
}

// ── VPS launcher columns ─────────────────────────────────────────────────────

/** Every VPS "is signed in" to a provider exactly when a usable global account
 *  exists: the launcher/health logic reads these columns (§14.115). */
export function syncVpsLoginColumns(): void {
  const rows = listAccountRows();
  const usable = (p: SessionProvider) => rows.some((r) => r.provider === p && r.status !== 'expired') ? 1 : 0;
  const now = Math.floor(Date.now() / 1000);
  for (const v of db.select().from(vpsTable).all()) {
    const patch: Record<string, unknown> = {};
    for (const p of SESSION_PROVIDERS) {
      const want = usable(p);
      if (providerBackendState(v as never, p).loggedIn !== want) Object.assign(patch, providerLoginPatch(p, want as 0 | 1, now));
    }
    if (!Object.keys(patch).length) continue;
    db.update(vpsTable).set(patch).where(eq(vpsTable.id, v.id)).run();
    try { emitGlobalVpsRuntimeFromDb(v.id); } catch { /* best-effort */ }
  }
}

// ── Usage gauges (one reading per ACCOUNT, one frame per reading) ────────────

function usageState(id: string): UsageState {
  let st = state.usage.get(id);
  if (!st) { st = { last: null, lastPollAt: 0, hardRetryAt: 0, inflight: null }; state.usage.set(id, st); }
  return st;
}

/** A reading as the browser keys it: by ACCOUNT (`scope`), whatever VPS asks. */
export function stampAccountUsage(row: Pick<AccountRow, 'id' | 'provider' | 'accountKey'>, usage: AccountUsage): AccountUsage & { scope: 'account' } {
  return { ...usage, provider: row.provider as SessionProvider, accountProfile: row.id, accountKey: row.accountKey, scope: 'account' };
}

/** ONE frame per reading: every tab stores it under the account, never per VPS
 *  (a frame per VPS row re-rendered every tab N times per reading). */
function fan(row: AccountRow, usage: AccountUsage): AccountUsage {
  // The gauge's history: which session filled the limit (§14.141).
  try { recordAccountGauges(row, usage); } catch (e) { console.warn('[usage] gauge not recorded:', e); }
  const out = stampAccountUsage(row, usage);
  try { emitGlobalHubAccountUsage(out); } catch { /* best-effort */ }
  return out;
}

export function accountUsage(id: string): AccountUsage | null {
  const row = getAccountRow(id);
  const last = state.usage.get(id)?.last;
  return row && last ? stampAccountUsage(row, last) : null;
}

export function pollAccountUsage(id: string, opts: { force?: boolean; steady?: boolean } = {}): Promise<AccountUsage | null> {
  const row = getAccountRow(id);
  if (!row || row.status === 'expired') {
    return Promise.resolve(accountUsage(id));
  }
  const st = usageState(id);
  if (st.inflight) return st.inflight;
  const now = Date.now();
  if (now < st.hardRetryAt || now - st.lastPollAt < USAGE_MIN_GAP_MS
      || (opts.steady && now - st.lastPollAt < USAGE_STEADY_MS[row.provider as SessionProvider])) return Promise.resolve(accountUsage(id));
  st.lastPollAt = now;
  const run = (async () => {
    const { normalizeClaudeUsage, normalizeCodexUsage } = await import('@/lib/server/agent/usagePoll');
    let next: AccountUsage;
    try {
      if (row.provider === 'claude') {
        const secret = openSecret<ClaudeSecret>(row);
        const r = await claudeUsage(secret.accessToken);
        if (r.status === 401) void refreshAccount(row.id);
        if (r.retryAfterMs != null && r.status === 429) st.hardRetryAt = Date.now() + Math.max(USAGE_MIN_GAP_MS, r.retryAfterMs);
        next = normalizeClaudeUsage(r.status === 200
          ? { ok: true, usage: r.body, subscription_type: secret.subscriptionType ?? null, org_id: r.orgId } as never
          : { ok: false, error: 'http_error', status_code: r.status } as never);
        if (next.ok) next.resets = claudeResets(r.body?.cedar_ember);
      } else if (row.provider === 'antigravity') {
        next = await agyUsage(row);
      } else if (row.provider === 'grok') {
        next = await grokUsage(row);
      } else {
        const secret = openSecret<CodexSecret>(row);
        const r = await codexUsage(secret);
        if (r.status === 401) void refreshAccount(row.id);
        next = normalizeCodexUsage(r.status === 200 ? whamToAgentShape(r.body) : { ok: false, error: `HTTP ${r.status}` } as never);
        if (next.ok) next.resets = codexResets(r.body?.rate_limit_reset_credits, await codexCreditDetails(st, secret, r.body?.rate_limit_reset_credits));
      }
    } catch (e) {
      next = { ok: false, fetchedAt: Date.now(), error: 'request_failed', statusCode: null };
    }
    if (!next.ok && st.last?.ok) next = { ...st.last, degraded: { reason: next.error ?? 'unknown', statusCode: next.statusCode ?? null, retryAt: st.hardRetryAt || null } };
    st.last = next;
    return fan(row, next);
  })().catch(() => null).finally(() => { st.inflight = null; });
  st.inflight = run;
  return run;
}

/** agy's quota buckets → the gauges. Read on ONE box that has the CLI: the
 *  agent runs `agy usage --json` (an older agy: a hidden TUI's status line,
 *  antigravity_quota.py); never Google's internal endpoints, which can get the
 *  account flagged. */
async function agyUsage(row: AccountRow): Promise<AccountUsage> {
  const fetchedAt = Date.now();
  type Reading = { ok: boolean; error?: string; plan?: string; email?: string;
    buckets?: Record<string, { remaining_fraction: number; reset_time?: string | null }> };
  let r: Reading | null = null;
  // Any box with the CLI answers for any account; one whose agent predates the
  // reading (-32601, mid fleet update) passes the question on.
  for (const vpsId of capableVpsIds('antigravity_available')) {
    try {
      r = await getAgentClientForVpsId(vpsId).call<Reading>('antigravity_quota', { account_profile: row.id }, { timeoutMs: 75_000 });
      break;
    } catch (e: any) {
      if (e?.code !== -32601) throw e;
    }
  }
  if (!r?.ok || !r.buckets) return { ok: false, fetchedAt, provider: 'antigravity', error: r?.error ?? 'no_quota', statusCode: null };
  if (r.plan && r.plan !== row.plan) {
    db.update(providerAccounts).set({ plan: r.plan }).where(eq(providerAccounts.id, row.id)).run();
    emitAccountsChanged();
  }
  const window = (key: string): { percent: number; resetsAt: string | null } | null => {
    const b = r.buckets?.[key];
    if (!b || typeof b.remaining_fraction !== 'number') return null;
    const percent = Math.round(Math.max(0, Math.min(1, 1 - b.remaining_fraction)) * 1000) / 10;
    // An untouched window reports the epoch: no clock is running.
    const reset = typeof b.reset_time === 'string' && !b.reset_time.startsWith('1970-') ? b.reset_time : null;
    return { percent, resetsAt: reset };
  };
  const severity = (pct: number) => (pct >= 90 ? 'critical' : pct >= 75 ? 'warning' : 'normal');
  const limits: AccountUsage['limits'] = [];
  for (const [pool, label] of ANTIGRAVITY_QUOTA_POOLS) {
    for (const [span, kind, group] of [['5h', 'session', 'session'], ['weekly', 'weekly_scoped', 'weekly']] as const) {
      const w = window(`${pool}-${span}`);
      if (w) limits.push({ kind, group, percent: w.percent, severity: severity(w.percent), resetsAt: w.resetsAt, scopeModel: label });
    }
  }
  // The headline 5h/7d = the FULLEST pool's: the one that stops the session
  // first, whichever model family it runs. Each pool is in `limits`.
  const worst = (span: '5h' | 'weekly') => ANTIGRAVITY_QUOTA_POOLS
    .map(([pool]) => window(`${pool}-${span}`))
    .filter((w): w is NonNullable<typeof w> => !!w)
    .sort((a, b) => b.percent - a.percent)[0] ?? null;
  const five = worst('5h');
  const week = worst('weekly');
  return {
    ok: true, fetchedAt, provider: 'antigravity', subscriptionType: r.plan ?? row.plan ?? null,
    fiveHour: five ? { utilization: five.percent, resetsAt: five.resetsAt } : null,
    sevenDay: week ? { utilization: week.percent, resetsAt: week.resetsAt } : null,
    limits,
  };
}

/** Grok Build's plan has ONE window (a week; a month on the older plans), read
 *  by its CLI on ONE box that has it (grok_catalog § usage). */
async function grokUsage(row: AccountRow): Promise<AccountUsage> {
  const fetchedAt = Date.now();
  type Reading = { ok: boolean; reason?: string; plan?: string | null; period?: string | null;
    used_percent?: number; resets_at_ms?: number | null };
  let r: Reading | null = null;
  for (const vpsId of capableVpsIds('grok_available')) {
    try {
      r = await getAgentClientForVpsId(vpsId).call<Reading>('grok_usage', { account_profile: row.id }, { timeoutMs: 75_000 });
      break;
    } catch (e: any) {
      if (e?.code !== -32601) throw e; // an agent mid fleet update: ask the next
    }
  }
  if (!r?.ok || typeof r.used_percent !== 'number') {
    return { ok: false, fetchedAt, provider: 'grok', error: r?.reason === 'logged_out' ? 'no_credentials' : r?.reason ?? 'no_quota', statusCode: null };
  }
  if (r.plan && r.plan !== row.plan) {
    db.update(providerAccounts).set({ plan: r.plan }).where(eq(providerAccounts.id, row.id)).run();
    emitAccountsChanged();
  }
  const percent = Math.min(100, Math.max(0, Math.round(r.used_percent * 10) / 10));
  const resetsAt = typeof r.resets_at_ms === 'number' ? new Date(r.resets_at_ms).toISOString() : null;
  const weekly = r.period !== 'monthly';
  return {
    ok: true, fetchedAt, provider: 'grok', subscriptionType: r.plan ?? row.plan ?? null,
    fiveHour: null, sevenDay: weekly ? { utilization: percent, resetsAt } : null,
    limits: [{ kind: weekly ? 'weekly_all' : 'monthly', group: weekly ? 'weekly' : 'monthly', percent,
      severity: percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal', resetsAt }],
  };
}

const CREDIT_DETAILS_MAX_AGE_MS = 30 * 60_000;

/** The credits behind `wham/usage`'s count: re-read when the count moves or
 *  the copy ages; a failed read keeps the last one (undefined = none yet). */
async function codexCreditDetails(st: UsageState, secret: CodexSecret, summary: unknown): Promise<unknown> {
  const count = typeof (summary as { available_count?: unknown } | null)?.available_count === 'number'
    ? (summary as { available_count: number }).available_count : 0;
  if (count <= 0) { st.creditDetails = null; return undefined; }
  const held = st.creditDetails;
  if (held && held.count === count && Date.now() - held.at < CREDIT_DETAILS_MAX_AGE_MS) return held.body;
  try {
    const r = await codexResetCredits(secret);
    if (r.status === 200 && r.body && typeof r.body === 'object') {
      st.creditDetails = { body: r.body, count, at: Date.now() };
      return r.body;
    }
  } catch { /* the count alone still shows */ }
  return held?.body;
}

/** ChatGPT `wham/usage` → the agent's `get_codex_usage` envelope. */
function whamToAgentShape(body: any): any {
  const rl = body?.rate_limit ?? {};
  const win = (w: any) => w && typeof w === 'object' ? {
    used_percent: typeof w.used_percent === 'number' ? w.used_percent : null,
    resets_at: typeof w.reset_at === 'number' ? w.reset_at : null,
    window_minutes: typeof w.limit_window_seconds === 'number' ? Math.round(w.limit_window_seconds / 60) : null,
  } : null;
  let fiveHour = null; let sevenDay = null;
  for (const w of [win(rl.primary_window), win(rl.secondary_window)]) {
    if (!w) continue;
    if (w.window_minutes != null && w.window_minutes <= 360) fiveHour = w; else sevenDay = w;
  }
  return { ok: true, provider: 'codex', plan_type: body?.plan_type ?? null, five_hour: fiveHour, seven_day: sevenDay,
    windows: [fiveHour, sevenDay].filter(Boolean), fetched_at: Date.now() / 1000 };
}

/** A Claude session's live 5h/7d windows (its `rate_limit` event). */
export function ingestAccountWindows(id: string, windows: unknown, at: number): void {
  const row = getAccountRow(id);
  if (!row) return;
  void import('@/lib/server/agent/usagePoll').then(({ liveUsageWindows, layLiveWindows }) => {
    const live = liveUsageWindows(windows, at);
    if (!live) return;
    const st = usageState(id);
    const prev = st.last?.ok ? st.last : null;
    if (prev && live.at <= Math.max(prev.fetchedAt, prev.windowsAt ?? 0)) return;
    st.last = layLiveWindows(prev ?? { ok: true, fetchedAt: 0, fiveHour: null, sevenDay: null, limits: null, extraUsage: null }, live);
    fan(row, st.last);
  }).catch(() => {});
}

/** A Codex app-server's pushed rate limits for this account. */
export function ingestAccountCodexPush(id: string, detail: unknown): void {
  const row = getAccountRow(id);
  if (!row) return;
  void import('@/lib/server/agent/usagePoll').then(({ ingestCodexUsagePush }) => {
    const pushed = ingestCodexUsagePush(`account:${id}`, detail, false);
    if (!pushed) return;
    const st = usageState(id);
    // A push carries the windows only: the banked resets stay as last read.
    const usage = st.last?.resets !== undefined ? { ...pushed, resets: st.last.resets } : pushed;
    st.last = usage;
    fan(row, usage);
  }).catch(() => {});
}

// ── Banked limit resets (§14.126) ────────────────────────────────────────────

/**
 * Spend ONE banked reset of `grantId` (a grant of the account's last reading;
 * Codex `*` = the backend's next credit). Irreversible at the provider: ONE
 * claim in flight per account (a double click joins it), the grant must be
 * one the hub was shown, and a fresh reading follows at once (past the 2-min
 * floor, never past a Retry-After wall).
 */
export function claimAccountReset(id: string, grantId: string): Promise<ResetClaim> {
  const claims = state.claims!;
  const held = claims.get(id);
  if (held) return held;
  const run = (async (): Promise<ResetClaim> => {
    const row = getAccountRow(id);
    const st = usageState(id);
    const fail = (outcome: ResetClaim['outcome'], reason: string): ResetClaim => ({ outcome, reason, usage: accountUsage(id) });
    if (!row || row.provider === 'grok' || row.provider === 'antigravity') return fail('unavailable', 'no_resets');
    if (row.status === 'expired') return fail('error', 'signed_out');
    const grant = st.last?.resets?.grants.find((x) => x.id === grantId);
    if (!grant) return fail('unavailable', 'unknown_grant');
    const requestId = randomUUID();
    let verdict: { outcome: ResetClaim['outcome']; reason: string | null; left?: number | null };
    try {
      if (row.provider === 'claude') {
        const orgId = String(openSecret<ClaudeSecret>(row).oauthAccount?.organizationUuid ?? st.last?.orgId ?? '');
        if (!orgId) return fail('error', 'no_organization');
        let r = await claudeClaimReset(openSecret<ClaudeSecret>(row).accessToken, orgId, grantId, requestId);
        // A stale token answered nothing: refresh, then the SAME attempt again.
        if (r.status === 401) {
          const fresh = await refreshAccount(id);
          if (fresh?.status === 'ok') r = await claudeClaimReset(openSecret<ClaudeSecret>(fresh).accessToken, orgId, grantId, requestId);
        }
        verdict = r.status === 200 ? claudeClaimOutcome(r.body)
          : { outcome: 'error', reason: r.status === 429 ? 'rate_limited' : `http_${r.status}` };
      } else {
        let r = await codexConsumeReset(openSecret<CodexSecret>(row), grantId === '*' ? undefined : grantId, requestId);
        if (r.status === 401) {
          const fresh = await refreshAccount(id);
          if (fresh?.status === 'ok') r = await codexConsumeReset(openSecret<CodexSecret>(fresh), grantId === '*' ? undefined : grantId, requestId);
        }
        verdict = r.status === 200 ? codexClaimOutcome(r.body)
          : { outcome: 'error', reason: r.status === 429 ? 'rate_limited' : `http_${r.status}` };
      }
    } catch (e) {
      // The provider may have applied it: the fresh reading below tells.
      verdict = { outcome: 'error', reason: (e instanceof Error ? e.message : String(e)).slice(0, 120) };
    }
    console.log(`[accounts] reset claim ${row.provider}:${id} grant=${grantId} → ${verdict.outcome}${verdict.reason ? ` (${verdict.reason})` : ''}`);
    if (verdict.outcome === 'reset') {
      try { recordAccountReset(row); } catch (e) { console.warn('[usage] reset not recorded:', e); }
    }
    if (verdict.outcome === 'reset' && st.last?.resets) {
      st.last = { ...st.last, resets: spendGrant(st.last.resets, grantId, verdict.left) };
      fan(row, st.last);
    }
    // A poll already in flight read the limits BEFORE the claim: wait it out.
    await st.inflight?.catch(() => null);
    st.creditDetails = null;
    st.lastPollAt = 0;
    const usage = await pollAccountUsage(id, { force: true }).catch(() => null);
    return { outcome: verdict.outcome, reason: verdict.reason, usage: usage ?? accountUsage(id) };
  })().finally(() => claims.delete(id));
  claims.set(id, run);
  return run;
}
