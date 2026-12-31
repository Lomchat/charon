import { sqliteTable, integer, primaryKey, real, text, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const accountProfiles = sqliteTable('account_profiles', {
  id: text('id').primaryKey(),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  number: integer('number').notNull(),
  name: text('name').notNull().default(''),
  removed: integer('removed').notNull().default(0),
  loggedIn: integer('logged_in'),
  accountKey: text('account_key'),
}, (t) => [uniqueIndex('account_profiles_vps_provider_number').on(t.vpsId, t.provider, t.number)]);

// Hub-owned provider accounts (CLAUDE.md §14.115): signed in ONCE, refreshed
// by the hub only, pushed to every agent as short-lived credentials. `id` is a
// 16-hex account-profile id, so sessions reference one through the existing
// `providerConfig.accountProfile` slot. `credentials` = AES-GCM JSON (master
// key): the refresh token (Claude/Codex) or API key (Grok) never leaves the
// hub except as the short-lived part pushed to agents.
export const providerAccounts = sqliteTable('provider_accounts', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  name: text('name').notNull().default(''),
  position: integer('position').notNull().default(0),
  email: text('email'),
  displayName: text('display_name'),
  organization: text('organization'),
  plan: text('plan'),
  // Same identity hash the agent computes for a login (account_profiles.py
  // `_identity`): what maps legacy per-VPS sessions to their account.
  accountKey: text('account_key'),
  credentials: text('credentials').notNull(),
  // Epoch ms. access = the short-lived token agents hold; login = when the
  // sign-in itself dies (Claude refresh-token family, Grok key) — NULL = no
  // known end. earliestRefresh = the provider's own floor (Codex).
  accessExpiresAt: integer('access_expires_at'),
  loginExpiresAt: integer('login_expires_at'),
  earliestRefreshAt: integer('earliest_refresh_at'),
  lastRefreshAt: integer('last_refresh_at'),
  // 'ok' | 'expired' (sign in again) | 'error' (transient refresh failure).
  status: text('status').notNull().default('ok'),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  // 1 = its header button shows even with no live session (lib/accountGroups.ts).
  alwaysShow: integer('always_show').notNull().default(0),
  // 1 = named EMPTY by the user: its header button is the logo and the gauges.
  hideName: integer('hide_name').notNull().default(0),
}, (t) => [uniqueIndex('uq_provider_accounts_provider_key').on(t.provider, t.accountKey)]);

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  passwordHash: text('password_hash').notNull(),
  passwordSalt: text('password_salt').notNull(),
  keyCheck: text('key_check').notNull(),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull()
});

// Folders for organizing VPSes in the sidebar/UI.
// Every VPS necessarily belongs to a folder (cf. `vps.folderId`).
// A default folder (id='default') is created by migration 0006; it is
// protected from deletion (cf. /api/vps-folders/[id] DELETE).
// `position` orders the folders among themselves (drag-and-drop in DataModal).
// `collapsed` is the collapsed/expanded state in the sidebar (persisted in DB
// to be synced cross-device, unlike the per-VPS flag that lives in
// localStorage with the key `hub.claude.collapsedVps.v2`).
export const vpsFolders = sqliteTable('vps_folders', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  collapsed: integer('collapsed').notNull().default(0),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
});

