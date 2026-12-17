import type { UsageStats } from '@/lib/usageStats';

// The Usage view's dataset in this page (§14.141): asked as soon as someone
// reaches for the view, kept while the page lives.

let kept: UsageStats | null = null;
let asking: Promise<string | null> | null = null;

export const keptUsage = (): UsageStats | null => kept;

/** Asks for the dataset, or for what changed since the one kept. Answers why
 *  there is still none; one request at a time. */
export function askUsage(): Promise<string | null> {
  return asking ??= ask().finally(() => { asking = null; });
}

async function ask(): Promise<string | null> {
  const res = await fetch(`/api/usage/stats${kept ? `?have=${encodeURIComponent(kept.rev)}` : ''}`).catch(() => null);
  const body = res?.status === 200 ? await res.json().catch(() => null) as UsageStats | null : null;
  if (body?.hours) kept = body;
  return kept ? null : res ? `HTTP ${res.status}` : 'The hub does not answer';
}

/** The view is about to open: its code and its data, side by side. */
export function preloadUsage(): void {
  void import('./UsageModal').catch(() => { /* the opening itself will say */ });
  if (!kept) void askUsage();
}
