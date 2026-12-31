import { beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeEndpointUrl, normalizeEndpointUsageUrl, endpointEfforts, endpointModels, endpointModelCheck } from '@/lib/customEndpoints';

process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-endpoints-')), 'test.db');
process.env.MASTER_PASSWORD = 'endpoint-test-password';
process.env.MASTER_SALT = '00112233445566778899aabbccddeeff';
vi.mock('server-only', () => ({}));
const runtime = vi.hoisted(() => ({ status: 'active', sleepBusy: false, calls: [] as any[], resumes: [] as string[], probe: null as any, parameters: true, discovery: true }));
vi.mock('@/lib/server/accounts/engine', () => ({ emitAccountsChanged: vi.fn() }));
vi.mock('@/lib/server/agent/sessionOps', () => ({
  emitGlobalSessionListChanged: vi.fn(),
  peekStream: () => ({ status: runtime.status, hasRunningBgTasks: () => false }),
  resumeSession: async (id: string) => { runtime.resumes.push(id); },
}));
vi.mock('@/lib/server/hub/sessionInsightSnapshot', () => ({ invalidateSessionInsightSnapshot: vi.fn() }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({ getAgentClientForVpsId: () => ({
  status: 'connected', call: async (method: string, params: any) => {
    runtime.calls.push({ method, params });
    if (method === 'endpoint_probe' && params.action === 'capability') return { capabilities: ['custom_endpoints', ...(runtime.parameters ? ['endpoint_parameters'] : []), ...(runtime.discovery ? ['endpoint_discovery'] : [])] };
    if (method === 'endpoint_probe' && runtime.probe) return runtime.probe;
    if (method === 'list_sessions') return { sessions: [{ session_id: 'one', status: runtime.status }] };
    if (method === 'sleep_session') return { ok: !runtime.sleepBusy, busy: runtime.sleepBusy };
    return { ok: true };
  },
}) }));
let store: typeof import('@/lib/server/customEndpoints');
let ops: typeof import('@/lib/server/agent/endpointOps');
let database: typeof import('@/lib/db');
beforeAll(async () => {
  database = await import('@/lib/db');
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(database.db, { migrationsFolder: './drizzle' });
  store = await import('@/lib/server/customEndpoints');
  ops = await import('@/lib/server/agent/endpointOps');
  database.db.insert(database.vpsFolders).values({ id: 'default', name: 'Default' }).onConflictDoNothing().run();
  database.db.insert(database.vps).values({ id: 'test', name: 'test', ip: '127.0.0.1', sshUser: 'test' }).run();
  for (const id of ['one', 'two']) database.db.insert(database.agentSessions).values({ id, vpsId: 'test', cwd: '/tmp', model: 'original', effort: 'high', status: 'active', kind: 'claude' }).run();
});
const input = { name: 'Local', baseUrl: 'http://localhost:8000/v1/messages', auth: 'bearer' as const, token: 'test-secret-token', model: 'custom-model' };
function row(id = 'one') { return database.db.select().from(database.agentSessions).all().find((r) => r.id === id)!; }
describe('custom endpoint isolation', () => {
  it('does not dispatch discovery for unknown providers or unsafe probes to old agents', async () => {
    const { probeEndpoint } = await import('@/lib/server/endpointProbe');
    for (const baseUrl of ['http://localhost:8000', 'https://fal.run/openrouter/router/openai', 'https://openrouter.ai/other']) {
      runtime.calls = [];
      const result = await probeEndpoint(store.parseEndpoint({ ...input, baseUrl }), 'codex', 'test', 'models');
      expect(result.ok).toBe(false);
      expect(result.catalogError).toContain('not available');
      expect(runtime.calls).toEqual([]);
    }
    runtime.discovery = false;
    try {
      for (const action of ['test', 'models'] as const) {
        runtime.calls = [];
        await expect(probeEndpoint(store.parseEndpoint({ ...input, baseUrl: 'https://openrouter.ai/api' }), 'codex', 'test', action)).rejects.toThrow('Update the agent');
        expect(runtime.calls).toEqual([{ method: 'endpoint_probe', params: { action: 'capability' } }]);
      }
    } finally { runtime.discovery = true; }
  });
  it('normalizes roots and copied API paths; rejects credential-bearing URLs', () => {
    expect(normalizeEndpointUrl(input.baseUrl)).toBe('http://localhost:8000');
    expect(normalizeEndpointUrl('https://gateway.example/api/v1/responses')).toBe('https://gateway.example/api');
    for (const url of ['file:///etc/passwd', 'https://user:pass@host', 'https://host?token=secret']) expect(() => normalizeEndpointUrl(url)).toThrow();
  });
  it('encrypts credentials; only the RPC boundary unwraps them', () => {
    const endpoint = store.parseEndpoint(input);
    expect(JSON.stringify(endpoint)).not.toContain(input.token);
    expect(store.endpointToken(endpoint)).toBe(input.token);
    expect(store.publicEndpoint(endpoint)).toMatchObject({ hasToken: true });
    expect(JSON.stringify(store.publicEndpoint(endpoint))).not.toContain(endpoint.secret);
    const cfg = { customEndpoint: endpoint, standardConnection: { model: 'original' } };
    expect((store.runtimeConnection(cfg).customEndpoint as any).token).toBe(input.token);
    expect(store.runtimeConnection(cfg)).not.toHaveProperty('standardConnection');
    expect(cfg.customEndpoint.secret).toBe(endpoint.secret);
  });
  it('stores an optional usage link without sending it to the agent or changing credentials and checks', () => {
    const usageUrl = 'https://provider.example/console/workspace?tab=usage#credits';
    const previous = { ...store.parseEndpoint(input), checks: { claude: {
      ok: true, engine: 'claude' as const, model: input.model, streaming: true, tools: true,
    } } };
    const endpoint = store.parseEndpoint({ ...input, token: undefined, usageUrl: ` ${usageUrl} ` }, previous);
    expect(endpoint.secret).toBe(previous.secret);
    expect(endpoint.checks).toEqual(previous.checks);
    const saved = store.saveEndpoint(endpoint);
    expect(store.savedEndpoint(saved.id!).usageUrl).toBe(usageUrl);
    const config = { customEndpoint: endpoint };
    expect(store.publicConnection(JSON.stringify(config)).active?.usageUrl).toBe(usageUrl);
    expect(store.runtimeConnection(config).customEndpoint).not.toHaveProperty('usageUrl');
    expect(config.customEndpoint.usageUrl).toBe(usageUrl);
    expect(store.parseEndpoint({ ...input, token: undefined }, endpoint).usageUrl).toBe(usageUrl);
    expect(store.parseEndpoint({ ...input, token: undefined, usageUrl: '' }, endpoint).usageUrl).toBeUndefined();
    expect(normalizeEndpointUsageUrl('   ')).toBeUndefined();
    for (const url of ['javascript:alert(1)', 'data:text/html,test', '/console', 'https://user:pass@host', `https://host/${'a'.repeat(2048)}`]) {
      expect(() => store.parseEndpoint({ ...input, usageUrl: url })).toThrow(/usage URL/i);
    }
  });
  it('never transfers a saved secret to another host or auth scheme', () => {
    const previous = store.parseEndpoint(input);
    expect(store.parseEndpoint({ ...input, token: undefined }, previous).secret).toBe(previous.secret);
    expect(() => store.parseEndpoint({ ...input, token: undefined, baseUrl: 'https://another.example' }, previous)).toThrow('token');
    expect(store.parseEndpoint({ ...input, auth: 'none' }, previous).secret).toBeUndefined();
    // OpenCode Go moved: its two addresses share the key, no other path does.
    const go = { ...store.parseEndpoint({ ...input, baseUrl: 'https://opencode.ai/zen/go/v1' }), checks: { codex: { ok: true } as any } };
    const moved = store.parseEndpoint({ ...input, token: undefined, baseUrl: 'https://opencode.ai/inference/go/v1/responses' }, go);
    expect(moved).toMatchObject({ baseUrl: 'https://opencode.ai/inference/go', secret: go.secret });
    expect(moved.checks).toBeUndefined();
    expect(() => store.parseEndpoint({ ...input, token: undefined, baseUrl: 'https://opencode.ai/zen' }, go)).toThrow('token');
  });
  it('reads OpenCode Go limits with its key only, and keeps them through an outage', async () => {
    const { openCodeGoUsage } = await import('@/lib/server/opencodeUsage');
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const body = { usage: {
      rolling: { status: 'ok', percent: 0, resetsAt: at(5 * 3_600_000) },
      weekly: { status: 'rate-limited', percent: 100, resetsAt: at(86_400_000) },
      monthly: { status: 'ok', percent: 50, resetsAt: at(10 * 86_400_000) },
    } };
    const answers = [new Response(JSON.stringify(body)), new Response('', { status: 503 }), new Response('{}', { status: 403 })];
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => answers.shift()!);
    vi.stubGlobal('fetch', fetched);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(await openCodeGoUsage(store.parseEndpoint(input))).toBeNull();
      expect(fetched).not.toHaveBeenCalled();
      const go = store.parseEndpoint({ ...input, auth: 'api-key', baseUrl: 'https://opencode.ai/zen/go' });
      const first = await openCodeGoUsage(go);
      expect(fetched.mock.calls[0]).toMatchObject(['https://opencode.ai/inference/go/v1/usage', { redirect: 'error', headers: { Authorization: `Bearer ${input.token}` } }]);
      expect(first).toMatchObject({ ok: true, fiveHour: { utilization: 0, resetsAt: null }, sevenDay: { utilization: 100 } });
      expect(first!.limits!.map((l) => [l.kind, l.percent, l.severity])).toEqual([['session', 0, 'normal'], ['weekly_all', 100, 'critical'], ['monthly', 50, 'normal']]);
      await openCodeGoUsage(go);
      expect(fetched).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await openCodeGoUsage(go)).toMatchObject({ ok: true, sevenDay: { utilization: 100 }, degraded: { statusCode: 503 } });
      vi.setSystemTime(Date.now() + 121_000);
      expect(await openCodeGoUsage(go)).toMatchObject({ ok: false, statusCode: 403 });
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('adds an OpenCode Go account only once Go accepts its key, and never hands the key out', async () => {
    const accounts = await import('@/lib/server/opencodeAccounts');
    let status = 401;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/usage')
      ? new Response(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 1 } } }), { status })
      : new Response(JSON.stringify(url.includes('models.dev') ? { 'opencode-go': { models: { 'glm-5.3': { name: 'GLM' } } } }
        : { data: [{ id: 'glm-5.3', type: 'chat' }, { id: 'embed', type: 'embedding' }] }))));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(accounts.addOpenCodeAccount('perso', 'go-key-of-the-test')).rejects.toThrow('refused');
      expect(accounts.listEndpointAccounts()).toEqual([]);
      status = 200; vi.setSystemTime(Date.now() + 6_000);
      await accounts.addOpenCodeAccount('perso', 'go-key-of-the-test');
      await expect(accounts.addOpenCodeAccount('again', 'go-key-of-the-test')).rejects.toThrow('already here: perso');
      const [added] = accounts.listEndpointAccounts();
      expect(added).toMatchObject({ name: 'perso', alwaysShow: true, hideName: false });
      const saved = store.savedEndpoint(added!.id);
      expect(saved).toMatchObject({ model: 'glm-5.3', models: [{ id: 'glm-5.3' }] });
      expect(JSON.stringify([added, store.publicEndpoint(saved)])).not.toMatch(/go-key-of-the-test|enc:/);
      // A session on this key is this account's; the agent gets none of it.
      const session = store.parseEndpoint({ ...input, token: undefined, name: saved.name, baseUrl: saved.baseUrl, auth: saved.auth, model: saved.model }, saved);
      expect(store.publicEndpoint(session)!.keyId).toBe(added!.keyId);
      const runtimeEndpoint = store.runtimeConnection({ customEndpoint: saved }).customEndpoint as any;
      for (const own of ['keyId', 'alwaysShow', 'hideName']) expect(runtimeEndpoint).not.toHaveProperty(own);
      // Named empty = logo alone; an edit of the connection keeps both choices.
      accounts.updateOpenCodeAccount(added!.id, { name: '' });
      const { id, ...edited } = store.savedEndpoint(added!.id);
      store.saveEndpoint(store.parseEndpoint({ ...edited, token: undefined }, edited), id);
      expect(accounts.listEndpointAccounts()[0]).toMatchObject({ name: 'OpenCode Go', alwaysShow: true, hideName: true });
      accounts.removeOpenCodeAccount(added!.id);
      expect(accounts.listEndpointAccounts()).toEqual([]);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('lists a session on an OpenCode Go key under that account, not under its engine login', async () => {
    const { buildAccountGroups } = await import('@/lib/accountGroups');
    const profile = { id: 'codex-1', vpsId: 'test', provider: 'codex', number: 1, name: '', loggedIn: true, accountKey: 'k', email: 'ada@example.com', hideName: true };
    const session = (id: string, keyId?: string) => ({ id, vpsId: 'test', kind: 'codex', status: 'active', liveStatus: 'active', accountProfile: 'codex-1',
      ...(keyId ? { endpoint: { active: { name: 'Go', baseUrl: 'https://opencode.ai/zen/go', keyId } } } : {}) });
    const account = { id: 'e1', keyId: 'key1', name: 'perso', alwaysShow: false, hideName: false };
    const build = (sessions: unknown[], endpointAccounts = [account]) => buildAccountGroups({ sessions, profiles: [profile], endpointAccounts,
      enabled: { claude: true, codex: true, cursor: true, antigravity: true }, vpsName: (v: string) => v } as any)
      .map((g) => [g.provider, g.label, g.hideLabel, g.sessions.map((s) => s.id)]);
    expect(build([session('own'), session('go', 'key1'), session('other', 'key2')])).toEqual([
      ['codex', 'ada@example.com', true, ['own', 'other']], ['opencode', 'perso', false, ['go']]]);
    expect(build([session('own')])).toHaveLength(1);
    expect(build([], [{ ...account, alwaysShow: true }])).toEqual([['opencode', 'perso', false, []]]);
  });
  it('does not trust claimed browser capability results', () => {
    const endpoint = store.parseEndpoint({ ...input, checks: { claude: { ok: true, effortLevels: ['max'] } } });
    expect(endpointEfforts(endpoint, 'claude', input.model)).toEqual([]);
    const verified = { ...endpoint, checks: { claude: { ok: true, engine: 'claude' as const, model: input.model, streaming: true, tools: true, effortLevels: ['high'] } } };
    expect(endpointEfforts(store.parseEndpoint({ ...input, token: 'replacement' }, verified), 'claude', input.model)).toEqual([]);
  });
  it('collects model-specific probes for one credential and filters by engine', async () => {
    const { probeEndpoint, withEndpointChecks } = await import('@/lib/server/endpointProbe');
    const endpoint = store.parseEndpoint(input);
    for (const [engine, model] of [['claude', 'messages-model'], ['codex', 'responses-model']] as const) {
      runtime.probe = { ok: true, models: [{ id: 'messages-model' }, { id: 'responses-model' }, { id: 'chat-only' }],
        check: { ok: true, engine, model, streaming: true, tools: true, effortLevels: ['high'] } };
      await probeEndpoint({ ...endpoint, model }, engine, 'test', 'test');
    }
    runtime.probe = null;
    const merged = withEndpointChecks({ ...endpoint, model: 'responses-model' }, 'test');
    expect(endpointModels(merged, 'claude').map((m) => m.id)).toEqual(['messages-model']);
    expect(endpointModels(merged, 'codex').map((m) => m.id)).toEqual(['responses-model']);
    expect(endpointEfforts(merged, 'claude', 'messages-model')).toEqual(['high']);
    expect(endpointModelCheck(merged, 'claude', 'responses-model')).toBeUndefined();
    expect(withEndpointChecks({ ...endpoint, model: 'responses-model' }, 'another-vps').models).toEqual([]);
    const changed = store.parseEndpoint({ ...input, token: 'new-credential' }, merged);
    expect(withEndpointChecks(changed, 'test').models).toEqual([]);
    expect(endpointModels({ ...endpoint, models: [{ id: 'unverified' }] }, 'claude')).toEqual([{ id: 'unverified' }]);
    await ops.queueEndpoint('two', { ...merged, model: 'messages-model' });
    expect(store.connectionConfig(row('two').providerConfig).customEndpoint?.checks?.claude?.model).toBe('messages-model');
    runtime.probe = { ok: false, models: [], check: { ok: false, engine: 'codex', model: 'responses-model', streaming: false, tools: false } };
    await probeEndpoint({ ...endpoint, model: 'responses-model' }, 'codex', 'test', 'test');
    runtime.probe = null;
    const failed = withEndpointChecks(merged, 'test');
    expect(endpointModels(failed, 'claude').map((m) => m.id)).toEqual(['messages-model']);
    expect(endpointModels(failed, 'codex')).toEqual([]);
  });
  it('saves a session copy and leaves other sessions unchanged', async () => {
    runtime.status = 'active';
    const before = row('two');
    const endpoint = store.parseEndpoint(input);
    const saved = store.saveEndpoint(endpoint);
    const result = await ops.queueEndpoint('one', store.savedEndpoint(saved.id!));
    expect(result.active?.model).toBe(input.model);
    expect(row()).toMatchObject({ model: input.model, effort: null, fallbackModel: null });
    expect(row().providerConfig).not.toContain(input.token);
    store.saveEndpoint({ ...endpoint, name: 'Changed template' }, saved.id);
    expect(store.publicConnection(row().providerConfig).active?.name).toBe('Local');
    expect(row('two')).toEqual(before);
    expect(runtime.calls.find((c) => c.method === 'sleep_session').params.only_if_idle).toBe(true);
  });
  it('queues while thinking, applies when idle, and restores the original effort', async () => {
    runtime.status = 'thinking'; runtime.calls.length = 0;
    const pending = await ops.queueEndpoint('one', null);
    expect(pending.pending).toEqual({ endpoint: null, model: null });
    expect(row().model).toBe(input.model);
    expect(runtime.calls.some((c) => c.method === 'sleep_session')).toBe(false);
    runtime.status = 'active'; runtime.sleepBusy = true;
    await ops.applyPendingEndpoint('one');
    expect(row().model).toBe(input.model);
    runtime.sleepBusy = false;
    await ops.applyPendingEndpoint('one');
    expect(row()).toMatchObject({ model: 'original', effort: 'high' });
    expect(store.publicConnection(row().providerConfig).active).toBeNull();
    expect(store.connectionConfig(row().providerConfig).standardConnection).toBeUndefined();
  });
  it('queues parameter changes without interrupting a turn; latest selection wins and defaults clear it', async () => {
    const endpoint = { ...store.parseEndpoint(input), checks: { claude: {
      ok: true, engine: 'claude' as const, model: input.model, streaming: true, tools: true, effortLevels: ['low', 'high'],
    } } };
    const other = row('two');
    runtime.status = 'active';
    await ops.queueEndpoint('one', endpoint);
    runtime.status = 'thinking'; runtime.calls.length = 0;
    await ops.queueEndpoint('one', endpoint, 'effort=low');
    await ops.queueEndpoint('one', endpoint, 'effort=high');
    expect(row().effort).toBeNull();
    expect(store.connectionConfig(row().providerConfig).pendingConnection?.effort).toBe('effort=high');
    expect(runtime.calls.some((c) => c.method === 'sleep_session')).toBe(false);
    runtime.status = 'active';
    await ops.applyPendingEndpoint('one');
    expect(row().effort).toBe('effort=high');
    await ops.queueEndpoint('one', endpoint, null);
    expect(row().effort).toBeNull();
    expect(row('two')).toEqual(other);
    const before = row(); runtime.parameters = false;
    await expect(ops.queueEndpoint('one', endpoint, 'effort=high')).rejects.toThrow('Update the agent');
    runtime.parameters = true;
    await expect(ops.queueEndpoint('one', endpoint, 'fast=true')).rejects.toThrow('not supported');
    expect(row()).toEqual(before);
    await ops.queueEndpoint('one', { ...endpoint, model: 'another-model' });
    const switched = row();
    await expect(ops.queueEndpoint('one', endpoint, 'effort=high')).rejects.toThrow('connection changed');
    expect(row()).toEqual(switched);
  });
});
