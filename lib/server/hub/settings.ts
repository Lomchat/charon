import 'server-only';
import { DEFAULT_NOTIFICATION_SOUNDS } from '@/lib/notificationSounds';
import { NOTIFICATION_EVENTS, type NotificationEvent } from '@/lib/notificationPreferences';
import { eq } from 'drizzle-orm';
import { db, appSettings } from '@/lib/db';
import { encrypt, tryDecrypt } from '@/lib/server/crypto';
import { getEnvAesKey } from '@/lib/server/masterKey';
import { parseSettingSources } from '@/lib/settingSources';
import { DEFAULT_THEME_ID } from '@/app/themes';
import { DEFAULT_DENSITY } from '@/app/density';
import { DEFAULT_DICTATION_LANG } from '@/app/dictation';
import { PROVIDERS, type SessionProvider } from '@/lib/sessionCapabilities';

// ── At-rest encryption of secret settings (P0.7) ────────────────────────────
// Secret values are stored as `enc:v1:<aes-256-gcm blob>` (key = scrypt of
// MASTER_PASSWORD+MASTER_SALT, cf. masterKey.ts). Encryption/decryption is
// TRANSPARENT here: every consumer keeps reading plaintext via getSetting.
// The versioned prefix makes migration idempotent (a plaintext row is
// re-encrypted at boot by encryptSecretsAtRest; an encrypted one is left
// alone) and leaves room for a future v2. If the env key is missing we
// degrade to plaintext-at-rest with a warning — a misconfigured env must
// never brick the hub. CHANGING MASTER_PASSWORD/MASTER_SALT without
// re-encrypting loses these values (docs/server.md § The password): the
// decrypt fails closed → getSetting returns '' and the UI shows the secret
// as unconfigured (re-enter it to recover).
const SECRET_SETTING_KEYS: ReadonlySet<string> = new Set([
  'telegram.bot_token',
  'claude.api_key',
  'vapid.private',
]);
const ENC_PREFIX = 'enc:v1:';
let warnedNoKey = false;

function encryptForRest(value: string): string {
  if (!value) return value;
  const key = getEnvAesKey();
  if (!key) {
    // Fail-CLOSED in production (Codex 13.6): "encrypted at rest" is only a
    // guarantee if a missing/invalid key refuses the write — the settings
    // POST surfaces the error to the operator instead of silently storing
    // plaintext. Dev stays fail-open (plaintext + loud warning) so a bare
    // checkout keeps working.
    if (process.env.NODE_ENV === 'production') {
      throw new Error('cannot store secret: MASTER_PASSWORD/MASTER_SALT missing or MASTER_SALT is not valid hex');
    }
    if (!warnedNoKey) {
      warnedNoKey = true;
      console.error('[settings] MASTER_PASSWORD/MASTER_SALT missing — secret settings stored in PLAINTEXT (dev only)');
    }
    return value;
  }
  return ENC_PREFIX + encrypt(value, key);
}

function decryptFromRest(stored: string): string {
  if (!stored.startsWith(ENC_PREFIX)) {
    // Historical PLAINTEXT value (pre-migration). In production WITHOUT a
    // valid key, refuse to serve it (Codex 16.6): the boot migration could
    // not run, and silently using plaintext would perpetuate a fail-open
    // state the operator believes is encrypted. With a valid key it is
    // served normally — encryptSecretsAtRest converts it at the next seed
    // pass anyway (idempotent, prefix-gated).
    if (stored && process.env.NODE_ENV === 'production' && !getEnvAesKey()) {
      console.error('[settings] refusing to USE a plaintext stored secret in production without a valid MASTER key (fix MASTER_PASSWORD/MASTER_SALT, then re-enter or let the boot migration encrypt it) — treating as unset');
      return '';
    }
    return stored;
  }
  const key = getEnvAesKey();
  const pt = key ? tryDecrypt(stored.slice(ENC_PREFIX.length), key) : null;
  if (pt == null) {
    console.error('[settings] failed to decrypt a secret setting (MASTER_PASSWORD/MASTER_SALT changed?) — treating as unset');
    return '';
  }
  return pt;
}