export const vps = sqliteTable('vps', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // 'ssh' (default), or 'local': the computer the hub itself runs on, driven
  // without SSH (lib/server/agent/machineTransport.js). At most one is local.
  // ip/ssh_user/ssh_port are then display only, kept so the row can go back.
  transport: text('transport').notNull().default('ssh'),
  ip: text('ip').notNull(),
  sshUser: text('ssh_user').notNull(),
  sshPort: integer('ssh_port').notNull().default(22),
  defaultPath: text('default_path'),
  // Parent folder (cf. `vps_folders`). Always non-null; VPSes
  // created without an explicit folderId fall into the 'default' folder via
  // DEFAULT SQL. The FK is not enforced on the SQLite side (ALTER ADD COLUMN
  // limitation), only validated on the application side.
  folderId: text('folder_id').notNull().default('default').references(() => vpsFolders.id),
  // Order within the folder (monotone integer, managed via batch reorder).
  position: integer('position').notNull().default(0),
  // Status of the agent installed on this VPS.
  //   'unknown'  : never tested (default)
  //   'ok'       : recent ping succeeded
  //   'missing'  : no agent (to install)
  //   'error'    : agent installed but unresponsive
  agentStatus: text('agent_status').notNull().default('unknown'),
  // Classified reason for the LAST agentStatus='error' persist, so the UI can
  // tell "the VPS itself is unreachable" apart from "SSH is fine but the agent
  // daemon is down". Format: '<code>: <first stderr line>' where code ∈
  //   'ssh-auth'        — SSH reached the host but auth failed (key refused)
  //   'ssh-hostkey'     — the host presents a DIFFERENT key than the trusted
  //                       one (reinstalled or intercepted; never auto-accepted)
  //   'ssh-unreachable' — SSH could not reach the host (down/network/firewall)
  //   'daemon-down'     — SSH ok, pyz present, but the daemon isn't running
  //                       (--connect exit 2/3: socket absent / connect failed)
  //   'error'           — anything else (generic drop)
  // NULL when agentStatus is 'ok' (cleared on every hello) or 'missing' (SSH
  // provably worked — the remote command ran and said "no pyz"). Written by
  // AgentClient._handleExit + the agent/refresh route; consumed by
  // app/vpsHealth.tsx (parseAgentLastError) for the health chips.
  agentLastError: text('agent_last_error'),
  agentVersion: text('agent_version'),
  // Hash of the .pyz running on the VPS (first 12 chars of the sha256). Used
  // by the dashboard to detect "agent out of date" without depending on the
  // manual bump of __version__. Compared to the sha of the .pyz embedded in
  // the dashboard.
  agentPyzSha: text('agent_pyz_sha'),
  // Version of the `claude-agent-sdk` python package installed in the VPS's
  // venv, as reported by the agent's `hello` (>= 0.12.0). Compared to the
  // PyPI latest (settings `sdk.latest_version`, cf. sdkSync.ts) to flag
  // outdated fleets. NULL = unknown (old agent / never connected). Old
  // agents' hellos must NOT null-clobber this (cf. AgentClient.ts).
  sdkVersion: text('sdk_version'),
  agentLastSeenAt: integer('agent_last_seen_at'),
  // State of `claude login` on this VPS. 1 = logged in (oauth.refresh_token
  // present), 0 = not logged in, NULL = never checked. Used to hide the
  // "claude login" button in the sidebar when not needed. Updated by:
  // - `check_login` phase of the bootstrap (cf. bootstrap.ts)
  // - POST /api/vps/[id]/claude/check-login (triggered when the
  //   the login modal closes, or on demand)
  claudeLoggedIn: integer('claude_logged_in'),
  claudeLoggedInCheckedAt: integer('claude_logged_in_checked_at'),
  // ── Codex (OpenAI) availability on this VPS (multi-agent support). ──
  // codexAvailable: 1/0/NULL — whether the `openai-codex` Python SDK is
  // importable in the VPS venv, as reported by the agent's `hello`
  // (codex_available, agent >= 0.15.0). NULL = unknown / old agent.
  // Old-agent hellos (no codex_* fields) must NOT null-clobber these
  // (cf. AgentClient.ts, §14.53 no-null-clobber rule).
  codexAvailable: integer('codex_available'),
  // Version of `openai-codex` in the venv (hello.codex_sdk_version). Compared
  // to the PyPI latest (settings `codex.latest_version`) to flag outdated
  // fleets, mirroring sdkVersion for Claude.
  codexSdkVersion: text('codex_sdk_version'),
  // Version of the standalone @openai/codex app-server selected by the
  // Python SDK via CodexConfig.codex_bin. The Python wrapper can lag the CLI,
  // so this is a separate freshness axis (hello.codex_cli_version).
  codexCliVersion: text('codex_cli_version'),
  // State of `codex login` on this VPS. 1 = logged in (~/.codex/auth.json has
  // tokens), 0 = not, NULL = never checked. Mirrors claudeLoggedIn.
  codexLoggedIn: integer('codex_logged_in'),
  codexLoggedInCheckedAt: integer('codex_logged_in_checked_at'),
  // ── Grok Build on this VPS (xAI's `grok`, driven over ACP). ──
  // 1/0/NULL: whether the managed `grok` binary is installed below the venv
  // (hello.grok_available); same no-null-clobber rule as codex (§14.53).
  grokAvailable: integer('grok_available'),
  grokVersion: text('grok_version'),
  // Mirror of the hub's accounts (syncVpsLoginColumns): 1 = one is signed in.
  grokLoggedIn: integer('grok_logged_in'),
  grokLoggedInCheckedAt: integer('grok_logged_in_checked_at'),
  // ── Antigravity on this VPS (Google's `agy`, driven over ACP). ──
  // 1/0/NULL: whether the managed `agy` binary is installed below the venv
  // (hello.antigravity_available); NULL = an agent predating the probe.
  antigravityAvailable: integer('antigravity_available'),
  // The installed `agy` release (hello.antigravity_version), its own release
  // line fetched from Google's manifest, independent of the pyz.
  antigravityVersion: text('antigravity_version'),
  // Mirror of the hub account pushed here (syncVpsLoginColumns, §14.115).
  antigravityLoggedIn: integer('antigravity_logged_in'),
  antigravityLoggedInCheckedAt: integer('antigravity_logged_in_checked_at'),
  // Which Claude settings files sessions on THIS VPS load (§14.100), as the
  // canonical comma list ('user,project') or 'none' for isolation mode.
  // NULL = inherit the hub default (`claude.setting_sources`) — and NULL is
  // what every pre-existing VPS carries, so the historical ['project'] keeps
  // applying until someone chooses otherwise. This is the per-BOX layer the
  // feature exists for: "prod and dev machines behave differently" is a
  // property of the machine, not of the repo. Chosen when the agent is
  // installed (InstallScopeModal), editable afterwards from DataModal.
  claudeSettingSources: text('claude_setting_sources'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
});

// Known paths on each VPS — used to group sessions in the sidebar.
// The `label` is optional (auto-derived from the path's basename if absent).
// One row per (vps_id, path) pair — no UNIQUE SQL constraint to stay
// flexible on the sync side; dedup is done at insert (sync) / UI time.
export const vpsPaths = sqliteTable('vps_paths', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  label: text('label'),
  // Order inside a VPS (drag-and-drop in DataModal), then label. 0 for every
  // pre-existing row: they keep their alphabetical order until one is dragged.
  position: integer('position').notNull().default(0),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
}, (t) => [
  // Sidebar groupings: GET /api/vps-paths filtered by vpsId.
  index('idx_vps_paths_vps_id').on(t.vpsId),
  // Natural key (P2.4): one row per (vps, path). The application paths
  // (/api/sync, POST /api/vps-paths) deduped applicatively before — the
  // constraint makes races impossible. Migration 0024 deduped existing
  // rows (keep MIN(id)) before creating the index.
  uniqueIndex('uq_vps_paths_vps_id_path').on(t.vpsId, t.path),
]);

