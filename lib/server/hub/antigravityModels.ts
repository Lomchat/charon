import 'server-only';
import { getAgentClientForVpsId, listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { getSetting, setSetting } from './settings';
import { observeModels } from './modelNotices';
import { ANTIGRAVITY_EFFORTS } from '@/lib/sessionCapabilities';
import type { CodexModelPick, CodexModelsResponse } from '@/lib/types/api';

// ── Antigravity model catalog — GET /api/antigravity/models ──────────────────
//
// What agy offers the signed-in Google account: model FAMILIES and, per family,
// its thinking levels (`antigravity_list_models`, a short-lived `agy acp`).
// The tier decides the list (Pro adds Gemini 4 Neon/Carbon/Argon and the Claude
// models), so the catalog is the account's, not the box's: ONE hub-wide copy,
// persisted so a restart costs no agy launch. Same row shape as Codex's, so the
// pickers reuse that machinery. Failures are not cached and fall back to the
// last good list.

const TTL_MS = 30 * 60_000;
type Stored = { at: number; models: CodexModelPick[]; defaultModel: string | null };
const g = globalThis as unknown as { _agyModelsInflight?: Promise<CodexModelsResponse> | null };

function stored(): Stored | null {
  try {
    const v = JSON.parse(getSetting('antigravity.models_cache') || 'null') as Stored | null;
    return v && Array.isArray(v.models) ? v : null;
  } catch { return null; }
}

function response(s: Stored | null, error?: string): CodexModelsResponse {
  const models = (s?.models ?? []).map((m) => ({ ...m, isDefault: m.id === s?.defaultModel }));
  return { ok: !!s && !error, models, efforts: [...ANTIGRAVITY_EFFORTS], ...(error ? { error } : {}) };
}

/** A connected VPS with the runtime, preferring the one asked for. */
function capableVps(preferred?: string | null): string | null {
  const clients = listAgentClients().filter((c) => c.status === 'connected' && c.hello?.antigravity_available);
  return (preferred && clients.find((c) => c.vps.id === preferred)?.vps.id) ?? clients[0]?.vps.id ?? null;
}

async function fetchModels(vpsId: string): Promise<CodexModelsResponse> {
  try {
    const r = await getAgentClientForVpsId(vpsId).call<{
      ok?: boolean; error?: string; default_model?: string | null;
      models?: { id: string; label?: string; efforts?: string[] }[];
    }>('antigravity_list_models', {}, { timeoutMs: 90_000 });
    if (!r?.ok || !Array.isArray(r.models)) return response(stored(), r?.error ?? 'catalog unavailable');
    const models: CodexModelPick[] = r.models
      .filter((m) => typeof m?.id === 'string' && m.id)
      .map((m) => ({
        id: m.id, label: String(m.label || m.id),
        efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === 'string') : [],
      }));
    const next: Stored = { at: Date.now(), models, defaultModel: r.default_model ?? null };
    setSetting('antigravity.models_cache', JSON.stringify(next));
    observeModels('antigravity', models.map((m) => ({ id: m.id, label: m.label })));
    return response(next);
  } catch (e: any) {
    const tooOld = e?.code === -32601;
    return response(stored(), tooOld ? 'agent too old — update the agent' : String(e?.message ?? e));
  }
}

/** The catalog (fresh copy, else a refresh). Never throws. */
export async function getAntigravityModels(vpsId?: string | null): Promise<CodexModelsResponse> {
  const s = stored();
  if (s && Date.now() - s.at < TTL_MS) return response(s);
  return refreshAntigravityModels(vpsId);
}

/** Re-read the catalog from an agent (deduped). Never throws. */
export function refreshAntigravityModels(vpsId?: string | null): Promise<CodexModelsResponse> {
  if (g._agyModelsInflight) return g._agyModelsInflight;
  const target = capableVps(vpsId);
  if (!target) return Promise.resolve(response(stored(), 'no connected machine has the Antigravity CLI'));
  const run = fetchModels(target).finally(() => { g._agyModelsInflight = null; });
  g._agyModelsInflight = run;
  return run;
}
