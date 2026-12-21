import 'server-only';
import { listAgentClients } from '@/lib/server/agent/AgentClientPool';
import { getCodexModelsForVps } from './codexModels';
import { refreshCursorModelsForVps } from './cursorModels';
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
      const codex = isBackendEnabled('codex');
      const cursor = isBackendEnabled('cursor');
      // Sequential and connected-only: do not queue RPCs on offline machines.
      for (const client of listAgentClients()) {
        if (client.status !== 'connected') continue;
        if (codex && client.hello?.codex_available) {
          await getCodexModelsForVps(client.vps.id);
        }
        // Cursor's catalog costs a bridge launch, so this tick is also what
        // keeps the picker instant: it refreshes the stored copy in the
        // background instead of making whoever opens the control wait.
        if (cursor && client.hello?.cursor_available) {
          const r = await refreshCursorModelsForVps(client.vps.id);
          if (r.ok && r.models.length) {
            observeModels('cursor', r.models.map((m) => ({ id: m.id, label: m.label })));
          }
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
