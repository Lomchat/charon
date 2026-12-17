'use client';
import { useSyncExternalStore } from 'react';
import { preloadUsage } from './usageData';
import type { View } from './usageModel';

// Where the Usage modal opens (§14.141). Any surface opens it (the header, an
// account's gauges); ONE host draws it (UsageModalHost).

export type UsageTarget = { view: View; accountId: string | null };
let target: UsageTarget | null = null;
const listeners = new Set<() => void>();

function publish(next: UsageTarget | null): void {
  target = next;
  for (const l of listeners) l();
}
export function openUsage(view: View = 'overview', accountId: string | null = null): void { preloadUsage(); publish({ view, accountId }); }
export function closeUsage(): void { publish(null); }

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useUsageTarget(): UsageTarget | null {
  return useSyncExternalStore(subscribe, () => target, () => null);
}
