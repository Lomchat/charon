'use client';
import { api } from '@/lib/api';
import type { GrokModelsResponse } from '@/lib/types/api';

// Per-VPS cache of the Grok model catalog. Per-VPS for the same reason as
// Codex's (§14.59): the catalog is ACCOUNT-driven, so it belongs to whichever
// account that box signed in as — not to the hub. Only successful responses
// persist; invalidation also prevents an older in-flight request repopulating.
const inflight = new Map<string, Promise<GrokModelsResponse>>();
const cached = new Map<string, GrokModelsResponse>();

export function getGrokModels(vpsId: string): Promise<GrokModelsResponse> {
  const hit = cached.get(vpsId);
  if (hit) return Promise.resolve(hit);
  let p = inflight.get(vpsId);
  if (!p) {
    let request!: Promise<GrokModelsResponse>;
    request = api.getGrokModels(vpsId)
      .then((r) => {
        if (inflight.get(vpsId) === request) {
          if (r.ok) cached.set(vpsId, r);
          inflight.delete(vpsId);
        }
        return r;
      })
      .catch((e) => {
        if (inflight.get(vpsId) === request) inflight.delete(vpsId);
        throw e;
      });
    p = request;
    inflight.set(vpsId, p);
  }
  return p;
}

/** Synchronous first-render read; null until the first fetch resolves. */
export function peekGrokModels(vpsId: string): GrokModelsResponse | null {
  return cached.get(vpsId) ?? null;
}

export function invalidateGrokModels(vpsId?: string): void {
  if (vpsId) { cached.delete(vpsId); inflight.delete(vpsId); }
  else { cached.clear(); inflight.clear(); }
}
