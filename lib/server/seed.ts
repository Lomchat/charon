import 'server-only';
import { armRoutineScheduler } from '@/lib/server/hub/routines';
import { armAutoSleep } from '@/lib/server/hub/autoSleep';
import { armToolOutputTrim } from '@/lib/server/hub/toolOutputTrim';
import { armModelWatch } from './hub/modelWatch';
import { migrationV2IfNeeded } from './migrationV2';
import { migrateSessionIdsToHashed, cleanupExpiredSessions } from './auth';
import { autoConnectAgentsIfNeeded } from './agent/autoConnect';
import { addFirstMachine } from './agent/firstMachine';
import { startTelegramBot } from './hub/telegram';
import { armSdkAutoUpdate } from './hub/sdkWatch';
import { armUsageLedger } from './usage/service';
import { encryptSecretsAtRest, seedSettingsFromEnv } from './hub/settings';
import { reconcileTabs, seedTabsIfEmpty } from '@/lib/server/hub/tabs';
import { validateConfigAtBoot } from './configCheck';
import { reconcileShellsOnBoot, armShellReconcileLoop } from './shell/shellSession';
import { ensureSessionHandles } from './agent/sessionHandles';
import { armScheduledResumes } from './agent/scheduledResume';
import { armReminders } from './hub/reminders';
import { rawSqlite } from '@/lib/db';
import { CONVERSATION_INDEX_NAME, ensureConversationIndex } from '@/lib/db/conversationIndex';

// ── Boot seed, retryable per sub-system (P1.6) ──────────────────────────────
// Since §14.45 this is the GUARANTEED agent-arming path (server/http/boot.ts
// + the SSE/focus routes all call it). The old version latched a single
// `initialized` flag BEFORE running anything: a transient failure (e.g.
// SQLITE_BUSY in migrationV2 during a restart storm) was logged once and
// NEVER retried for the life of the process.
//
// Now each step keeps its own ok/pending state:
//   - a failed step is retried with exponential backoff (5s → 5min cap),
//     driven by a timer AND opportunistically by the next hot-path call;
//   - the hot path stays O(1) once everything is ok (single boolean check);
//   - every underlying step is idempotent (marker-gated migrations,
//     globalThis-guarded singletons), so re-running a succeeded step is
//     harmless anyway — the per-step state just avoids pointless work.
//
// The async step (shell reconcile) is marked ok optimistically to prevent a
// concurrent double-fire, and flipped back for retry if its promise rejects.

type Step = {
  name: string;
  run: () => void | Promise<unknown>;
};

