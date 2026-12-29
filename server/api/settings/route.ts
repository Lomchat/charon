import { NOTIFICATION_EVENTS } from '@/lib/notificationPreferences';
import { SWITCH_ON_FLAG_SETTING, pushSwitchOnFlag, switchesOnFlag } from '@/lib/server/hub/switchOnFlag';
import { emitGlobalSettingsChanged } from '@/lib/server/agent/sessionOps';
import { requireApiSession } from '@/lib/server/session';
import { currentRev } from '@/lib/server/sync/syncBus';
import { getAllSettings, getSetting, setSetting } from '@/lib/server/hub/settings';
import { armToolOutputTrim, TRIM_TOOL_OUTPUTS_SETTING } from '@/lib/server/hub/toolOutputTrim';
import {
  PROVIDERS, SESSION_PROVIDERS, isSessionMode, providerSettingKey,
} from '@/lib/sessionCapabilities';
import { formatSettingSources, parseSettingSources } from '@/lib/settingSources';
import { isThemeId } from '@/app/themes';
import { isDensity } from '@/app/density';
import { isFileIconStyle } from '@/app/fileIconStyle';
import { isDictationLang } from '@/app/dictation';
import { NOTIFICATION_SOUND_KEYS, isNotificationSoundId } from '@/lib/notificationSounds';
import { SETTINGS_WRITE_ALLOWLIST } from '@/lib/server/hub/settingsKeys';
import { isServiceTierId } from '@/lib/providerConfigFlags';
import { AUTO_SLEEP_SETTING, SUB_DELETE_SETTING, SUB_SLEEP_SETTING, isAutoSleepHours, isSubDeleteHours, isSubSleepHours } from '@/lib/autoSleep';


// Secrets are never returned in full to the browser. Two display shapes:
//  - telegram.bot_token → `••••<last4>` (bullet mask).
//  - claude.api_key     → `sk-ant-api…<last4>` (start+end preview). It is NOT a
//    `••••` mask and its field is NOT `type=password` on purpose: Chrome's
//    password manager autofills the hub LOGIN password into password fields
//    (ignoring autocomplete=off), which silently overwrote the real key → every
//    catalog sync 401'd (real incident). A plain-text field that shows only
//    start+end dodges autofill AND never reveals the secret middle.
// POST treats a round-tripped mask/preview as "unchanged — keep the stored one"
// (telegram via the `••••` prefix; api_key via the `…` a real key never holds);
// an empty string still clears the secret. Both stay ENCRYPTED AT REST
// (settings.ts § SECRET_SETTING_KEYS).
const SECRET_KEYS = ['telegram.bot_token'] as const;
const MASK_PREFIX = '••••'; // ••••
const KEY_PREVIEW_ELLIPSIS = '…'; // U+2026 — never appears in a real api key

function maskSecrets(all: Record<string, string>): Record<string, string> {
  for (const k of SECRET_KEYS) {
    const v = all[k];
    if (v) all[k] = `${MASK_PREFIX}${v.length > 4 ? v.slice(-4) : ''}`;
  }
  // claude.api_key: reveal only start + end (`sk-ant-api…wXYZ`) so the user can
  // recognise/verify which key is set without exposing the secret middle.
  const key = all['claude.api_key'];
  if (key) {
    all['claude.api_key'] = key.length > 14
      ? `${key.slice(0, 10)}${KEY_PREVIEW_ELLIPSIS}${key.slice(-4)}`
      : `${KEY_PREVIEW_ELLIPSIS}${key.slice(-4)}`;
  }
  return all;
}

function sanitizeForResponse(all: Record<string, string>): Record<string, string> {
  // Push authentication is internal; the public key has its own subscribe endpoint.
  for (const key of Object.keys(all)) if (key.startsWith('vapid.')) delete all[key];
  delete all['notif.global_enabled'];
  delete all['shell.notify_idle'];
  // The cached model catalog can be several KB of JSON — not needed by the UI
  // (the picker fetches the merged list from /api/claude/models). Keep the
  // lightweight `claude.models_cache_at` timestamp for the "last sync" label.
  delete all['claude.models_cache'];
  delete all['claude.cli_models_cache'];
  delete all['models.notices'];
  // Same: the parsed price table and the stored catalogs ride on the model
  // routes, not on settings.
  delete all['cursor.pricing_cache'];
  delete all['cursor.models_cache'];
  delete all['antigravity.models_cache'];
  delete all['opencode.model_metadata'];
  delete all['opencode.model_metadata_at'];
  // Same deal for the persisted account-usage snapshots (§14.72): several KB of
  // JSON the UI gets live over SSE / GET /api/vps/[id]/usage instead.
  delete all['usage.snapshots'];
  delete all['accounts.default_keys'];
  delete all['accounts.reset_notices_seen'];
  return maskSecrets(all);
}

export async function GET() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  // `sync`: the bus revision these values reflect. Not a setting key: the
  // modal only POSTs the keys it edited, and the allow-list drops the rest.
  return Response.json({ ...sanitizeForResponse(getAllSettings()), sync: currentRev() });
}

