import 'server-only';
import { eq } from 'drizzle-orm';
import { db, customEndpoints } from '@/lib/db';
import type { AccountUsage } from '@/lib/server/hub/types';
import { OPENCODE_GO, type EndpointAccount } from '@/lib/providerAccounts';
import type { EndpointModel } from '@/lib/customEndpoints';
import { emitAccountsChanged } from './accounts/engine';
import { endpointKeyId, parseEndpoint, savedEndpoint, saveEndpoint, type StoredEndpoint } from './customEndpoints';
import { enrichEndpoint } from './opencodeModels';
import { openCodeGoUsage } from './opencodeUsage';

// An OpenCode Go account has no harness: it IS a saved custom endpoint (its
// key, its address), shown beside the logins. Claude and Codex sessions run on
// it; `keyId` ties them to it. Nothing here is a provider (§14.102).

const BASE_URL = 'https://opencode.ai/inference/go';
const MAX_CATALOG = 2 * 1024 * 1024;

/** One account per key, in the order they were saved. */
export function listEndpointAccounts(): EndpointAccount[] {
  const accounts = new Map<string, EndpointAccount>();
  for (const row of db.select().from(customEndpoints).all()) {
    let endpoint: StoredEndpoint;
    try { endpoint = JSON.parse(row.config); } catch { continue; }
    const keyId = endpointKeyId(endpoint);
    if (!keyId || accounts.has(keyId)) continue;
    accounts.set(keyId, { id: row.id, keyId, name: endpoint.name,
      alwaysShow: endpoint.alwaysShow === true, hideName: endpoint.hideName === true });
  }
  return [...accounts.values()];
}

function account(id: string): StoredEndpoint {
  const endpoint = savedEndpoint(id);
  if (!endpointKeyId(endpoint)) throw new Error('Not an OpenCode Go account.');
  return endpoint;
}

export async function endpointAccountUsage(id: string, force: boolean): Promise<{ keyId: string; usage: AccountUsage | null }> {
  const endpoint = account(id);
  return { keyId: endpointKeyId(endpoint)!, usage: await openCodeGoUsage(endpoint, force) };
}

/** Go's public model list; the first one is the connection's default. */
async function goModels(): Promise<EndpointModel[]> {
  const r = await fetch(`${BASE_URL}/v1/models`, {
    signal: AbortSignal.timeout(10_000), redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': 'Charon' },
  });
  const text = r.ok ? await r.text() : '';
  if (!text || text.length > MAX_CATALOG) throw new Error('No model list');
  const rows = (JSON.parse(text) as { data?: unknown }).data;
  return (Array.isArray(rows) ? rows : []).flatMap((m: { id?: unknown; type?: unknown }) =>
    typeof m?.id === 'string' && m.id && m.id.length <= 256 && (m.type === undefined || m.type === 'chat') ? [{ id: m.id }] : []).slice(0, 500);
}

/** A key becomes an account once Go itself has answered for it. */
export async function addOpenCodeAccount(name: string, token: string): Promise<void> {
  const draft = parseEndpoint({ name: name.trim() || OPENCODE_GO, baseUrl: BASE_URL, auth: 'bearer', token: token.trim(), model: 'pending' });
  const twin = listEndpointAccounts().find((a) => a.keyId === endpointKeyId(draft));
  if (twin) throw new Error(`This key is already here: ${twin.name}.`);
  const usage = await openCodeGoUsage(draft, true);
  if (usage?.statusCode === 401) throw new Error('OpenCode refused this key.');
  if (usage?.statusCode === 403) throw new Error('This key has no OpenCode Go subscription.');
  if (!usage?.ok) throw new Error('OpenCode did not answer. Try again.');
  const models = await goModels().catch(() => []);
  if (!models.length) throw new Error('OpenCode did not answer. Try again.');
  saveEndpoint(await enrichEndpoint({ ...draft, model: models[0]!.id, models, alwaysShow: true, hideName: !name.trim() }));
  emitAccountsChanged();
}

export function updateOpenCodeAccount(id: string, change: { name?: string; alwaysShow?: boolean }): void {
  const { id: _id, ...endpoint } = account(id);
  const name = change.name?.trim().slice(0, 100);
  saveEndpoint({ ...endpoint, ...(name !== undefined ? { name: name || OPENCODE_GO, hideName: !name } : {}), ...(change.alwaysShow !== undefined ? { alwaysShow: change.alwaysShow } : {}) }, id);
  emitAccountsChanged();
}

export function removeOpenCodeAccount(id: string): void {
  account(id);
  db.delete(customEndpoints).where(eq(customEndpoints.id, id)).run();
  emitAccountsChanged();
}
