import 'server-only';
import { createHmac, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, customEndpoints } from '@/lib/db';
import { encrypt, decrypt } from './crypto';
import { getEnvAesKey } from './masterKey';
import { isOpenCodeGo, sameEndpointAddress } from '@/lib/opencodeModels';
import { normalizeEndpointUrl, normalizeEndpointUsageUrl, type CustomEndpoint, type EndpointInput, type EndpointState } from '@/lib/customEndpoints';

export type StoredEndpoint = CustomEndpoint & { secret?: string };
export type ConnectionConfig = {
  customEndpoint?: StoredEndpoint | null;
  standardConnection?: { model: string | null; fallbackModel: string | null; effort: string | null };
  pendingConnection?: { endpoint: StoredEndpoint | null; model: string | null; effort?: string | null } | null;
  endpointError?: string | null;
  /** A fresh Codex thread still owed the visible conversation (§14.131). */
  historyHandover?: { fromThread: string | null; threadProvider: string | null; provider: string | null } | null;
  [key: string]: any;
};
export function connectionConfig(raw: string | null | undefined): ConnectionConfig {
  try { const v = JSON.parse(raw || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  catch { return {}; }
}
export function sealToken(token: string): string {
  const key = getEnvAesKey();
  if (!key) throw new Error('Configure MASTER_PASSWORD and MASTER_SALT before storing endpoint credentials.');
  return encrypt(token, key);
}
export function endpointToken(endpoint: StoredEndpoint): string {
  if (!endpoint.secret) return '';
  const key = getEnvAesKey();
  if (!key) throw new Error('Endpoint credentials cannot be decrypted.');
  try { return decrypt(endpoint.secret, key); }
  catch { throw new Error('Endpoint credentials cannot be decrypted. Re-enter the token.'); }
}
/** An OpenCode Go key's name: the session list asks for every row, so each
 *  ciphertext is opened once. */
const g = globalThis as unknown as { _endpointKeyIds?: Map<string, string | undefined> };
const keyIds = (g._endpointKeyIds ??= new Map());
export function endpointKeyId(endpoint: StoredEndpoint): string | undefined {
  const { secret } = endpoint;
  if (!secret || !isOpenCodeGo(endpoint.baseUrl)) return undefined;
  if (!keyIds.has(secret)) {
    let id: string | undefined;
    try { id = createHmac('sha256', getEnvAesKey()!).update(`endpoint-key:${endpointToken(endpoint)}`).digest('hex').slice(0, 16); }
    catch { /* unreadable credential: no account */ }
    if (keyIds.size >= 256) keyIds.delete(keyIds.keys().next().value!);
    keyIds.set(secret, id);
  }
  return keyIds.get(secret);
}
export function publicEndpoint(endpoint?: StoredEndpoint | null): CustomEndpoint | null {
  if (!endpoint) return null;
  const { secret: _secret, ...rest } = endpoint;
  const keyId = endpointKeyId(endpoint);
  return { ...rest, hasToken: !!endpoint.secret, ...(keyId ? { keyId } : {}) };
}
export function publicConnection(raw: string | null | undefined): EndpointState {
  const cfg = connectionConfig(raw);
  return {
    active: publicEndpoint(cfg.customEndpoint),
    pending: cfg.pendingConnection ? { ...cfg.pendingConnection, endpoint: publicEndpoint(cfg.pendingConnection.endpoint) } : null,
    error: cfg.endpointError ?? null,
  };
}
export function savedEndpoint(id: string): StoredEndpoint {
  const row = db.select().from(customEndpoints).where(eq(customEndpoints.id, id)).get();
  if (!row) throw new Error('Saved endpoint not found.');
  return { ...JSON.parse(row.config), id: row.id };
}
export function parseEndpoint(input: unknown, previous?: StoredEndpoint | null): StoredEndpoint {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Endpoint configuration required.');
  const raw = input as EndpointInput;
  const baseUrl = normalizeEndpointUrl(String(raw.baseUrl || ''));
  if (baseUrl.length > 2048) throw new Error('Endpoint URL is too long.');
  const auth = raw.auth;
  if (!['none', 'api-key', 'bearer'].includes(auth)) throw new Error('Invalid authentication type.');
  const model = String(raw.model || '').trim();
  if (!model || model.length > 256 || /[\r\n\x00]/.test(model)) throw new Error('Enter a model ID (up to 256 characters).');
  const sameAddress = !!previous && sameEndpointAddress(previous.baseUrl, baseUrl) && previous.auth === auth;
  const usageUrl = normalizeEndpointUsageUrl(String(raw.usageUrl ?? (sameAddress ? previous?.usageUrl : '') ?? ''));
  // A changed host must never silently inherit the old host's credential.
  let secret = sameAddress ? previous?.secret : undefined;
  if (typeof raw.token === 'string') {
    if (raw.token.length > 8192 || /[\r\n\x00]/.test(raw.token)) throw new Error('Invalid endpoint token.');
    secret = raw.token ? sealToken(raw.token) : undefined;
  }
  if (auth === 'none') secret = undefined;
  if (auth !== 'none' && !secret) throw new Error('Enter a token for this endpoint.');
  // Another address, even of the same gateway, is tested again.
  const sameCredential = sameAddress && previous!.baseUrl === baseUrl && (auth === 'none' || raw.token === undefined
    || raw.token === endpointToken(previous!));
  // Test results are populated server-side, never accepted from a form.
  return { name: String(raw.name || new URL(baseUrl).host).trim().slice(0, 100), baseUrl, auth, model, secret, usageUrl,
    ...(sameCredential ? { models: previous?.models, checks: previous?.checks } : {}) };
}
export function saveEndpoint(endpoint: StoredEndpoint, id?: string): CustomEndpoint {
  const key = id || randomUUID();
  // An edit or a test rewrites the connection, never where it shows.
  const row = id ? db.select().from(customEndpoints).where(eq(customEndpoints.id, id)).get() : undefined;
  if (row) {
    const { alwaysShow, hideName, name } = JSON.parse(row.config) as StoredEndpoint;
    endpoint = { ...endpoint, alwaysShow: endpoint.alwaysShow ?? alwaysShow,
      hideName: endpoint.hideName ?? (endpoint.name === name ? hideName : false) };
  }
  db.insert(customEndpoints).values({ id: key, config: JSON.stringify(endpoint) })
    .onConflictDoUpdate({ target: customEndpoints.id, set: { config: JSON.stringify(endpoint) } }).run();
  return publicEndpoint({ ...endpoint, id: key })!;
}
/** Only the SSH RPC boundary receives plaintext. All DB/fork/config copies retain ciphertext. */
export function runtimeConnection<T extends object | null>(config: T): T {
  if (!config) return config;
  const cfg = { ...config } as ConnectionConfig;
  delete cfg.standardConnection; delete cfg.pendingConnection; delete cfg.endpointError; delete cfg.historyHandover;
  if (cfg.customEndpoint) {
    const { usageUrl: _usageUrl, keyId: _keyId, alwaysShow: _alwaysShow, hideName: _hideName, ...endpoint } = publicEndpoint(cfg.customEndpoint)!;
    cfg.customEndpoint = { ...endpoint, token: endpointToken(cfg.customEndpoint) } as any;
  }
  return cfg as T;
}