// Internal push identity: legacy stored value, env default, then generic fallback.
// VAPID keys/subject are not exposed through the settings UI/API.
const DEFAULTS = {
  'ssh.private_key_path': '/root/.ssh/id_rsa',
  // NOTE: session.max_active / retention.killed_days were REMOVED (P1.7) —
  // they were exposed in the UI but had zero runtime consumers (decorative
  // settings). Re-add only WITH an implementation.
  ...Object.fromEntries(NOTIFICATION_EVENTS.map(({ id }) => [`telegram.notify.${id}`, 'true'])) as Record<`telegram.notify.${NotificationEvent}`, string>,
  // Legacy keys retained only for reading/migrating old preferences.
  'notif.global_enabled': 'true',
  'shell.notify_idle': 'true',
  'vapid.subject': process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
  'telegram.enabled': 'false',
  'telegram.bot_token': '',
  'telegram.chat_id': '',
  // Public base URL of this hub (e.g. https://charon.example.com), used to
  // build absolute deep-links in Telegram messages (the hub only binds to
  // HOST:PORT locally and has no idea of its public origin). Empty = no link
  // appended. Trailing slash is tolerated (stripped when building links).
  'app.public_url': '',
  // Active look, an id from app/themes.ts. Hub-wide and validated on write, so
  // an id dropped from the code degrades to the default rather than rendering
  // a page against tokens nothing defines.
  'app.theme': DEFAULT_THEME_ID,
  // Hub-wide display size, 'default' | 'small' (app/density.ts).
  'app.density': DEFAULT_DENSITY,
  // Hours of silence before the hub puts a session to sleep, '0' = off
  // (lib/autoSleep.ts, §14.137). One of AUTO_SLEEP_HOURS.
  'sessions.auto_sleep_hours': '48',
  // Hours of silence before a finished sub-session sleeps out of sight, then
  // is deleted; '0' = off (§14.137). SUB_SLEEP_HOURS / SUB_DELETE_HOURS.
  'sessions.sub_sleep_hours': '1',
  'sessions.sub_delete_hours': '24',
  // 'true' = long tool outputs of sessions idle for 30 days lose their middle,
  // for good (lib/server/hub/toolOutputTrim.ts).
  'storage.trim_tool_outputs': 'false',
  // The zone of the last browser a human used: what "9 o'clock" means to a
  // reminder (§14.142). '' = the hub's own. Written by POST /api/focus.
  'user.timezone': '',
  // How file icons are drawn hub-wide: 'colored' | 'mono' | 'classic'.
  'app.file_icons': 'colored',
  // The language the composer's microphone listens in (app/dictation.ts).
  'app.dictation_lang': DEFAULT_DICTATION_LANG,
  // The in-app notification sounds, ids from lib/notificationSounds.ts.
  'notifications.sound_finished': DEFAULT_NOTIFICATION_SOUNDS.finished,
  'notifications.sound_error': DEFAULT_NOTIFICATION_SOUNDS.error,
  // Per-backend availability in the UI, hub-wide. 'false' HIDES every launcher
  // for that backend (sidebar ＋, tab-bar ＋, the new-session wizard); existing
  // sessions of that kind keep running and stay visible. Default ON — a fresh
  // install must not look like it lost a backend. cf. app/enabledBackends.ts.
  'claude.enabled': 'true',
  'codex.enabled': 'true',
  // Opt-in (§14.103): Cursor needs its runtime installed and an account
  // signed in, so a hub does not advertise it until someone asks.
  'cursor.enabled': 'false',
  // Opt-in too: Antigravity needs its CLI installed and a Google account.
  'antigravity.enabled': 'false',
  // Global defaults for Claude model / fallback / effort. Empty string =
  // not set → the agent passes nothing → SDK default applies.
  // New sessions inherit these unless overridden in NewSessionDialog.
  // Free-form strings (model IDs like 'claude-opus-4-7-...' /
  // 'claude-opus-4-8-...'). For effort, valid values are 'low', 'medium',
  // 'high', 'xhigh', 'max' (mirrors claude_agent_sdk.EffortLevel).
  'claude.default_model': '',
  'claude.default_fallback_model': '',
  'claude.default_effort': '',
  // 'true' = new Claude sessions start with ultracode on (§14.56).
  'claude.default_ultracode': '',
  // 'true' = new Claude sessions start with the CLI's fast mode asked for.
  'claude.default_fast_mode': '',
  // 'false' = no recap under each finished turn (§14.122); '' = on.
  'claude.auto_recap': '',
  // 'false' = no live text preview, each block appears once complete; '' = on.
  'claude.live_text': '',
  // 'false' = no next-prompt suggestion in the composer (§14.138); '' = on.
  // Claude applies a change at each session's next start; Codex at once.
  'claude.prompt_suggestions': '',
  'codex.prompt_suggestions': '',
  // '400000' = compact before 400K tokens; '' = 1M (default). Fleet-wide,
  // applied at each session's next start (claudeAutoCompactWindow).
  'claude.auto_compact_window': '',
  // 'false' = a safeguards refusal stops the turn in error; '' = another
  // model takes the session over (the CLI's default, §14.143).
  'claude.switch_on_flag': '',
  // Safe source default. An installation may explicitly choose Claude's
  // total-bypass `auto` mode in Settings; new sessions copy the resolved mode.
  'claude.default_permission_mode': 'normal',
  // Which on-disk settings files a Claude session loads (§14.100): the
  // canonical comma list over user|project|local, or 'none' for isolation.
  // 'project' is the historical hard-coded behaviour (repo settings +
  // CLAUDE.md, the box's own ~/.claude/settings.json ignored) and stays the
  // default so an upgrade changes nothing. This is the FLEET default; a VPS
  // overrides it (vps.claudeSettingSources) and a session overrides that.
  // Seeded ONCE from CHARON_CLAUDE_SETTING_SOURCES — see seedSettingsFromEnv.
  'claude.setting_sources': 'project',
  // Global defaults for Codex model / effort (multi-agent support). Empty
  // string = not set → the agent passes nothing → Codex default applies. New
  // Codex-kind sessions inherit these unless overridden at create time. Codex
  // has NO fallback-model concept (parallel to claude.default_fallback_model
  // being unused for Codex). Valid effort values: 'none' | 'minimal' | 'low' |
  // 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'. cf. CLAUDE.md §14.59.
  'codex.default_model': '',
  'codex.default_effort': '',
  // New Codex sessions' speed tier (§14.59): '' = the model's default, else a
  // tier id (`default` = standard, `priority` = Fast, `ultrafast`).
  'codex.default_service_tier': '',
  // Safe source default (the CLI's "Default" preset). `accept-all` (the CLI's
  // "Full Access") remains an explicit installation choice.
  'codex.default_permission_mode': 'workspace-write',
  // Auto-review is the normal Codex behavior. It is configured globally here,
  // not beside every composer, and copied into each new session row.
  'codex.default_approvals_reviewer': 'auto_review',
  // ── Cursor (third backend, §14.103) ───────────────────────────────────────
  // Model ids come from the account catalog, e.g. 'composer-2.5' or the
  // account's own `default` router. Empty = not set → `CursorSession` falls
  // back to `default`. (The docs' plausible-looking `auto-smart` is REJECTED
  // by the backend with `invalid_argument` — a guessed id is never good enough
  // here, which is why the fallback was verified against a live catalog.)
  //
  // ⚠ The effort key is REAL and is read, by `_resolveSessionConfig` like every
  // other default. Cursor's reasoning axis is PER MODEL (`effortAxis:'model'`),
  // so the value is a parameter SET (`effort=high&thinking=true`) rather than a
  // level from a fixed vocabulary — which is why `efforts` is empty in the
  // registry and why `hasEffortAxis`, not `efforts.length`, is what gates the
  // control.
  'cursor.default_model': '',
  'cursor.default_effort': '',
  // Freedom ladder: plan (read-only) | sandbox | agent (auto-review on) |
  // force (no gate). `agent` is the safe source default.
  'cursor.default_permission_mode': 'agent',
  // Fleet-wide cursor-sdk auto-update toggle (parallel to sdk/codex).
  'cursor.auto_update': 'true',
  // Internal, written by the cursor freshness sync only (not in the settings
  // POST allowlist): latest cursor-sdk version on PyPI, its check timestamp,
  // and the last version announced (dedup across ticks/restarts).
  'cursor.latest_version': '',
  'cursor.latest_version_at': '',
  'cursor.last_notified_version': '',
  // ── Antigravity (Google's `agy`) ──────────────────────────────────────────
  // Model ids are agy's model FAMILIES ('gemini-4-neon', 'claude-opus-5-5');
  // empty = the account's own default. Effort = agy's `thought_level`
  // ('low' | 'medium' | 'high' | 'xhigh'), offered per model.
  'antigravity.default_model': '',
  'antigravity.default_effort': '',
  // agy's own `default` mode: it asks before edits and commands.
  'antigravity.default_permission_mode': 'default',
  // Fleet-wide `agy` auto-update toggle (parallel to sdk/codex/cursor).
  'antigravity.auto_update': 'true',
  // Internal, written by the antigravity freshness sync only: latest `agy`
  // release from Google's manifest, its check timestamp, the last announced.
  'antigravity.latest_version': '',
  'antigravity.latest_version_at': '',
  'antigravity.last_notified_version': '',
  // Internal cache (not user-editable): the last good catalog, from the
  // `antigravity_list_models` RPC or a live session's `session_info`.
  'antigravity.models_cache': '',
  // Fleet-wide openai-codex auto-update toggle (parallel to sdk.auto_update).
  // ON by default. User-editable (SettingsModal). cf. codexWatch (future).
  'codex.auto_update': 'true',
  // Optional hub-side Anthropic API key (x-api-key). ONLY used to auto-sync
  // the model list from GET /v1/models — NOT for inference (sessions run via
  // the per-VPS Claude Code OAuth, untouched). Empty = no auto-sync; the
  // picker uses cached API models, short aliases and manual ids.
  // See lib/server/hub/modelSync.ts.
  'claude.api_key': '',
  // Internal cache written by modelSync (not user-editable via settings POST):
  // JSON array of the live model list, + the unix-ms timestamp of the last
  // successful sync (drives the 24h TTL).
  // Internal cache written by cursorPricing (not user-editable): the parsed
  // $/million-token table from Cursor's public pricing doc, + its unix-ms
  // timestamp (24h TTL). Fetched rather than checked in, so a price change
  // cannot keep rendering as a confident stale number.
  'cursor.pricing_cache': '',
  'cursor.pricing_cache_at': '',
  // Trusted OpenCode model metadata; not writable through the settings API.
  'opencode.model_metadata': '',
  'opencode.model_metadata_at': '',
  // Internal cache written by cursorModels (not user-editable): the last good
  // catalog per VPS, so a hub restart does not cost a bridge launch the next
  // time somebody opens the picker. Bounded — see MAX_STORED there.
  'cursor.models_cache': '',
  'claude.models_cache': '',
  // Globally acknowledged release notices.
  'models.notices': '',
  'claude.models_cache_at': '',
  // Auto-update the `claude-agent-sdk` python package on fleet VPSes when a
  // newer PyPI version is known AND the VPS is idle (no active session, no
  // pending interaction). ON by default — the SDK bundles the Claude Code CLI
  // that actually runs the sessions, and a stale one causes real bugs (model
  // attribution, missing features). User-editable (SettingsModal toggle).
  // cf. lib/server/hub/sdkWatch.ts / sdkSync.ts.
  'sdk.auto_update': 'true',
  // Internal, written by sdkSync only (not in the settings POST allowlist):
  // latest claude-agent-sdk version on PyPI + unix-ms of the last successful
  // check (12h TTL), + the last version we sent a "new SDK version" Telegram/
  // push notification for (dedup across ticks/restarts).
  'sdk.latest_version': '',
  'sdk.latest_version_at': '',
  'sdk.last_notified_version': '',
  // Internal, written by the codex freshness sync only (not in the settings
  // POST allowlist): latest openai-codex version on PyPI + unix-ms of the last
  // successful check. Parallel to sdk.latest_version(_at). cf. codexWatch.
  'codex.latest_version': '',
  'codex.latest_version_at': '',
  // Standalone @openai/codex CLI release line. It currently advances ahead
  // of the Python SDK, so freshness and notification dedup stay separate.
  'codex.cli_latest_version': '',
  'codex.cli_latest_version_at': '',
  // Last openai-codex version we sent a "new codex" notification for (dedup
  // across ticks/restarts), parallel to sdk.last_notified_version.
  'codex.last_notified_version': '',
  'codex.last_notified_cli_version': '',
  // Last charon-agent `__version__` we sent a "new agent" notification for —
  // dedup for the agent auto-update axis (sdkWatch.ts), parallel to
  // sdk.last_notified_version. Keyed on the VERSION, not the pyz sha, since
  // §14.6 made the version the only thing that triggers a deploy (a rebuild
  // with no bump must not re-notify about an update that won't happen).
  'agent.last_notified_agent_version': '',
  // Internal, written by usagePoll only (not in the settings POST allowlist,
  // stripped from the settings GET): JSON `{vpsOrg:{vpsId:orgId},
  // accounts:{orgId:AccountUsage}}` — the last GOOD account-usage snapshot per
  // Anthropic account, plus the learned VPS→account mapping. Persisted because
  // the endpoint is throttled hard (§14.72): an in-memory-only cache meant every
  // Charon restart began with nothing to show, so the first 429 of the
  // reconnect burst became the widget's state. Restored at boot, it degrades to
  // "these numbers are N minutes old" instead. Never authoritative — the next
  // successful poll overwrites it.
  'usage.snapshots': '',
  // The public price list behind the Usage view (usage/service.ts): last read, ms.
  'usage.prices_at': '',
  // When the Usage view was last opened (ms, to the day): its answer is kept ready.
  'usage.opened_at': '',
  'usage.hub_turns_done': '',
  // Account ids (comma-separated) that own the requests whose transcript names
  // no login; without one they show as "Other login".
  'usage.unnamed_login': '',
  // Internal, written by accountProfiles only (stripped from the settings
  // GET): JSON `{ "<vps>:<provider>:default": accountKey }` — the last probed
  // login identity of each VPS's DEFAULT profile (extra profiles keep theirs
  // in their row). A display hint while the VPS is unprobed (offline, cold
  // start), so one login stays one header button; the live probe wins.
  'accounts.default_keys': '',
  // Internal, written by accounts/resetNotices only (stripped from the
  // settings GET): JSON array of the calendar's acknowledged "a banked reset
  // ends within 48h" notices, `<expiresAt>|<accountId>|<grantId>` (§14.126).
  'accounts.reset_notices_seen': '',
} as const;
export type SettingKey = keyof typeof DEFAULTS | 'vapid.public' | 'vapid.private';

