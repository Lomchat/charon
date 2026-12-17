import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '@/lib/db/schema';

// Hub-owned provider accounts (CLAUDE.md §14.115).

const fake = vi.hoisted(() => ({
  call: vi.fn(), emitProfiles: vi.fn(), emitUsage: vi.fn(), emitHubUsage: vi.fn(), emitRuntime: vi.fn(), restart: vi.fn(), listChanged: vi.fn(),
  clients: [] as { vps: { id: string }; status: string; hello: Record<string, unknown> | null; call: (...a: any[]) => unknown }[],
  /** The live stream `peekStream` returns (null = none in memory). */
  stream: null as { hasRunningBgTasks: () => boolean } | null,
  /** The persisted bg registry `runningBgTasksIfWarm` returns (null = cold). */
  bgRegistry: new Map<string, number>() as Map<string, number> | null,
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', async () => {
  const tables = await import('@/lib/db/schema');
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema: tables });
  migrate(db, { migrationsFolder: './drizzle' });
  return { ...tables, db };
});
vi.mock('@/lib/server/masterKey', () => ({ getEnvAesKey: () => Buffer.alloc(32, 7) }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  getAgentClientForVpsId: (id: string) => fake.clients.find((c) => c.vps.id === id) ?? { vps: { id }, status: 'disconnected', hello: null, call: fake.call },
  listAgentClients: () => fake.clients,
}));
vi.mock('@/lib/server/agent/sessionOps', () => ({
  emitGlobalAccountProfiles: fake.emitProfiles, emitGlobalAccountUsage: fake.emitUsage, emitGlobalHubAccountUsage: fake.emitHubUsage,
  emitGlobalVpsRuntimeFromDb: fake.emitRuntime, emitGlobalSessionListChanged: fake.listChanged, restartSession: fake.restart,
  peekStream: () => fake.stream,
  // usagePoll.ts registers its hooks at import (the usage path loads it).
  setUsagePollTrigger: () => {}, setCodexUsagePollTrigger: () => {}, setCodexUsagePushHandler: () => {},
  setUsageWindowsHandler: () => {}, setUsageResetResolver: () => {},
}));
vi.mock('@/lib/server/hub/bgTaskState', () => ({
  runningBgTasksIfWarm: () => (fake.bgRegistry ? new Map(fake.bgRegistry) : null),
  pruneStaleBgTasks: (running: Map<string, number>) => running.size > 0,
}));

import { db } from '@/lib/db';
import { accountKeyFor, agentAccount, getAccountRow, openSecret, sealSecret, type ClaudeSecret, type CodexSecret } from '@/lib/server/accounts/store';
import { claudeAuthorize, claudeExchange, ProviderHttpError } from '@/lib/server/accounts/oauth';

const NOW = Date.UTC(2026, 10, 4, 12);