const STEPS: Step[] = [
  // Warn-only env/config sanity (P1.8): placeholders, weak MASTER_SALT,
  // DB perms. Loud in logs, never blocking.
  { name: 'configCheck', run: () => validateConfigAtBoot() },
  // One-shot data migration: pre-v2 'active' sessions → 'sleeping' (no-op on
  // fresh / already-migrated DBs).
  { name: 'migrationV2', run: () => migrationV2IfNeeded() },
  // One-shot: rehash legacy plaintext session ids (marker-gated — existing
  // cookies stay valid, lookups hash the cookie value).
  { name: 'sessionIdHash', run: () => migrateSessionIdsToHashed() },
  // Idempotent (prefix-gated): encrypt secret settings at rest (enc:v1:).
  { name: 'secretsAtRest', run: () => encryptSecretsAtRest() },
  // .env values that AMORCE a setting on a fresh DB and never touch it again
  // (§14.100). Must run before autoConnect: a session started by the boot
  // reconcile resolves claude.setting_sources.
  { name: 'settingsFromEnv', run: () => seedSettingsFromEnv() },
  // The conversation view's partial index (lib/db/conversationIndex.ts):
  // created here only on a small table; a large one gets it offline
  // (compact-thinking --vacuum, never a migration on the live DB).
  {
    name: 'conversationIndex',
    run: () => {
      if (ensureConversationIndex(rawSqlite()) === 'deferred') {
        console.warn(`[seed] ${CONVERSATION_INDEX_NAME} missing on a large table: the tools-hidden window `
          + 'stays on the slow plan until `scripts/compact-thinking.mjs --offline --index` creates it');
      }
    },
  },
  // Provider-neutral peer addresses. Must run before autoConnect so every
  // start/resume hands the daemon a durable handle, never a derived guess.
  { name: 'sessionHandles', run: () => ensureSessionHandles() },
  // Housekeeping: purge expired session rows + stale in-memory AES keys
  // (had ZERO callers before 2026-07-22 — expired rows accumulated forever).
  // Boot-time + daily interval, unref'd.
  {
    name: 'sessionCleanup',
    run: () => {
      cleanupExpiredSessions().catch(() => {});
      const t = setInterval(() => { cleanupExpiredSessions().catch(() => {}); }, 24 * 3600 * 1000);
      (t as unknown as { unref?: () => void }).unref?.();
    },
  },
  // For each VPS: connect the AgentClient (background, non-blocking) + arm
  // the onStatus('connected')→reconcile self-healing hook. THE load-bearing
  // step (§14.45).
  { name: 'modelWatch', run: () => armModelWatch() },
  { name: 'autoConnect', run: () => autoConnectAgentsIfNeeded() },
  // After it: the install starts the agent it would fail to reach.
  { name: 'firstMachine', run: () => addFirstMachine() },
  // Durable rate-limit recovery jobs. Requeues a job claimed immediately
  // before a crash, then arms one unref'd timer for the earliest UTC instant.
  { name: 'scheduledResumes', run: () => armScheduledResumes() },
  // Workspace layout (§14.78): drop tabs whose referent is gone — install
  // tabs ALWAYS (installs are in-memory and never survive a restart) — then
  // seed one pinned tab per live session the very first time, so the bar
  // isn't empty on the release that introduces it.
  {
    name: 'tabs',
    run: () => {
      reconcileTabs();
      seedTabsIfEmpty();
    },
  },
  // Prune persistent-shell rows whose remote shell is gone (best-effort,
  // per-VPS, non-blocking).
  { name: 'shellReconcile', run: () => reconcileShellsOnBoot() },
  // Periodic BIDIRECTIONAL shell reconcile: prunes DB phantoms AND kills
  // agent-side shells with no DB row (2-tick grace). Singleton, unref'd.
  { name: 'shellReconcileLoop', run: () => armShellReconcileLoop() },
  // Poll Telegram (no-op if not configured, idempotent).
  { name: 'telegram', run: () => startTelegramBot() },
  // SDK freshness tick: PyPI latest + idle auto-update + notifications
  // (globalThis-guarded singleton, idempotent).
  { name: 'sdkWatch', run: () => armSdkAutoUpdate() },
  // Routines (§14.120): the hub's own weekly clock (globalThis singleton).
  { name: 'routines', run: () => armRoutineScheduler() },
  // Reminders (§14.142): prompts sent back to their own conversation.
  { name: 'reminders', run: () => armReminders() },
  // Auto-sleep (§14.137): idle sessions doze to free their processes.
  { name: 'autoSleep', run: () => armAutoSleep() },
  { name: 'toolOutputTrim', run: () => armToolOutputTrim() },
  // The usage ledger (§14.141): what every machine's transcripts gained.
  { name: 'usageLedger', run: () => armUsageLedger() },
];

const stepOk = new Set<string>();
let allOk = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 5_000;
const RETRY_DELAY_MAX_MS = 5 * 60_000;

function scheduleRetry() {
  if (retryTimer || allOk) return;
  const delay = retryDelayMs;
  retryDelayMs = Math.min(retryDelayMs * 2, RETRY_DELAY_MAX_MS);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    seedInitialData();
  }, delay);
  // Don't keep the process alive just for a seed retry.
  (retryTimer as any).unref?.();
}

export function seedInitialData() {
  if (allOk) return;
  for (const step of STEPS) {
    if (stepOk.has(step.name)) continue;
    try {
      const r = step.run();
      stepOk.add(step.name);
      if (r && typeof (r as Promise<unknown>).catch === 'function') {
        (r as Promise<unknown>).catch((e) => {
          console.error(`[seed] ${step.name} failed (async), will retry`, e);
          stepOk.delete(step.name);
          allOk = false;
          scheduleRetry();
        });
      }
    } catch (e) {
      console.error(`[seed] ${step.name} failed, will retry`, e);
    }
  }
  allOk = STEPS.every((s) => stepOk.has(s.name));
  if (allOk) {
    retryDelayMs = 5_000; // reset for a potential future async flip-back
  } else {
    scheduleRetry();
  }
}