export const agentSessions = sqliteTable('agent_sessions', {
  id: text('id').primaryKey(),
  nativeSessionId: text('native_session_id'),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  // Sidebar order INSIDE a VPS. 0 for every pre-existing row, which sorts
  // them by createdAt exactly as before — the list only changes once
  // something is actually dragged.
  position: integer('position').notNull().default(0),
  cwd: text('cwd').notNull(),
  name: text('name'),
  // Stable, provider-neutral address used by Charon's peer bus. Unlike the
  // display name it does not change on rename; unlike Claude's native peer
  // name it works for both providers. Unique only inside a VPS.
  handle: text('handle'),
  // Visual marker: color (hex or name) applied to the left border of
  // the row in the sidebar. NULL = no marker.
  color: text('color'),
  status: text('status').notNull(),
  // Agent-type discriminator: 'claude' (default) | 'codex'. Determines which
  // backend drives the session (ClaudeSDKClient vs the Codex app-server via
  // openai-codex) and how the hub resolves config/model/effort/mode + which
  // logo the sidebar paints. For a Codex session, nativeSessionId holds the
  // Codex THREAD id (the resume handle), permissionMode holds a Codex sandbox
  // mode ('read-only' | 'workspace-write' | 'accept-all'), effort is a Codex
  // reasoning-effort, model is a Codex model id, and fallbackModel is unused
  // (Codex has no fallback-model concept). cf. CLAUDE.md §14.59.
  kind: text('kind').notNull().default('claude'),
  permissionMode: text('permission_mode').notNull().default('normal'),
  // Last `seq` from the agent's durable event log that Charon has
  // successfully persisted. Used on reconnect to call
  // subscribe({after_seq: lastSeenSeq}) — the agent then replays
  // exactly the missed events instead of being bound by the
  // in-memory ring (cf. agent/charon_agent/event_log.py).
  // Null until the first event from an agent >= 0.4.0 lands.
  lastSeenSeq: integer('last_seen_seq'),
  // Highest `seq` of a `stop` event for which we've already emitted a
  // "Claude finished" push notification. Prevents re-notifying the same
  // finish when the agent replays events on reconnect (Charon reboot, SSH
  // reconnect). A genuinely new finish has a higher seq → notifies once.
  // Null = never notified a finish yet.
  lastStopNotifiedSeq: integer('last_stop_notified_seq'),
  // Durable "finished but you haven't opened it yet" marker (0/1). Set to 1
  // when a turn ends (`stop`) and nobody is currently viewing the session, so
  // the sidebar can paint a green "finished — unread" glow that SURVIVES
  // reloads and is shared across devices (DB is the source of truth, not a
  // per-device localStorage flag). Cleared back to 0 when an attended view
  // LEAVES the session, the user acts on it in the open view (POST .../read)
  // or sends (markSessionRead), live across
  // tabs via the `session_unread` SSE event. Independent of
  // lastStopNotifiedSeq (which dedups PUSH notifications) — this one is a
  // passive in-app cue, only for Claude sessions. cf. CLAUDE.md §14.47.
  unreadStop: integer('unread_stop').notNull().default(0),
  // The newest assistant row in the current turn. A durable pointer lets a
  // replayed stop finalize the right row after a hub restart.
  pendingAssistantMessageId: integer('pending_assistant_message_id'),
  // Per-session Claude model / fallback / effort. All three NULL by default
  // → use the global default from app_settings; if the global default is
  // also NULL, the agent passes nothing to ClaudeAgentOptions and the SDK
  // applies its own default.
  // - model / fallback_model: free strings (model IDs like
  //   'claude-opus-4-7-...', 'claude-opus-4-8-...'). fallback_model is used
  //   by the SDK when the primary is rate-limited.
  // - effort: one of 'low' | 'medium' | 'high' | 'xhigh' | 'max' (mirrors
  //   claude_agent_sdk.EffortLevel). Invalid values are dropped agent-side.
  // Changes apply at the NEXT SDK start (sleep+resume) — the underlying
  // Claude SDK session is bound to a model at construction.
  model: text('model'),
  fallbackModel: text('fallback_model'),
  effort: text('effort'),
  // Provider construction config JSON. The SQL name is historical: Codex
  // shipped first, but since agent 0.66 the same column carries Claude's
  // appended instructions, structured-output schema, skill filter and env.
  // Never return it from public session APIs (env may contain secrets).
  providerConfig: text('provider_config'),
  // Common workspace archive. Rows keep their complete Charon transcript but
  // disappear from normal list/resume/reconcile paths; ResumeModal restores
  // either provider. Codex also mirrors this into its native SDK archive,
  // while Claude has no remote archive primitive.
  archived: integer('archived').notNull().default(0),
  // The model id Anthropic ACTUALLY used on the last assistant turn, captured
  // from the agent's `effective_model` event (AssistantMessage.model — API
  // truth, not the configured value above: aliases resolve, fallback_model can
  // kick in, the SDK may pick a default). Persisted so it survives Charon
  // restarts (the agent only re-emits on CHANGE) — hydrates
  // SessionStream.effectiveModel, which stamps each flushed assistant message
  // row (session_messages.model). NULL until the first turn on an
  // agent >= 0.6.0.
  effectiveModel: text('effective_model'),
  // Another model answers instead of the chosen one (lib/modelSubstitution.ts,
  // §14.143): JSON `ModelSubstitution`; NULL = the chosen one answers, or
  // nothing has answered since it was picked. Read as `modelSubstitution`.
  modelSubstitutionJson: text('model_substitution'),
  // Durable "the user asked this session to sleep" intent (0/1). Set by
  // sleepSession / forceStopSession; cleared when the agent confirms 'sleeping'
  // or on resume. Guards against reconcileVpsAgentState RESURRECTING a session
  // whose sleep RPC never reached the agent (agent was down at sleep time, then
  // restored the session as 'active' from state.json → reconcile would
  // otherwise flip the DB back to 'active'). cf. CLAUDE.md §14.46.
  sleepRequested: integer('sleep_requested').notNull().default(0),
  // Durable MIRROR of sleepRequested: "this session was put to sleep by an
  // AGENT UPDATE and must be brought back up" (0/1). Set by runAgentUpdateFlow
  // on its pre-update snapshot (BEFORE the SIGTERM), cleared when a resume
  // succeeds, when the agent reports the session running (reconcile), or when
  // the user explicitly sleeps it (their intent wins). Recovery sweeps
  // (autoConnect boot + reconcile-on-connect) resume any 'sleeping' session
  // carrying this flag — the old fire-and-forget resume promises died with a
  // hub restart mid-update and left sessions asleep forever (real incident:
  // WS_MASTER 2026-07-22). cf. CLAUDE.md §14.62.
  resumePending: integer('resume_pending').notNull().default(0),
  // Claude "don't ask again" rules this session accepted, as a JSON array of
  // CLI rule strings (`Bash(npm test:*)`; a bare tool name = the whole tool,
  // which is also what rows written before the CLI's own suggestions hold).
  //
  // The card hands the CLI's chosen suggestion back verbatim, so the CLI
  // applies it — and writes a `localSettings` one to the project's
  // `.claude/settings.local.json`, as it does in a terminal. But `session`
  // rules die with the CLI process, and Charon loads `local` settings only
  // when a session opts in (§14.100), so every start/resume also passes this
  // set as `allowedTools`: a resume never asks again. Claude only — Codex owns
  // exact session-scoped grants natively (§14.8/96).
  alwaysAllowTools: text('always_allow_tools'),
  // The CLI's session-scoped scheduled tasks (CronCreate / ScheduleWakeup /
  // /loop) as of its last turn end: JSON `ScheduledTasksState`
  // (lib/scheduledTasks.ts). NULL = never reported. Kept while the session
  // sleeps: the CLI restores them on resume. Read as `scheduledTasks`.
  scheduledTasksJson: text('scheduled_tasks'),
  // The prompt cache left by the last turn: JSON `PromptCacheState`
  // (lib/promptCache.ts) — last request time, expiry, prompt size. NULL =
  // never reported or a backend without one. Read as `promptCache`.
  promptCacheJson: text('prompt_cache'),
  // The session whose agent spawned this one (charon_peer `start_sub_session`).
  // NO foreign key (a self-FK rebuilds the table): deleteSession re-roots
  // the children in code.
  parentSessionId: text('parent_session_id'),
  // Its sub-sessions shown in the sidebar (0/1): folded by default, opened
  // by hand, shared by every tab (§14.93).
  subSessionsOpen: integer('sub_sessions_open').notNull().default(0),
  // Hidden session (0/1, §14.118): runs like any other, but only the
  // "hidden" view lists it, no Telegram, browser push only to devices
  // showing hidden ones, and other agents' `list_sessions` skips it.
  hidden: integer('hidden').notNull().default(0),
  // Strict model (0/1, API-only, §14.118): born without a fallback model, and a
  // turn answered by any other model is stopped and recorded as an error.
  strictModel: integer('strict_model').notNull().default(0),
  // Unattended (0/1): nobody answers this session's cards. The hub denies a
  // permission request and declines a blocking question the moment it
  // arrives, telling the model to carry on without (§14.119).
  unattended: integer('unattended').notNull().default(0),
  // The session's goal (Claude `/goal`, Codex `thread/goal/*`): JSON
  // `SessionGoal` (lib/sessionGoal.ts). NULL = none ever set. Read as `goal`.
  goalJson: text('goal'),
  // The recap after the last finished turn (lib/sessionRecap.ts, §14.122):
  // JSON `SessionRecap`. Read as `recap`.
  recapJson: text('recap'),
  // The user's likely next message after the last finished turn
  // (lib/promptSuggestion.ts, §14.138): JSON `PromptSuggestion`, shown in
  // grey in the empty composer. Read as `promptSuggestion`.
  promptSuggestionJson: text('prompt_suggestion'),
  // The last context-window reading (lib/contextReading.ts): JSON
  // `ContextReading`. What the header gauge shows before the live reading
  // answers, and while the session sleeps. Never sent as a column.
  contextReadingJson: text('context_reading'),
  // Inputs sent while the provider compacts (§14.125): JSON `HeldInput[]`,
  // persisted user rows the agent has not received yet, in send order.
  // NULL = none. Never sent as a column (the window GET's `heldInputs`).
  heldInputsJson: text('held_inputs'),
  // A fork still being made (lib/forkJob.ts, §14.94): the branch exists at once,
  // its native transcript and copied rows follow. NULL = an ordinary session.
  forkJobJson: text('fork_job'),
  // Inputs the provider has not read yet (lib/waitingInputs.ts): JSON
  // `WaitingEntry[]`, oldest first. NULL = none. The window GET's
  // `waitingInputs`.
  waitingInputsJson: text('waiting_inputs'),
  // The routine whose run created this session (§14.120); NULL = a human's.
  // No foreign key (it would rebuild this table): a deleted routine clears it.
  routineId: text('routine_id'),
  // Auto-sleep (§14.137): epoch ms the HUB put this idle session to sleep.
  // Set while `sleeping` ⇔ "dozing": it stays in the normal sidebar view (a
  // manual pause hides behind the moon). Cleared once it runs again
  // (active/thinking) or is paused by hand.
  autoSleptAt: integer('auto_slept_at'),
  // 0/1: never auto-slept (the card menu's "Never auto-sleep").
  autoSleepExempt: integer('auto_sleep_exempt').notNull().default(0),
  // Hub ms a visible screen last opened it or the user last woke it: with its
  // newest message, auto-sleep's idle clock. Volatile in the summary.
  lastViewedMs: integer('last_viewed_ms'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at')
}, (t) => [
  uniqueIndex('uq_agent_sessions_vps_id_handle').on(t.vpsId, t.handle),
  index('idx_agent_sessions_parent').on(t.parentSessionId),
]);

export const sessionMessages = sqliteTable('session_messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  content: text('content').notNull(),
  // Compact representation used by the looping chat API. `content` remains
  // the lossless source for export/replay and lazy detail endpoints, while
  // oversized tool results and edit snapshots can have a metadata/preview
  // form here. NULL means "the full content is already cheap".
  wireContent: text('wire_content'),
  // Normalized edit-snapshot metadata. Besides avoiding json_extract over
  // hundreds of MB in /edits, these columns let SQLite's index identify the
  // latest snapshot for each file/phase before reading any file body.
  snapshotFilePath: text('snapshot_file_path'),
  snapshotPhase: text('snapshot_phase'),
  snapshotToolUseId: text('snapshot_tool_use_id'),
  snapshotTruncated: integer('snapshot_truncated'),
  // For role='assistant' rows only: the model id Anthropic actually served
  // this message with (stamped at flush time from the stream's
  // effectiveModel — see sessionOps._flushAssistant). Lets the UI label every
  // assistant bubble with the true model ("who is speaking"), immune to the
  // model's own hallucinated self-identification. NULL on other roles, on
  // rows persisted before this column existed, and until the agent (>= 0.6.0)
  // has reported an effective model.
  model: text('model'),
  // Assistant rows answered by a stand-in (§14.143): the model that should
  // have answered. Stamped at flush, so a later pick never repaints history.
  substitutedFor: text('substituted_for'),
  // NULL = legacy/imported message (keep its historical appearance), 0 =
  // intermediate text, 1 = the assistant answer finalized by this turn's stop.
  assistantFinal: integer('assistant_final'),
  // Durable-log seq of the agent event that produced this row (the flush
  // trigger for accumulated assistant text). THE replay-idempotence anchor
  // (P0.2/P0.3): on replay_begin the stream loads MAX(seq) and skips any
  // replayed event with seq <= that — dedup by event IDENTITY, not by
  // content (two legitimate identical "Done." answers can never be
  // confused again). NULL on rows persisted before 2026-07-22, on user
  // rows (hub-originated, no agent event), and with pre-0.4.0 agents
  // (no seq → legacy content dedup applies).
  seq: integer('seq'),
  // WHEN this row's event actually happened, in unix MILLISECONDS — the
  // agent's `ts` (durable log, emitted next to `seq`) rounded to ms, and
  // `Date.now()` for hub-originated rows (user messages).
  //
  // THE chronological sort key (§14.71). It exists because `seq` cannot be
  // one: seq is per-session and RESTARTS AT 1 whenever the agent's event log
  // is recreated, which silently buried every reply of the new epoch in the
  // middle of the transcript (8 of 16 live sessions were in that state).
  // Wall-clock time has no epochs. It also orders a REPAIRED row correctly
  // for free — the row is inserted late but carries the ts of the moment it
  // belongs to — which is exactly what `seq` was being abused for.
  //
  // NOT `created_at`: that one is INSERT time at SECOND granularity (a
  // repaired row would sort at the end, and a whole turn shares one value).
  // Backfilled from `created_at * 1000` by migration 0026, so no row is NULL
  // in practice; the column stays nullable only so the backfill and any
  // pre-0026 writer degrade instead of failing.
  // The CLI transcript's own UUID for this message (assistant rows only).
  //
  // Forking branches at a transcript entry, and the SDK identifies that entry
  // by ITS uuid — not by anything Charon assigns. Without this column the only
  // possible fork is "the whole conversation"; with it, "fork from here" is a
  // per-message action. Null on user rows, side-channel rows, and everything
  // persisted before agent 0.39.0.
  cliUuid: text('cli_uuid'),
  // The turn's input ledger (JSON `TurnLedger`, lib/promptCache.ts) on its
  // FINAL assistant row, written at `stop`. Null elsewhere and on turns
  // before the feature.
  turnUsageJson: text('turn_usage'),
  // When the history editor last changed this row's text (unix ms, §14.133):
  // the bubble says "edited". Null = as the model wrote it.
  editedAt: integer('edited_at'),
  // Assistant rows only: the peer request this row was SENT to as its reply
  // (agent `peer_reply_sent`, §14.93) — the one `↑ reply to`. Null elsewhere.
  peerReplyTo: text('peer_reply_to'),
  tsMs: integer('ts_ms'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
}, (t) => [
  // Hot path: window query (session_id + id range), delta polling
  // (session_id + id > since), pagination (session_id + id < before).
  // The autoincrement PK already indexes `id` alone, but the FK on
  // session_id has no automatic index in SQLite. The compound
  // (session_id, id) is the right shape for every chat read query.
  index('idx_session_messages_session_id_id').on(t.sessionId, t.id),
  // Chronological page seek — replaces a full-session JS sort per GET.
  index('idx_session_messages_session_ts_id').on(t.sessionId, t.tsMs, t.id),
  // Durable replay checks select only identities for one session.
  index('idx_session_messages_session_seq').on(t.sessionId, t.seq),
  // Latest before/after snapshot per path without parsing every JSON body.
  index('idx_session_messages_snapshot_lookup')
    .on(t.sessionId, t.role, t.snapshotFilePath, t.snapshotPhase, t.id),
]);

// One durable, idempotent auto-resume job created from a rate-limit error.
// `runAt` is UTC epoch milliseconds (provider epochs are normalized once at
// ingress); `messageId` points at the status card visible in the transcript.
export const sessionScheduledResumes = sqliteTable('session_scheduled_resumes', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  sourceMessageId: integer('source_message_id').notNull().references(() => sessionMessages.id, { onDelete: 'cascade' }),
  messageId: integer('message_id').notNull().references(() => sessionMessages.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  runAt: integer('run_at').notNull(),
  status: text('status').notNull().default('scheduled'),
  attempts: integer('attempts').notNull().default(0),
  clientMessageId: text('client_message_id').notNull(),
  userMessageId: integer('user_message_id').references(() => sessionMessages.id, { onDelete: 'set null' }),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
  sentAt: integer('sent_at'),
}, (t) => [
  uniqueIndex('uq_session_scheduled_resumes_source').on(t.sourceMessageId),
  uniqueIndex('uq_session_scheduled_resumes_message').on(t.messageId),
  index('idx_session_scheduled_resumes_due').on(t.status, t.runAt),
  index('idx_session_scheduled_resumes_session').on(t.sessionId, t.status),
]);

// Reminders (CLAUDE.md §14.142): a prompt the HUB sends to this session at a
// date, once or on weekdays. One row per reminder; the occurrence being served
// lives on it (`dueAt` … `sentAt`). Times are epoch ms but `createdAt` /
// `updatedAt` (seconds). States and rules: lib/reminders.ts.
export const sessionReminders = sqliteTable('session_reminders', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  // Recurring: JSON weekdays (0 = Sunday) + 'HH:MM' in `timezone`; NULL = once.
  days: text('days'),
  time: text('time'),
  timezone: text('timezone').notNull(),
  nextRunAt: integer('next_run_at'),
  state: text('state').notNull().default('scheduled'),
  paused: integer('paused').notNull().default(0),
  // The occurrence being served: its slot, its idempotency key, its transcript
  // row, why it waits, its failed attempts and when the next one may go.
  dueAt: integer('due_at'),
  clientMessageId: text('client_message_id'),
  rowId: integer('row_id'),
  wait: text('wait'),
  attempts: integer('attempts').notNull().default(0),
  retryAt: integer('retry_at'),
  noticed: integer('noticed').notNull().default(0),
  sentAt: integer('sent_at'),
  // How the last occurrence ended: 'done' | 'failed' | 'missed'.
  lastResult: text('last_result'),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
}, (t) => [
  index('idx_session_reminders_session').on(t.sessionId),
  index('idx_session_reminders_due').on(t.state, t.nextRunAt),
]);