function claudeRow(id: string, over: Partial<typeof schema.providerAccounts.$inferInsert> = {}, secret: Partial<ClaudeSecret> = {}) {
  const s: ClaudeSecret = { accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: NOW + 30 * 60_000, scopes: ['user:inference'],
    refreshTokenExpiresAt: NOW + 20 * 86_400_000, subscriptionType: 'max', rateLimitTier: 'tier', oauthAccount: { accountUuid: 'u' }, ...secret };
  db.insert(schema.providerAccounts).values({ id, provider: 'claude', credentials: sealSecret(s), accountKey: `key-${id}`, email: `${id}@x.test`,
    accessExpiresAt: s.expiresAt, loginExpiresAt: s.refreshTokenExpiresAt ?? null, status: 'ok', ...over }).run();
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

beforeEach(() => {
  vi.useRealTimers();
  fake.call.mockReset(); fake.emitProfiles.mockReset(); fake.emitUsage.mockReset(); fake.emitHubUsage.mockReset(); fake.emitRuntime.mockReset();
  fake.restart.mockReset(); fake.listChanged.mockReset();
  fake.clients = [];
  fake.stream = null; fake.bgRegistry = new Map();
  db.delete(schema.agentSessions).run();
  db.delete(schema.providerAccounts).run();
  db.delete(schema.vps).run();
  db.insert(schema.vps).values([
    { id: 'a', name: 'A', ip: '192.0.2.1', sshUser: 'u', agentStatus: 'ok' },
    { id: 'b', name: 'B', ip: '192.0.2.2', sshUser: 'u', agentStatus: 'ok' },
  ]).run();
  delete (globalThis as { _accountsEngine?: unknown })._accountsEngine;
  delete (globalThis as { _accountsMigration?: unknown })._accountsMigration;
});

describe('vault and identity', () => {
  it('derives the SAME identity hash the agent computes (account_profiles._identity)', () => {
    // python: sha256(json.dumps([...], separators=(',',':')))
    expect(accountKeyFor('claude', { accountUuid: 'acc-uuid', organizationUuid: 'org-uuid' }))
      .toBe('37c1ea7ed79e4a0192ea86d4fbe46d6287ac3cc25e5bb4570501efb4df5d0cc5');
    expect(accountKeyFor('codex', { accountId: 'acct-1', email: 'User@Example.com' }))
      .toBe('63091f051bafb5580b3d93b4cd16410353a9d9f935e3b6f6362333e37fb98731');
    expect(accountKeyFor('claude', { accountUuid: 'x' })).toBeNull();
  });

  it('seals credentials and hands agents only the short-lived part', () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const row = getAccountRow('aaaaaaaaaaaaaaaa')!;
    expect(row.credentials).not.toContain('rt-old');
    expect(openSecret<ClaudeSecret>(row).refreshToken).toBe('rt-old');
    const pushed = agentAccount(row);
    expect(JSON.stringify(pushed)).not.toContain('rt-old');
    expect(pushed.credentials).toMatchObject({ accessToken: 'at-old', subscriptionType: 'max' });
  });
});

