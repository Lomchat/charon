import 'server-only';
import { getAgentClientForVpsId, listAgentClients } from '@/lib/server/agent/AgentClientPool';
import type { GrokModel, GrokModelsResponse } from '@/lib/types/api';
import { getGrokPricing } from './grokPricing';
import { observeModels } from './modelNotices';
import { getSetting, setSetting } from './settings';
import { priceFor } from '@/lib/modelPricing';
import { adaptEffortForModel } from '@/lib/modelParams';

// ── Grok Build's model catalog — GET /api/grok/models ────────────────────────
//
// What `grok` offers the signed-in account (`grok_list_models`, a short-lived
// CLI). The plan decides the list, so it is the account's, not the box's: ONE
// hub-wide copy, persisted so a restart costs no launch.
//
// The reasoning axis is PER MODEL (`effortAxis:'model'`): each row carries its
// own parameters, which the effort control fills itself from (§14.103).
//
// Prices, and which models the plan includes, come from a DIFFERENT source (a
// public doc, `grokPricing.ts`) with its own TTL: joined on READ, so a rate
// never outlives its table and a docs outage costs a column, not the list.
//
// Never throws: a failure is not cached and falls back to the last good list.

const TTL_MS = 30 * 60_000;
type Stored = { at: number; models: GrokModel[] };
const g = globalThis as unknown as { _grokModelsInflight?: Promise<GrokModelsResponse> | null };

function stored(): Stored | null {
  try {
    const v = JSON.parse(getSetting('grok.models_cache') || 'null') as Stored | null;
    return v && Array.isArray(v.models) && v.models.length ? v : null;
  } catch { return null; }
}

async function withPrices(models: GrokModel[]): Promise<GrokModel[]> {
  try {
    const table = await getGrokPricing();
    return models.map((m) => ({ ...m, ...priceFor(table, m.label, m.id) }));
  } catch {
    return models;
  }
}

async function answer(s: Stored | null, reason?: string, error?: string): Promise<GrokModelsResponse> {
  if (s) return { ok: true, models: await withPrices(s.models) };
  return { ok: false, models: [], reason: reason ?? 'error', error: error ?? 'catalog unavailable' };
}

/** A connected VPS with the CLI, preferring the one asked for. */
function capableVps(preferred?: string | null): string | null {
  const clients = listAgentClients().filter((c) => c.status === 'connected' && c.hello?.grok_available);
  return (preferred && clients.find((c) => c.vps.id === preferred)?.vps.id) ?? clients[0]?.vps.id ?? null;
}

async function fetchModels(vpsId: string): Promise<GrokModelsResponse> {
  try {
    const r = await getAgentClientForVpsId(vpsId).call<{ ok?: boolean; models?: GrokModel[]; reason?: string; error?: string }>(
      'grok_list_models', {}, { timeoutMs: 90_000 });
    if (!r?.ok || !Array.isArray(r.models) || !r.models.length) return await answer(stored(), r?.reason, r?.error);
    const next: Stored = { at: Date.now(), models: r.models };
    setSetting('grok.models_cache', JSON.stringify(next));
    observeModels('grok', next.models.map((m) => ({ id: m.id, label: m.label })));
    return await answer(next);
  } catch (e: any) {
    const tooOld = e?.code === -32601;
    return answer(stored(), tooOld ? 'unsupported' : 'error', tooOld ? 'agent too old — update the agent' : String(e?.message ?? e));
  }
}

/** The catalog: the stored copy at once (refreshed behind the answer when it
 *  is old); only a hub that never read one waits for the CLI. */
export async function getGrokModels(vpsId?: string | null): Promise<GrokModelsResponse> {
  const known = stored();
  if (known && Date.now() - known.at < TTL_MS) return answer(known);
  const box = capableVps(vpsId);
  if (!box) return answer(known, 'offline', 'no connected machine has the Grok Build CLI');
  g._grokModelsInflight ??= fetchModels(box).finally(() => { g._grokModelsInflight = null; });
  return known ? answer(known) : g._grokModelsInflight;
}

// How long a session CREATE may wait on a catalog this hub has never seen.
const ADAPT_WAIT_MS = 5_000;

/**
 * The effort column a new session persists beside `modelId`, adapted to that
 * model (`adaptEffortForModel`): a Settings default can pair a model with
 * another model's knobs. Never throws; a catalog that cannot answer in time
 * keeps the value as given.
 */
export async function adaptGrokEffortForVps(
  vpsId: string, modelId: string | null, effort: string | null,
): Promise<string | null> {
  if (!effort || !modelId) return effort || null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      getGrokModels(vpsId),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ADAPT_WAIT_MS); }),
    ]);
    return r?.ok ? adaptEffortForModel(r.models, modelId, effort) : effort;
  } catch {
    return effort;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