export const sessionPendingPermissions = sqliteTable('session_pending_permissions', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  toolName: text('tool_name').notNull(),
  toolInput: text('tool_input').notNull(),
  status: text('status').notNull().default('pending'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  // Provider-side deadline for this gate. Nullable for requests created by
  // agents predating explicit approval expiry reporting.
  expiresAt: integer('expires_at'),
  respondedAt: integer('responded_at'),
  // The provider's own words for why it asks (Claude's CLI decision reason,
  // Codex's escalation reason). NULL when it gave none.
  reason: text('reason'),
  // Claude: the CLI's own "don't ask again" options, JSON in its wire shape
  // (lib/permissionSuggestions.ts). The answer picks one BY INDEX.
  suggestions: text('suggestions'),
  // Claude: the CLI's own card text, JSON `PermissionPrompt` (title,
  // description, blocked path, asking sub-agent). NULL when it gave none.
  prompt: text('prompt'),
}, (t) => [
  // GET session detail + SSE init snapshot filter by (session_id, status='pending').
  index('idx_session_pending_permissions_session_id_status').on(t.sessionId, t.status),
]);

// Pending interactive questions (AskUserQuestion). We persist them so we can
// re-emit them to clients that reconnect or switch tabs.
// kind='question' = blocking question, 'async_question' = transcript form
// (no provider deadline), 'exit_plan' = ExitPlanMode review.
export const sessionPendingQuestions = sqliteTable('session_pending_questions', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  payload: text('payload').notNull(),
  status: text('status').notNull().default('pending'),
  answers: text('answers'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  expiresAt: integer('expires_at'),
  respondedAt: integer('responded_at'),
}, (t) => [
  // GET session detail + SSE init snapshot filter by (session_id, status='pending').
  // `kind` is post-filtered in JS — too few distinct values to add to the index.
  index('idx_session_pending_questions_session_id_status').on(t.sessionId, t.status),
]);