describe('Claude OAuth at the hub', () => {
  it('builds the CLI authorize link with PKCE', () => {
    const a = claudeAuthorize();
    const u = new URL(a.url);
    expect(u.origin + u.pathname).toBe('https://claude.com/cai/oauth/authorize');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toBe('https://platform.claude.com/oauth/code/callback');
    expect(u.searchParams.get('scope')).toContain('user:inference');
    expect(u.searchParams.get('state')).toBe(a.state);
  });

  it('refuses a code from another attempt before calling anyone', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(claudeExchange('code#other-state', claudeAuthorize())).rejects.toThrow(/another sign-in attempt/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('classifies a dead login apart from a transient failure', () => {
    expect(new ProviderHttpError('x', 400, 'invalid_grant').revoked).toBe(true);
    expect(new ProviderHttpError('x', 503).revoked).toBe(false);
  });
});

describe('refresh engine', () => {
  it('refreshes, persists BEFORE pushing, and pushes the new token to every capable agent', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const order: string[] = [];
    const call = vi.fn(async (method: string, params: { accounts: { credentials: { accessToken: string } }[] }) => {
      // The push sees the persisted row: the new token is already in the vault.
      order.push(`${method}:${openSecret<ClaudeSecret>(getAccountRow('aaaaaaaaaaaaaaaa')!).accessToken}:${params.accounts[0].credentials.accessToken}`);
      return { ok: true };
    });
    fake.clients = [
      { vps: { id: 'a' }, status: 'connected', hello: { global_accounts: true }, call },
      { vps: { id: 'b' }, status: 'connected', hello: {}, call }, // old agent: no push
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, {
      access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28_800, refresh_token_expires_in: 1_000_000, scope: 'user:inference user:profile',
    }));
    const { refreshAccount } = await import('@/lib/server/accounts/engine');
    const row = await refreshAccount('aaaaaaaaaaaaaaaa');
    expect(fetchSpy.mock.calls[0][0]).toBe('https://platform.claude.com/v1/oauth/token');
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt-old' });
    expect(openSecret<ClaudeSecret>(row!)).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new' });
    expect(row!.status).toBe('ok');
    expect(order).toEqual(['accounts_set:at-new:at-new']);
    fetchSpy.mockRestore();
  });

  it('marks a revoked login expired (sign in again) and the VPS launchers signed out', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(400, { error: 'invalid_grant', error_description: 'Refresh token expired' }));
    const { refreshAccount, syncVpsLoginColumns } = await import('@/lib/server/accounts/engine');
    syncVpsLoginColumns();
    expect(db.select().from(schema.vps).all().map((v) => v.claudeLoggedIn)).toEqual([1, 1]);
    const row = await refreshAccount('aaaaaaaaaaaaaaaa');
    expect(row!.status).toBe('expired');
    expect(row!.lastError).toMatch(/Refresh token expired/);
    expect(db.select().from(schema.vps).all().map((v) => v.claudeLoggedIn)).toEqual([0, 0]);
    expect(fake.emitRuntime).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('keeps a transient failure retrying without signing anyone out', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(503, { error: 'overloaded' }));
    const { refreshAccount } = await import('@/lib/server/accounts/engine');
    const row = await refreshAccount('aaaaaaaaaaaaaaaa');
    expect(row!.status).toBe('error');
    expect(openSecret<ClaudeSecret>(row!).refreshToken).toBe('rt-old');
    fetchSpy.mockRestore();
  });

  it('single-flights concurrent refreshes of one account (one rotation, never two)', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(200, {
      access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28_800,
    }));
    const { refreshAccount } = await import('@/lib/server/accounts/engine');
    await Promise.all([refreshAccount('aaaaaaaaaaaaaaaa'), refreshAccount('aaaaaaaaaaaaaaaa')]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('refreshes Codex days ahead but never before the provider allows it', async () => {
    const access = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000), iat: 0 })).toString('base64url')}.s`;
    const secret: CodexSecret = { idToken: 'h.e30.s', accessToken: access(Date.now() + 86_400_000), refreshToken: 'rt', accountId: 'acct' };
    db.insert(schema.providerAccounts).values({ id: 'cccccccccccccccc', provider: 'codex', credentials: sealSecret(secret), accountKey: 'k',
      accessExpiresAt: Date.now() + 86_400_000, earliestRefreshAt: Date.now() + 3_600_000, status: 'ok' }).run();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { access_token: access(Date.now() + 10 * 86_400_000), refresh_token: 'rt2' }));
    const engine = await import('@/lib/server/accounts/engine');
    engine.ensureAccountsEngine();
    await new Promise((r) => setTimeout(r, 5_200));
    expect(fetchSpy).not.toHaveBeenCalledWith('https://auth.openai.com/oauth/token', expect.anything());
    fetchSpy.mockRestore();
  }, 10_000);
});

describe('sessions on hub accounts', () => {
  function legacySession(id: string, vpsId: string, status: string, config: Record<string, unknown> = {}) {
    db.insert(schema.agentSessions).values({ id, vpsId, cwd: '/srv/app', status, kind: 'claude', nativeSessionId: null,
      providerConfig: JSON.stringify(config) }).run();
  }

  it('projects every account on every VPS, and new sessions default to the first usable one', async () => {
    claudeRow('aaaaaaaaaaaaaaaa', { position: 1 });
    claudeRow('bbbbbbbbbbbbbbbb', { position: 0, status: 'expired' });
    const { listAccountProfiles } = await import('@/lib/server/agent/accountProfiles');
    const listed = listAccountProfiles();
    expect(listed.filter((p) => p.id === 'aaaaaaaaaaaaaaaa').map((p) => p.vpsId).sort()).toEqual(['a', 'b']);
    expect(listed.some((p) => p.id === 'default')).toBe(false);
    expect(listed.find((p) => p.id === 'bbbbbbbbbbbbbbbb')?.loggedIn).toBe(false);
    const { defaultAccountFor } = await import('@/lib/server/accounts/store');
    expect(defaultAccountFor('claude')).toBe('aaaaaaaaaaaaaaaa');
    expect(defaultAccountFor('codex')).toBeNull();
  });

  it('moves a legacy session only to ITS account, and restarts a running one only when quiet', async () => {
    claudeRow('aaaaaaaaaaaaaaaa', { accountKey: 'key-of-vps-a' });
    const { setSetting } = await import('@/lib/server/hub/settings');
    setSetting('accounts.default_keys', JSON.stringify({ 'a:claude:default': 'key-of-vps-a', 'b:claude:default': 'someone-else' }));
    legacySession('s1', 'a', 'sleeping');
    legacySession('s2', 'b', 'sleeping');
    legacySession('s3', 'a', 'active');
    db.update(schema.agentSessions).set({ scheduledTasksJson: JSON.stringify({ tasks: [{ id: 't', cron: '* * * * *', recurring: true, prompt: 'p', nextFireAt: Date.now() + 60_000 }] }) })
      .run();
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: { global_accounts: true }, call: vi.fn(async () => ({ ok: true, found: {} })) }];
    const { runMigration } = await import('@/lib/server/accounts/migration');
    await runMigration();
    const cfg = (id: string) => JSON.parse(db.select().from(schema.agentSessions).all().find((r) => r.id === id)!.providerConfig!);
    expect(cfg('s1').accountProfile).toBe('aaaaaaaaaaaaaaaa');
    expect(cfg('s2').accountProfile).toBeUndefined(); // its login is not here: untouched
    expect(cfg('s3').accountProfile).toBeUndefined(); // a scheduled task fires within 5 min: not now
    expect(fake.restart).not.toHaveBeenCalled();
  });

  it('never moves a session onto a box whose agent predates hub accounts', async () => {
    db.insert(schema.providerAccounts).values({ id: 'cccccccccccccccc', provider: 'codex', credentials: 'x', accountKey: 'codex-key', status: 'ok' }).run();
    const { setSetting } = await import('@/lib/server/hub/settings');
    setSetting('accounts.default_keys', JSON.stringify({ 'a:codex:default': 'codex-key' }));
    db.insert(schema.agentSessions).values({ id: 'c1', vpsId: 'a', cwd: '/srv/app', status: 'sleeping', kind: 'codex', providerConfig: '{}' }).run();
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: {}, call: vi.fn() }];
    const { runMigration } = await import('@/lib/server/accounts/migration');
    await runMigration();
    expect(JSON.parse(db.select().from(schema.agentSessions).get()!.providerConfig!).accountProfile).toBeUndefined();
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: { global_accounts: true }, call: vi.fn() }];
    await runMigration();
    expect(JSON.parse(db.select().from(schema.agentSessions).get()!.providerConfig!).accountProfile).toBe('cccccccccccccccc');
  });

  it('switches a session to another account of its provider, refusing mid-turn', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    claudeRow('bbbbbbbbbbbbbbbb');
    db.insert(schema.agentSessions).values({ id: 's1', vpsId: 'a', cwd: '/srv/app', status: 'thinking', kind: 'claude',
      providerConfig: JSON.stringify({ accountProfile: 'aaaaaaaaaaaaaaaa' }) }).run();
    const { switchSessionAccount } = await import('@/lib/server/accounts/migration');
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).rejects.toThrow(/current turn/);
    db.update(schema.agentSessions).set({ status: 'active' }).run();
    // An agent predating hub accounts would run it signed out: refused.
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: {}, call: vi.fn() }];
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).rejects.toThrow(/Update this machine/);
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: { global_accounts: true }, call: vi.fn(async () => ({ ok: true, found: {} })) }];
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).resolves.toEqual({ restarted: true });
    expect(JSON.parse(db.select().from(schema.agentSessions).get()!.providerConfig!).accountProfile).toBe('bbbbbbbbbbbbbbbb');
    expect(fake.restart).toHaveBeenCalledWith('s1');
  });

  it('refuses while background tasks run: the restart would kill them with the CLI (§14.91)', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    claudeRow('bbbbbbbbbbbbbbbb');
    db.insert(schema.agentSessions).values({ id: 's1', vpsId: 'a', cwd: '/srv/app', status: 'active', kind: 'claude',
      providerConfig: JSON.stringify({ accountProfile: 'aaaaaaaaaaaaaaaa' }) }).run();
    fake.clients = [{ vps: { id: 'a' }, status: 'connected', hello: { global_accounts: true }, call: vi.fn(async () => ({ ok: true, found: {} })) }];
    const { switchSessionAccount } = await import('@/lib/server/accounts/migration');
    // The live stream's registry is the truth when the session is in memory…
    fake.stream = { hasRunningBgTasks: () => true };
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).rejects.toThrow(/background tasks/);
    // …else the persisted registry…
    fake.stream = null;
    fake.bgRegistry = new Map([['t1', Math.floor(Date.now() / 1000)]]);
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).rejects.toThrow(/background tasks/);
    // …else, while it warms, the parked `background` status.
    fake.bgRegistry = null;
    db.update(schema.agentSessions).set({ status: 'background' }).run();
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).rejects.toThrow(/background tasks/);
    expect(fake.restart).not.toHaveBeenCalled();
    expect(JSON.parse(db.select().from(schema.agentSessions).get()!.providerConfig!).accountProfile).toBe('aaaaaaaaaaaaaaaa');
    // The last task ended: free again.
    db.update(schema.agentSessions).set({ status: 'active' }).run();
    fake.bgRegistry = new Map();
    await expect(switchSessionAccount('s1', 'bbbbbbbbbbbbbbbb')).resolves.toEqual({ restarted: true });
  });
});

describe('usage gauges', () => {
  it('ONE account_usage frame per reading, keyed by the account — never one per VPS row', async () => {
    claudeRow('aaaaaaaaaaaaaaaa');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, {
      five_hour: { utilization: 12, resets_at: null }, seven_day: { utilization: 34, resets_at: null },
    }));
    const engine = await import('@/lib/server/accounts/engine');
    const usage = await engine.pollAccountUsage('aaaaaaaaaaaaaaaa', { force: true });
    // Two VPS rows exist (beforeEach): still a single frame.
    expect(fake.emitHubUsage).toHaveBeenCalledTimes(1);
    expect(fake.emitUsage).not.toHaveBeenCalled();
    expect(fake.emitHubUsage.mock.calls[0][0]).toMatchObject({
      ok: true, scope: 'account', provider: 'claude', accountProfile: 'aaaaaaaaaaaaaaaa', accountKey: 'key-aaaaaaaaaaaaaaaa',
    });
    expect(usage?.scope).toBe('account');
    // The hydration path (GET) carries the same scope.
    expect(engine.accountUsage('aaaaaaaaaaaaaaaa')).toMatchObject({ scope: 'account', accountProfile: 'aaaaaaaaaaaaaaaa' });
    fetchSpy.mockRestore();
  });
});

describe('banked limit resets (§14.126)', () => {
  it('spends ONLY a grant the hub read, ONCE for a double click, as the interactive CLI', async () => {
    claudeRow('dddddddddddddddd', {}, { oauthAccount: { accountUuid: 'u', organizationUuid: 'org-1' } });
    let left = 1;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/reset_rate_limits')) { left = 0; return jsonResponse(200, { result: 'reset', resets_left: 0, cleared: ['seven_day'] }); }
      return jsonResponse(200, {
        seven_day: { utilization: left ? 92 : 0, resets_at: null },
        cedar_ember: { eligible: true, grants: [{ id: 'full-reset-2611', label: 'Full reset', resets_left: left, clears: ['seven_day'],
          usable_now: true, ends_at: '2026-12-10T22:00:00+00:00', percent_used: { seven_day: 92 } }] },
      });
    });
    const engine = await import('@/lib/server/accounts/engine');
    const usage = await engine.pollAccountUsage('dddddddddddddddd', { force: true });
    expect(usage?.resets).toMatchObject({ available: 1, grants: [{ id: 'full-reset-2611', usable: true, left: 1 }] });
    const claims = () => fetchSpy.mock.calls.filter(([u]) => String(u).includes('/reset_rate_limits'));

    // A grant the hub was never shown is refused before any call.
    expect((await engine.claimAccountReset('dddddddddddddddd', 'made-up')).outcome).toBe('unavailable');
    expect(claims()).toHaveLength(0);

    const [a, b] = await Promise.all([
      engine.claimAccountReset('dddddddddddddddd', 'full-reset-2611'),
      engine.claimAccountReset('dddddddddddddddd', 'full-reset-2611'),
    ]);
    expect(claims()).toHaveLength(1);
    expect(a).toBe(b);
    expect(a.outcome).toBe('reset');
    const [u, init] = claims()[0]!;
    expect(String(u)).toBe('https://api.anthropic.com/api/organizations/org-1/reset_rate_limits');
    expect(JSON.parse(String(init?.body))).toMatchObject({ program: 'cedar_ember', grant_id: 'full-reset-2611' });
    expect((init?.headers as Record<string, string>)['User-Agent']).toMatch(/^claude-cli\/\S+ \(external, cli\)$/);
    // The fresh reading follows at once: refilled, nothing left to spend.
    expect(a.usage).toMatchObject({ sevenDay: { utilization: 0 }, resets: { available: 0, grants: [] } });
    fetchSpy.mockRestore();
  });

  it('Codex: reads the credits, spends the one picked, keeps them across a pushed reading', async () => {
    const secret: CodexSecret = { idToken: 'h.e30.s', accessToken: 'at', refreshToken: 'rt', accountId: 'acct' };
    db.insert(schema.providerAccounts).values({ id: 'eeeeeeeeeeeeeeee', provider: 'codex', credentials: sealSecret(secret), accountKey: 'k',
      accessExpiresAt: Date.now() + 86_400_000, status: 'ok' }).run();
    const credit = (id: string, expires: string) => ({ id, reset_type: 'codex_rate_limits', status: 'available', granted_at: '2026-11-01T00:00:00Z', expires_at: expires, title: 'Full reset' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/consume')) return jsonResponse(200, { code: 'reset', windows_reset: 1 });
      if (u.endsWith('/rate-limit-reset-credits')) return jsonResponse(200, { credits: [credit('c-late', '2026-12-12T00:00:00Z'), credit('c-soon', '2026-11-30T00:00:00Z')], available_count: 2 });
      return jsonResponse(200, { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 80, limit_window_seconds: 604800, reset_at: 1795611960 } },
        rate_limit_reset_credits: { available_count: 2, applicable_available_count: 2 } });
    });
    const engine = await import('@/lib/server/accounts/engine');
    const usage = await engine.pollAccountUsage('eeeeeeeeeeeeeeee', { force: true });
    // Soonest expiry first: use it or lose it.
    expect(usage?.resets?.grants.map((g) => g.id)).toEqual(['c-soon', 'c-late']);
    engine.ingestAccountCodexPush('eeeeeeeeeeeeeeee', { limit_id: 'codex', primary: { used_percent: 81, window_duration_mins: 10080, resets_at: 1795611960 } });
    await vi.waitFor(() => expect(engine.accountUsage('eeeeeeeeeeeeeeee')?.sevenDay?.utilization).toBe(81));
    expect(engine.accountUsage('eeeeeeeeeeeeeeee')?.resets?.available).toBe(2);
    expect((await engine.claimAccountReset('eeeeeeeeeeeeeeee', 'c-late')).outcome).toBe('reset');
    const consume = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/consume'))!;
    expect(String(consume[0])).toBe('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume');
    expect(JSON.parse(String(consume[1]?.body))).toMatchObject({ credit_id: 'c-late' });
    fetchSpy.mockRestore();
  });
});