export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const body = await req.json();
  if (!body || typeof body !== 'object') return Response.json({ error: 'object required' }, { status: 400 });
  const rejected: string[] = [];
  const switched = switchesOnFlag();
  const trimmed = getSetting(TRIM_TOOL_OUTPUTS_SETTING);
  for (const [k, v] of Object.entries(body)) {
    if (!SETTINGS_WRITE_ALLOWLIST.includes(k)) continue;
    const val = String(v);
    const enabledKeys = SESSION_PROVIDERS.map((p) => PROVIDERS[p].settings.enabledKey);
    if ((k.startsWith('telegram.notify.') || k === 'telegram.enabled' || k === TRIM_TOOL_OUTPUTS_SETTING
         || enabledKeys.includes(k))
        && val !== 'true' && val !== 'false') {
      rejected.push(k);
      continue;
    }
    // A default mode must be one THAT provider accepts, whichever it is.
    const modeOwner = SESSION_PROVIDERS
      .find((p) => k === providerSettingKey(p, 'default_permission_mode'));
    if (modeOwner && !isSessionMode(modeOwner, val)) {
      rejected.push(k);
      continue;
    }
    if (k === 'codex.default_approvals_reviewer'
        && val !== 'user' && val !== 'auto_review') {
      rejected.push(k);
      continue;
    }
    if ((k === 'claude.default_fast_mode' && val !== 'true' && val !== '')
        || (k === 'claude.auto_compact_window' && val !== '' && val !== '400000')
        || (k === SWITCH_ON_FLAG_SETTING && val !== '' && val !== 'false')
        || (k === 'codex.default_service_tier' && val !== '' && !isServiceTierId(val))) {
      rejected.push(k);
      continue;
    }
    // The fleet default must always name a scope: '' here would mean "inherit"
    // with nothing left to inherit from. Refuse it rather than resolve to a
    // value the operator did not pick.
    if (k === 'claude.setting_sources') {
      let parsed: ReturnType<typeof parseSettingSources> | undefined;
      try { parsed = parseSettingSources(val); } catch { parsed = undefined; }
      if (parsed === undefined || parsed === null) {
        rejected.push(k);
        continue;
      }
      setSetting(k as any, formatSettingSources(parsed));
      continue;
    }
    // An unknown theme id would render every page against tokens nothing
    // defines — refuse it here rather than degrade at paint time.
    if (k === 'app.theme' && !isThemeId(val)) {
      rejected.push(k);
      continue;
    }
    if (k === AUTO_SLEEP_SETTING && !isAutoSleepHours(val)) {
      rejected.push(k);
      continue;
    }
    if ((k === SUB_SLEEP_SETTING && !isSubSleepHours(val)) || (k === SUB_DELETE_SETTING && !isSubDeleteHours(val))) {
      rejected.push(k);
      continue;
    }
    if (k === 'app.density' && !isDensity(val)) {
      rejected.push(k);
      continue;
    }
    if (k === 'app.file_icons' && !isFileIconStyle(val)) {
      rejected.push(k);
      continue;
    }
    if (k === 'app.dictation_lang' && !isDictationLang(val)) {
      rejected.push(k);
      continue;
    }
    if ((Object.values(NOTIFICATION_SOUND_KEYS) as string[]).includes(k) && !isNotificationSoundId(val)) {
      rejected.push(k);
      continue;
    }
    // A masked secret round-tripping from the settings form means "unchanged".
    if ((SECRET_KEYS as readonly string[]).includes(k) && val.startsWith(MASK_PREFIX)) continue;
    // The claude.api_key start+end preview round-trips as "unchanged" — a real
    // key never contains the ellipsis, so keep the stored key untouched. (Empty
    // still falls through below to clear it.)
    if (k === 'claude.api_key' && val.includes(KEY_PREVIEW_ELLIPSIS)) continue;
    // Guard: an Anthropic API key MUST look like one (`sk-ant-…`). Browsers /
    // password managers can autofill the site LOGIN password into this field;
    // storing it overwrote the real key → every catalog sync 401'd. Refuse any
    // non-empty value that isn't a plausible key (empty is still allowed =
    // "clear the key"). Skip storing it and report it back.
    if (k === 'claude.api_key' && val !== '' && !val.startsWith('sk-ant-')) {
      rejected.push(k);
      console.warn('[settings] rejected a claude.api_key that is not sk-ant-… (browser autofill?) — not storing');
      continue;
    }
    setSetting(k as any, val);
  }
  emitGlobalSettingsChanged();
  // Running sessions follow at once, not at their next start.
  if (switchesOnFlag() !== switched) void pushSwitchOnFlag().catch(() => {});
  if (trimmed !== 'true' && getSetting(TRIM_TOOL_OUTPUTS_SETTING) === 'true') armToolOutputTrim(true);
  return Response.json({ ...sanitizeForResponse(getAllSettings()), ...(rejected.length ? { rejected } : {}) });
}