// Files the user attached to a session (drag & drop / paperclip). Charon does
// NOT feed these to the model as inline content blocks: it drops the file on
// the VPS filesystem and writes the PATH into the prompt. Both backends then
// pick it up with their own built-in tool — Claude Code's `Read` (images, PDF,
// notebooks, text) and Codex's `view_image` (+ shell for everything else). That
// is why NO mime filtering happens anywhere: whether a given file is usable is
// the agent's call, not ours.
//
// Two copies exist and they serve different masters:
//  - `remotePath` on the VPS (under <cwd>/.charon/uploads/) is what the AGENT
//    reads. Inside the cwd on purpose: Codex sandbox levels are scoped to the
//    workspace and `view_image` resolves relative to it, so a path outside is a
//    gamble on both backends.
//  - `localPath` on the hub (data/uploads/<sessionId>/) is what the USER
//    re-downloads from the Files tab. It also means the attachment list stays
//    meaningful after the VPS is wiped or the session is moved. NULL = a file
//    too big to keep twice (HUB_COPY_MAX_BYTES): streamed from the VPS.
// Deleting the session cascades this table; the hub blobs are swept by
// deleteSession, the remote copy is left to the VPS (best-effort unlink only
// on explicit per-file delete).
export const sessionAttachments = sqliteTable('session_attachments', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  // Original filename as sent by the browser, sanitised to a single path
  // segment (no separators, no leading dot-dot). Display + download name.
  name: text('name').notNull(),
  // Absolute path on the VPS — the exact string injected into the prompt.
  // Unique per session (collisions get a numeric suffix at upload time), so a
  // re-upload of the same name never silently shadows an older attachment the
  // conversation still references.
  remotePath: text('remote_path').notNull(),
  // Path of the hub-side copy, relative to the uploads root. Nullable so a row
  // survives its blob going missing (manual cleanup, disk restore).
  localPath: text('local_path'),
  size: integer('size').notNull(),
  // Browser-reported MIME. Informational ONLY — never used to accept, reject
  // or route a file. Empty string when the browser doesn't know.
  mime: text('mime'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
}, (t) => [
  // The Files tab lists by session, newest first.
  index('idx_session_attachments_session_id_id').on(t.sessionId, t.createdAt),
]);

