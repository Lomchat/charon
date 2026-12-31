import 'server-only';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { getCodexModelsForVps } from './codexModels';
import { getGrokModels } from './grokModels';
import { getAntigravityModels } from './antigravityModels';
import { getMergedModels, refreshModelsIfStale } from './modelSync';
import { observeModels } from './modelNotices';
import { isBackendEnabled } from './settings';

const INTERVAL_MS = 5 * 60_000;
const g = globalThis as unknown as {
  _modelWatch?: { timer: ReturnType<typeof setInterval>; running: boolean };
};

export function armModelWatch(): void {
  if (g._modelWatch) return;
  const tick = async () => {
    const state = g._modelWatch!;
    if (state.running) return;
    state.running = true;
    try {
      // A backend switched off on this hub (`<id>.enabled`) is not watched:
      // installed on a machine or not, its catalog is read only when a
      // picker asks, and it announces nothing (modelNotices.ts).
      if (isBackendEnabled('claude')) {
        observeModels('claude', getMergedModels());
        refreshModelsIfStale();
      }
      // One hub-wide copy (account-driven), re-read when older than its TTL.
      if (isBackendEnabled('antigravity')
          && listAgentClients().some((c) => c.status === 'connected' && c.hello?.antigravity_available)) {
        await getAntigravityModels();
      }
      if (isBackendEnabled('grok') && listAgentClients().some((c) => c.status === 'connected' && c.hello?.grok_available)) {
        await getGrokModels();
      }
      const codex = isBackendEnabled('codex');
      // Sequential and connected-only: do not queue RPCs on offline machines.
      for (const client of listAgentClients()) {
        if (client.status !== 'connected') continue;
        if (codex && client.hello?.codex_available) {
          await getCodexModelsForVps(client.vps.id);
        }
      }
    } catch (error) {
      console.warn('[modelWatch] catalog refresh failed', error);
    } finally { state.running = false; }
  };
  const timer = setInterval(() => { void tick(); }, INTERVAL_MS);
  timer.unref?.();
  g._modelWatch = { timer, running: false };
  // Establish Claude's baseline from the last successful API catalog.
  observeModels('claude', getMergedModels());
  const first = setTimeout(() => { void tick(); }, 30_000);
  first.unref?.();
}