const g = globalThis as unknown as { _appSettingsCache?: Map<string, string> };
if (!g._appSettingsCache) g._appSettingsCache = new Map();
const cache: Map<string, string> = g._appSettingsCache;

export function getSetting(key: SettingKey): string | null {
  // Cache holds PLAINTEXT (memory only — the at-rest protection targets the
  // DB file and its backups, not this process's heap).
  if (cache.has(key)) return cache.get(key)!;
  const [row] = db.select().from(appSettings).where(eq(appSettings.key, key)).all();
  if (row) {
    const v = SECRET_SETTING_KEYS.has(key) ? decryptFromRest(row.value) : row.value;
    cache.set(key, v);
    return v;
  }
  const def = key === 'telegram.notify.shell_idle'
    ? getSetting('shell.notify_idle')
    : (DEFAULTS as any)[key] ?? null;
  if (def != null) cache.set(key, def);
  return def;
}

export function setSetting(key: SettingKey, value: string): void {
  const stored = SECRET_SETTING_KEYS.has(key) ? encryptForRest(value) : value;
  const existing = db.select().from(appSettings).where(eq(appSettings.key, key)).all();
  if (existing.length > 0) {
    db.update(appSettings)
      .set({ value: stored, updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(appSettings.key, key)).run();
  } else {
    db.insert(appSettings).values({ key, value: stored }).run();
  }
  cache.set(key, value);
}

export function getAllSettings(): Record<string, string> {
  const rows = db.select().from(appSettings).all();
  const out: Record<string, string> = { ...DEFAULTS };
  for (const r of rows) {
    out[r.key] = SECRET_SETTING_KEYS.has(r.key) ? decryptFromRest(r.value) : r.value;
  }
  out['telegram.notify.shell_idle'] = getSetting('telegram.notify.shell_idle') ?? 'true';
  return out;
}

/** One-shot boot migration (idempotent by prefix): re-write any secret
 *  setting still stored in plaintext as `enc:v1:...`. Seed-armed. */
export function encryptSecretsAtRest(): void {
  const key = getEnvAesKey();
  if (!key) return; // degraded env — nothing we can do, warning printed on write
  for (const k of SECRET_SETTING_KEYS) {
    const [row] = db.select().from(appSettings).where(eq(appSettings.key, k)).all();
    if (!row || !row.value || row.value.startsWith(ENC_PREFIX)) continue;
    db.update(appSettings)
      .set({ value: ENC_PREFIX + encrypt(row.value, key), updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(appSettings.key, k)).run();
    cache.set(k, row.value);
    console.log(`[settings] encrypted ${k} at rest`);
  }
}

// ── .env → DB, ONCE (§14.100) ───────────────────────────────────────────────
// Settings live in SQLite because the UI writes them; a few of them are also
// worth pinning from `.env` so a SCRIPTED install lands on the right value
// without anyone opening Settings. The two must not fight, and the rule that
// keeps them from fighting is: **the env var AMORCES, it never commands.** It
// is applied only when the key has NO row at all (fresh DB / first boot after
// the feature ships); the moment a human saves the setting, the row exists and
// every later boot ignores the env var. Overwriting on each boot would silently
// revert the operator's click and make the UI look broken.
const ENV_SEEDED_SETTINGS: ReadonlyArray<{
  key: SettingKey; env: string; validate?: (v: string) => boolean;
}> = [
  {
    key: 'claude.setting_sources',
    env: 'CHARON_CLAUDE_SETTING_SOURCES',
    validate: (v) => {
      try { parseSettingSources(v); return true; } catch { return false; }
    },
  },
];

export function seedSettingsFromEnv(): void {
  for (const { key, env, validate } of ENV_SEEDED_SETTINGS) {
    const raw = process.env[env];
    if (raw == null || !raw.trim()) continue;
    const value = raw.trim();
    if (validate && !validate(value)) {
      console.error(`[settings] ignoring ${env}: '${value.slice(0, 64)}' is not a valid value`);
      continue;
    }
    // Presence of the ROW is the "already decided" marker — not getSetting(),
    // which happily returns the built-in default and would make this fire
    // forever.
    const [row] = db.select().from(appSettings).where(eq(appSettings.key, key)).all();
    if (row) continue;
    setSetting(key, value);
    console.log(`[settings] seeded ${key}='${value}' from ${env} (first boot only)`);
  }
}

export function getSettingNumber(key: SettingKey, fallback = 0): number {
  const v = getSetting(key);
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function getSettingBool(key: SettingKey): boolean {
  return getSetting(key) === 'true';
}

/**
 * Is this backend offered on this hub? The SERVER half of
 * `app/enabledBackends.ts`, with the same reading rule: anything but the
 * literal 'false' is ON, and a key with no row falls back to the provider's
 * DECLARED `defaultEnabled` — so a fetch/seed gap can neither subtract a
 * configured backend nor advertise an opt-in one.
 *
 * Server-side it gates real work rather than furniture: the bootstrap only
 * installs a runtime for a backend someone actually turned on (§14.103).
 */
export function isBackendEnabled(p: SessionProvider): boolean {
  const stored = getSetting(PROVIDERS[p].settings.enabledKey as SettingKey);
  if (stored === '' || stored == null) return PROVIDERS[p].settings.defaultEnabled;
  return stored !== 'false';
}