export const sessionLogs = sqliteTable('session_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id'),
  level: text('level').notNull(),
  event: text('event').notNull(),
  detail: text('detail'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`)
}, (t) => [
  // auto_resume + debug queries filter by sessionId then order by id.
  index('idx_session_logs_session_id_id').on(t.sessionId, t.id),
]);

// Persistent SSH shells. The PTY (bash) lives in a DETACHED holder process
// on the VPS (agent/charon_agent/holder.py, agent >= 0.10.0) so it survives
// both Charon AND agent restarts; the agent re-attaches to holders at boot.
// This table is the Charon-side index: one row per shell, used to re-list
// (over WebSocket via server.js) and to materialise the sidebar entry.
// Rows are pruned when the agent doesn't know the shell anymore (VPS
// reboot, bash exited): at Charon boot (reconcileShellsOnBoot), on every
// agent (re)connect (shellNotify's shell_watch snapshot reconcile), and on
// a failed shell_subscribe (server.js prunes + tells the browser 'gone').
// No replay cursor here: shell scrollback lives only in the browser xterm,
// so every WS (re)connect replays the durable-log TAIL from scratch
// (`after_seq:0 + tail_bytes` — see CLAUDE.md §14 gotcha 37). The old
// vestigial `last_seen_seq` column was dropped in migration 0016.
export const shells = sqliteTable('shells', {
  id: text('id').primaryKey(),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  cwd: text('cwd'),
  name: text('name'),
  color: text('color'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  /** Hub ms of the last time it finished something: a busy span ending or a
   *  `shell_idle` (shellNotify). NULL = nothing seen since it started. Orders
   *  the header's session nav (§11). */
  lastActivityMs: integer('last_activity_ms'),
  /** Durable "finished, unread" marker, the shell twin of
   *  `agentSessions.unreadStop` (§14.47): set by every announced
   *  `shell_idle`, cleared when an attended view leaves the shell. */
  unreadFinish: integer('unread_finish').notNull().default(0),
}, (t) => [
  // GET /api/vps/[id]/shells + boot reconcile filter by vpsId.
  index('idx_shells_vps_id').on(t.vpsId),
]);

/**
 * Open editor tabs — the workspace layout, persisted (§14.78).
 *
 * Before this table the tab bar WAS the session list: every non-sleeping
 * session was a tab and you could not close one without touching the session.
 * Tabs are now their own thing — closing one is a view operation, and the
 * session keeps running and stays in the sidebar.
 *
 * Grouping is `(vpsId, path)`. The path level is what makes several projects on
 * one VPS legible, and it is also the natural home for a file: a file tab and
 * the session that edits it belong to the same folder.
 *
 * `ref` is polymorphic ON PURPOSE rather than four nullable FK columns: with
 * NULLs, SQLite's UNIQUE would not dedupe (NULL != NULL) and the "one tab per
 * thing" rule would have to live in application code. Session/shell/install
 * tabs hold the entity id; file tabs hold the path relative to `path`. There
 * is no FK — the referent lives in three different tables, and `reconcileTabs`
 * is what drops rows whose thing is gone.
 *
 * `active` is retained for compatibility with older clients. Current clients
 * keep focus browser-local; legacy writes still constrain it to one row.
 */
export const tabs = sqliteTable('tabs', {
  id: text('id').primaryKey(),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  // Group key. The session/shell cwd, or the containing folder for a file.
  // '' for the pathless (installs), which get their own group.
  path: text('path').notNull(),
  // 'session' | 'shell' | 'install' | 'file'
  kind: text('kind').notNull(),
  ref: text('ref').notNull(),
  // 0 = temporary (italic, one per group, replaced by the next open),
  // 1 = pinned. cf. §14.78.
  pinned: integer('pinned').notNull().default(0),
  /** Order within the (vpsId, path) group — row 3. */
  position: integer('position').notNull().default(0),
  /** Order of this VPS in row 1, and of this group in row 2.
   *
   *  Denormalised on purpose: every row of a VPS carries the same `vpsPos`,
   *  every row of a group the same `groupPos`. A second table would need a
   *  join on every read of a strip that is re-rendered constantly, and both
   *  values are only ever written by one statement scoped to exactly the rows
   *  that must agree (`WHERE vps_id = ?` / `… AND path = ?`), so they cannot
   *  drift. Row 1's order is the TAB BAR's own — dragging a tab must not
   *  reshuffle the sidebar, which keeps `vps.position`. */
  vpsPos: integer('vps_pos').notNull().default(0),
  groupPos: integer('group_pos').notNull().default(0),
  active: integer('active').notNull().default(0),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
}, (t) => [
  index('idx_tabs_vps_id').on(t.vpsId),
  // One tab per thing per group — what makes "open" idempotent.
  uniqueIndex('uq_tabs_vps_path_kind_ref').on(t.vpsId, t.path, t.kind, t.ref),
]);

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`)
});

