import { NOTIFICATION_EVENTS } from '@/lib/notificationPreferences';
import { NOTIFICATION_SOUND_KEYS } from '@/lib/notificationSounds';
import {
  PROVIDERS, SESSION_PROVIDERS, providerSettingKey,
} from '@/lib/sessionCapabilities';

// Which settings keys a POST may write.
//
// Extracted from the route so it can be TESTED: a key missing here is dropped
// silently by the write loop, so the toggle flips, saves "successfully" and
// comes back on at the next GET. That is exactly how the Cursor switch shipped
// doing nothing — the guard test existed but only knew the two hard-coded
// keys it was written with.
//
// Per-provider keys are DERIVED (§14.102), so provider #4 cannot repeat it.
export const SETTINGS_WRITE_ALLOWLIST = [
  'ssh.private_key_path',
  ...NOTIFICATION_EVENTS.map(({ id }) => `telegram.notify.${id}`),
  'telegram.enabled',
  'telegram.bot_token',
  'telegram.chat_id',
  'app.public_url',
  // Hub-wide look — an id from app/themes.ts, validated below (§11).
  'app.theme',
  'app.density',
  // Hub-wide file icon style (app/fileIconStyle.ts), validated below.
  'app.file_icons',
  // What the composer's microphone listens in (app/dictation.ts), validated below.
  'app.dictation_lang',
  // Auto-sleep after N hours idle (lib/autoSleep.ts), validated below.
  'sessions.auto_sleep_hours',
  'sessions.sub_sleep_hours',
  'sessions.sub_delete_hours',
  'storage.trim_tool_outputs',
  // In-app notification sounds (lib/notificationSounds.ts), validated below.
  ...Object.values(NOTIFICATION_SOUND_KEYS),
  // Hub-wide backend switches + per-provider defaults, DERIVED from the
  // registry (§14.102). A key missing here is dropped SILENTLY by the loop
  // below — which is exactly how the Cursor toggle shipped doing nothing and
  // re-enabling itself on reopen. Deriving them means provider #4 cannot
  // repeat it.
  ...SESSION_PROVIDERS.flatMap((p) => [
    PROVIDERS[p].settings.enabledKey,
    // The fleet auto-update gate. DERIVED because it is not derivable from the
    // id: Claude's is the historical `sdk.auto_update`. Listed by hand, the
    // third backend's gate was dropped SILENTLY by the write loop, so its
    // toggle could never be turned off — and it defaults ON, which meant every
    // release of an OPT-IN backend's package sleeping and resuming every
    // session on every quiet VPS in the fleet.
    PROVIDERS[p].settings.autoUpdateKey,
    providerSettingKey(p, 'default_model'),
    providerSettingKey(p, 'default_effort'),
    providerSettingKey(p, 'default_permission_mode'),
  ]),
  'claude.default_fallback_model',
  'claude.default_ultracode',
  'claude.default_fast_mode',
  'codex.default_service_tier',
  // 'false' = no recap under each finished turn (§14.122); default on.
  'claude.auto_recap',
  // 'false' = Claude's answer is not previewed as it is written (the hub
  // drops `assistant_preview`); each block appears once complete. Default on.
  'claude.live_text',
  // 'false' = no grey next-prompt suggestion in the composer (§14.138).
  'claude.prompt_suggestions',
  'codex.prompt_suggestions',
  // Auto-compact window in tokens, fleet-wide, read at every start: '400000'
  // or '' (= 1M, the default). The CLI caps it at the model's own window.
  'claude.auto_compact_window',
  // 'false' = stop instead of switching models on a safeguards refusal (§14.143).
  'claude.switch_on_flag',
  // Fleet default for the Claude settings scope (§14.100). A VPS and a session
  // may each override it; validated below through the shared parser so 'none'
  // and an unknown token can't be confused.
  'claude.setting_sources',
  'codex.default_approvals_reviewer',
  // Optional hub-side Anthropic API key, used only to auto-sync the model
  // list from GET /v1/models (see modelSync.ts). models_cache/_at are written
  // by the sync, never accepted from a settings POST.
  'claude.api_key',
];