// Absence means inherit the global Telegram settings; browser overrides stay per endpoint.
export const sessionNotificationSettings = sqliteTable('session_notification_settings', {
  sessionId: text('session_id').primaryKey().references(() => agentSessions.id, { onDelete: 'cascade' }),
  telegram: text('telegram').notNull(),
});

// Telegram messages the hub will delete (`telegramMessages.ts`): a gate's
// (`gateId`) once it resolves, a session's other notices once it is read.
// Telegram refuses deletes after 48 h: older rows are pruned. No FK: a
// deleted session's rows age out.
export const telegramMessages = sqliteTable('telegram_messages', {
  chatId: text('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  sessionId: text('session_id'),
  gateId: text('gate_id'),
  sentAt: integer('sent_at').notNull(), // ms
}, (t) => [
  uniqueIndex('uq_telegram_messages_chat_message').on(t.chatId, t.messageId),
  index('idx_telegram_messages_session').on(t.sessionId),
  index('idx_telegram_messages_gate').on(t.gateId),
]);

export const pushSubs = sqliteTable('push_subscriptions', {
  preferences: text('preferences'), // Browser-local choices mirrored per endpoint for background delivery.
  id: text('id').primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  authKey: text('auth_key').notNull(),
  userAgent: text('user_agent'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at')
});

// A routine (§14.120): a prompt the HUB sends to a NEW session on a weekly
// schedule. `days` = JSON array of weekdays (0 = Sunday), `time` = 'HH:MM' in
// `timezone` (IANA). `nextRunAt` (ms) is written BEFORE a run starts: a run
// fires at most once, even across a crash. Its runs = sessions whose
// `routine_id` names it; only the newest `keepRuns` stay out of the archive.
export const routines = sqliteTable('routines', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  enabled: integer('enabled').notNull().default(1),
  days: text('days').notNull(),
  time: text('time').notNull(),
  timezone: text('timezone').notNull(),
  vpsId: text('vps_id').notNull().references(() => vps.id, { onDelete: 'cascade' }),
  cwd: text('cwd').notNull(),
  kind: text('kind').notNull().default('claude'),
  model: text('model'),
  effort: text('effort'),
  permissionMode: text('permission_mode'),
  prompt: text('prompt').notNull(),
  keepRuns: integer('keep_runs').notNull().default(4),
  nextRunAt: integer('next_run_at'),
  lastRunAt: integer('last_run_at'),
  lastSessionId: text('last_session_id'),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Vps = typeof vps.$inferSelect;
export type VpsFolder = typeof vpsFolders.$inferSelect;
export type VpsPath = typeof vpsPaths.$inferSelect;
export type AgentSession = typeof agentSessions.$inferSelect;
export type Routine = typeof routines.$inferSelect;

// The user's own `/` commands (lib/slashCommands.ts): a named prompt the
// composer expands before sending, for every provider. `$ARGUMENTS` = what
// follows the name.
export const userCommands = sqliteTable('user_commands', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  prompt: text('prompt').notNull(),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});
export type UserCommandRow = typeof userCommands.$inferSelect;
export type AgentSessionMessageRow = typeof sessionMessages.$inferSelect;
export type SessionScheduledResume = typeof sessionScheduledResumes.$inferSelect;
export type SessionReminder = typeof sessionReminders.$inferSelect;
// Internal compact-storage fields are deliberately not part of the API type:
// route projections expose `wireContent ?? content` under the original
// `content` key and never leak a second copy or implementation metadata.
export type AgentSessionMessage = Omit<AgentSessionMessageRow,
  'wireContent' | 'snapshotFilePath' | 'snapshotPhase' |
  'snapshotToolUseId' | 'snapshotTruncated'>;
export type AgentPendingPermission = typeof sessionPendingPermissions.$inferSelect;
export type AgentPendingQuestion = typeof sessionPendingQuestions.$inferSelect;
export type AgentSessionAttachment = typeof sessionAttachments.$inferSelect;
export type AgentSessionLog = typeof sessionLogs.$inferSelect;
export type Shell = typeof shells.$inferSelect;
export type TabRow = typeof tabs.$inferSelect;
export type AppSetting = typeof appSettings.$inferSelect;
export type PushSub = typeof pushSubs.$inferSelect;

// Reusable connection templates; session copies remain independent. Credentials in config use AES-GCM.
export const customEndpoints = sqliteTable('custom_endpoints', {
  id: text('id').primaryKey(),
  config: text('config').notNull(),
});

// ── Usage ledger (§14.141) ───────────────────────────────────────────────────
// What every model request cost in tokens, read by the agents from the CLIs'
// own transcripts (usage_scan.py) or recorded by the hub for the providers
// that keep none. It outlives sessions, machines and accounts: NO foreign key,
// nothing here is ever deleted with them.

/** Models and login tags by number: a request row stays small. `kind` =
 *  'model' | 'owner' (`usage/owners.ts` says which account a tag is). */
export const usageNames = sqliteTable('usage_names', {
  id: integer('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
}, (t) => [uniqueIndex('uq_usage_names_kind_name').on(t.kind, t.name)]);

export const usageSessions = sqliteTable('usage_sessions', {
  id: integer('id').primaryKey(),
  provider: text('provider').notNull(),
  nativeId: text('native_id').notNull(),
  cwd: text('cwd').notNull().default(''),
  /** The transcript's own title; `name` = Charon's, kept once it is deleted. */
  title: text('title').notNull().default(''),
  name: text('name'),
  charonId: text('charon_id'),
  parentCharonId: text('parent_charon_id'),
}, (t) => [
  uniqueIndex('uq_usage_sessions_provider_native').on(t.provider, t.nativeId),
]);

export const usageRequests = sqliteTable('usage_requests', {
  /** Ingest order: what a reader has not folded yet (`seq > last`). */
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  /** 52-bit hash of the request's own id: the same request never counts twice
   *  (a re-read, a fork's copied history). */
  key: integer('key').notNull(),
  ts: integer('ts').notNull(), // ms
  session: integer('session').notNull(),
  model: integer('model').notNull(),
  owner: integer('owner'),
  sub: integer('sub').notNull().default(0),
  fast: integer('fast').notNull().default(0),
  input: integer('input').notNull(), // uncached
  output: integer('output').notNull(),
  cacheRead: integer('cache_read').notNull(),
  cacheWrite5m: integer('cache_write_5m').notNull(),
  cacheWrite1h: integer('cache_write_1h').notNull(),
  /** Tokens written again because the cache was gone. */
  miss: integer('miss').notNull().default(0),
  /** A price the provider itself reported (Grok); NULL = priced by token. */
  usd: real('usd'),
}, (t) => [
  uniqueIndex('uq_usage_requests_key').on(t.key),
  index('idx_usage_requests_ts').on(t.ts),
]);

/** A limit gauge's readings, on change. `win` = its length in minutes. */
export const usageGauges = sqliteTable('usage_gauges', {
  owner: integer('owner').notNull(),
  win: integer('win').notNull(),
  ts: integer('ts').notNull(), // ms
  pct: real('pct').notNull(),
  resetsAt: integer('resets_at').notNull(), // s
}, (t) => [primaryKey({ columns: [t.owner, t.win, t.ts] })]);

/** The login each Charon session runs on, one row per change: a transcript only
 *  ever names the login that created it, whatever account answers since. */
export const usageSessionAccounts = sqliteTable('usage_session_accounts', {
  charonId: text('charon_id').notNull(),
  since: integer('since').notNull(), // ms
  /** `usage_names` id; null = not known here, the transcript's word stands. */
  owner: integer('owner'),
}, (t) => [primaryKey({ columns: [t.charonId, t.since] })]);

/** Limit resets the user spent from Charon. */
export const usageResets = sqliteTable('usage_resets', {
  owner: integer('owner').notNull(),
  ts: integer('ts').notNull(), // ms
}, (t) => [primaryKey({ columns: [t.owner, t.ts] })]);

/** Public list price per model ($ per million tokens), one row per change:
 *  a request keeps the price of its day. The first row covers everything before. */
export const usagePrices = sqliteTable('usage_prices', {
  model: text('model').notNull(),
  since: integer('since').notNull(), // ms, 0 = first known
  price: text('price').notNull(),
}, (t) => [primaryKey({ columns: [t.model, t.since] })]);
