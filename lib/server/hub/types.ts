// Events exchanged between the Python bridge and the SessionWorker (and to the
// SSE clients). We keep a wide TS union + guard helpers.
import type { ClaudeEffort, ClaudeMode, SessionProvider } from '@/lib/sessionCapabilities';
import type { SessionErrorPayload } from '@/lib/sessionError';
import type { PeerPending } from '@/lib/peerPending';
import type { BgStopCause } from '@/lib/types/api';
import type { PermissionPrompt, PermissionSuggestion } from '@/lib/permissionSuggestions';
/** A user row its provider has not read yet (`waiting_inputs`, lib/waitingInputs.ts). */
export type WaitingInput = import('@/lib/waitingInputs').WaitingInput;

// One sub-agent inside a running Workflow-tool task (from the SDK's raw
// TaskProgressMessage.workflow_progress[]). Carried by bg_task_progress. §14.54.
export type BgAgentProgress = {
  index?: number | null;
  label?: string | null;
  state?: string | null;        // 'start' | 'done' | …
  model?: string | null;
  phaseTitle?: string | null;
  tokens?: number | null;
  toolCalls?: number | null;
  durationMs?: number | null;
  resultPreview?: string | null;
};

export type BridgeEvent =
  | { type: 'ready' }
  | { type: 'session_id'; id: string }
  | { type: 'assistant_text'; delta: string; replay?: boolean }
  // Live, never persisted: the text block a Claude session is generating
  // (`clear`: drop it). Any `assistant_text` replaces it.
  | { type: 'assistant_preview'; delta: string; offset: number }
  | { type: 'assistant_preview'; clear: true }
  // `rowId` (sync refonte I15): the DB row the hub persisted for this frame —
  // never `messageId`, which already means a PEER message id on
  // `external_message`/`peer_message_status`.
  | { type: 'structured_output'; value: unknown; truncated?: boolean; rowId?: number }
  | { type: 'thinking'; text: string; replay?: boolean; rowId?: number }
  | { type: 'generation_progress'; characters: number }
  // What the session is doing right now (lib/liveActivity.ts, §14.124): the
  // stream's fold of its own live frames; null = nothing (turn over). FOCUSED,
  // mirrored by the window GET's `liveActivity`.
  | { type: 'live_activity'; activity: import('@/lib/liveActivity').LiveActivity | null }
  // The provider is summarising the conversation: sends are held (§14.125).
  // Stream memory, mirrored by the window GET's `liveCompacting`.
  | { type: 'compacting'; active: boolean }
  // The inputs a compaction holds, in send order (§14.125): the WHOLE list
  // on every change. Durable (`held_inputs`), mirrored by `heldInputs`.
  // `withdrawn` = rows the user cancelled: deleted, gone from the chat too.
  | { type: 'held_inputs'; inputs: import('@/lib/heldInputs').HeldInputState[]; withdrawn?: number[] }
  // The user rows the provider has not read yet (sent mid-turn, §14.125):
  // the WHOLE list on every change, + `taken` = rows just read and their new
  // `ts_ms` (moved to that point), `withdrawn` = rows cancelled (deleted).
  // Durable (`waiting_inputs`), mirrored by the window GET's `waitingInputs`.
  | { type: 'waiting_inputs'; inputs: WaitingInput[]; taken?: import('@/lib/waitingInputs').TakenInput[]; withdrawn?: number[] }
  // The session still runs the agent code of before an update (§14.117):
  // the header says so until the agent moves it. Hub memory, mirrored by
  // the window GET's `liveRuntimeOutdated`.
  | { type: 'runtime_outdated'; outdated: boolean; versions?: import('@/lib/runtimeUpdate').RuntimeVersions | null }
  // `turnTools` = tool calls of the current turn so far (thinking bar).
  | { type: 'tool_use'; id: string; name: string; input: any; rowId?: number; turnTools?: number }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean; rowId?: number }
  | { type: 'tool_progress'; tool_use_id: string; delta: string }
  | { type: 'edit_progress'; tool_use_id: string; file_path: string; diff: string; size: number; truncated: boolean }
  | { type: 'plan_progress'; id: string; text: string }
  | { type: 'plan_update'; id: string; explanation?: string | null; steps: Array<{ step: string; status: string }>; rowId?: number }
  | { type: 'tool_activity'; kind: string; id: string; status: string; detail?: any }
  | { type: 'permission_request'; id: string; tool: string; input: any; expiresAt?: number; reason?: string; suggestions?: PermissionSuggestion[]; prompt?: PermissionPrompt }
  | { type: 'user_question'; id: string; questions: UserQuestion[]; expiresAt?: number; delivery?: 'async'; createdAt?: number; snapshot?: boolean; rowId?: number }
  | { type: 'exit_plan_request'; id: string; plan: string; expiresAt?: number; rowId?: number }
  // An async question's answer delivery started/ended (W4 review): open views
  // follow the window GET's `pendingQuestions[].delivering` live — a FAILED
  // send leaves no other trace, and the form must become answerable again.
  | { type: 'question_delivery'; id: string; delivering: boolean }
  | { type: 'interaction_resolved'; kind: 'permission' | 'question' | 'exit_plan'; id: string; outcome?: 'answered' | 'denied' | 'expired' | 'cancelled'; answers?: Record<string, string> | null }
  | { type: 'prefill_input'; content: string }
  | { type: 'reconnecting'; attempt: number; nextRetryIn: number; reason: string }
  | { type: 'edit_snapshot'; phase: 'before' | 'after'; tool_use_id: string; file_path: string; content: string | null; size: number; truncated: boolean; rowId?: number }
  | { type: 'mode_changed'; mode: PermissionMode }
  // Per-session Claude model / effort changes (agent >= 0.5.0). Both carry
  // appliedAtNextStart so the UI can label the change as deferred: the SDK
  // client cannot swap model/effort mid-flight (bound at construction), so
  // the change takes effect on the next sleep+resume. null values mean
  // "cleared back to the global default".
  | { type: 'model_changed'; model: string | null; fallbackModel: string | null; appliedAtNextStart: boolean }
  | { type: 'effort_changed'; effort: EffortLevel | null; ultracode?: boolean; fastMode?: boolean; serviceTier?: string | null; speedNextTurn?: boolean; persistent?: boolean; appliedAtNextStart: boolean }
  // The Claude CLI's fast-mode verdict, on change (FastModeVerdict).
  | { type: 'fast_mode'; state: string; reason: string | null }
  // effective_model = what Anthropic ACTUALLY billed for the last
  // AssistantMessage. Differs from `model` (= configured value) when the
  // user picked an alias, or when fallback_model kicked in. Emitted on
  // change only; persisted (agent_sessions.effective_model + per-row
  // session_messages.model stamp, migration 0020).
  | { type: 'effective_model'; model: string }
  // Another model answers instead of the chosen one, or no longer does (§14.143).
  | { type: 'model_substitution'; substitution: import('@/lib/modelSubstitution').ModelSubstitution | null }
  // bg_task = background-task lifecycle (agent >= 0.13.0, SDK Task*Message):
  // started / updated / finished. Drives the BgTasks bar above the chat
  // input. Persisted as a role='event' row; high-volume routing (focused conn).
  | {
      type: 'bg_task';
      kind: 'started' | 'updated' | 'finished';
      taskId: string;
      description?: string; toolUseId?: string; taskType?: string;
      status?: string; outputFile?: string; summary?: string;
      workflowName?: string;
      // A sub-agent's own command (agent >= 0.98.3): invisible to the Stop hook.
      ownedBySubagent?: boolean;
      // agent >= 0.36.0: the SDK's own terminal verdict for this status word,
      // read from its exported TERMINAL_TASK_STATUSES. Outranks the hub's
      // word-list normaliser when present (§14.91).
      terminal?: boolean;
      // agent >= 0.134.0: why the CLI itself stopped it. 'time_limit' = an
      // unattended session's background command hit its `timeout`; the others
      // say how a sub-agent's run ended (agent >= 0.169.0).
      stopCause?: BgStopCause;
      // A sub-agent between passes, waiting for its own agents (agent >= 0.169.0).
      waiting?: boolean;
      rowId?: number;
    }
  // bg_task_progress = transient (broadcast-only, focused conn) per-task
  // progress. `agents[]` = a Workflow run's per-sub-agent fan-out. Never
  // persisted; the client patches the live BgTasks registry in place. §14.54.
  | {
      type: 'bg_task_progress';
      taskId: string;
      description?: string; lastToolName?: string; workflowName?: string;
      usage?: { tokens?: number | null; tool_uses?: number | null; duration_ms?: number | null };
      agents?: BgAgentProgress[];
      phases?: Array<{ index?: number | null; title?: string | null }>;
    }
  // usage = live token counter for the current turn (§14.50). Intermediate
  // frames are transient; the hub persists exactly the `final:true` frame as
  // an invisible provider-neutral turn_usage DB event (agent/hub >=0.67).
  // `tree` (agent >= 0.36.0) is the whole-tree total from model_usage —
  // subagents included. The flat fields count the main thread only, which
  // under-reports every ultracode/Workflow session.
  | {
      type: 'usage'; output_tokens: number; input_tokens?: number;
      cache_read_tokens?: number; cache_write_tokens?: number;
      final?: boolean; duration_ms?: number; cost_usd?: number | null;
      sdk_throughput?: { output_tokens: number; elapsed_ms: number };
      // Tool calls of the current turn so far (hub-counted, thinking bar).
      turn_tools?: number;
      tree?: {
        input_tokens: number; output_tokens: number;
        cache_read_tokens: number; cache_write_tokens: number;
        cost_usd: number | null; models: string[];
      };
    }
  | { type: 'session_token_usage'; usage: import('@/lib/sessionTokenUsage').SessionTokenUsage }
  // `turnUsage` = the ledger just written on that final row (prompt cache,
  // lib/promptCache.ts): the bubble header reads it without a refetch.
  | {
      type: 'stop'; subtype?: string; finalAssistantId?: number | null;
      turnUsage?: import('@/lib/promptCache').TurnLedger;
      /** Interrupted on purpose (§14.127) / a typed failure, as the hub judged it. */
      interrupted?: boolean; failed?: boolean;
      /** The input ids (`clientMessageId`) the turn took, when the agent says. */
      inputs?: string[];
      /** This stop finishes the turn now (false: a replay of one already seen). */
      newFinish?: boolean;
    }
  // compaction (agent >= 0.36.0) = the CLI replaced the conversation with a
  // summary. Charon's own rows are untouched, so this marks a boundary rather
  // than a loss: above it is still readable, but the model no longer remembers
  // it. Persisted as a role='event' row so it keeps its place after a refetch.
  | { type: 'compaction'; trigger?: string; preTokens?: number; postTokens?: number; rowId?: number }
  // scheduled_fire = a scheduled task's fire opens this turn: the hub's
  // reading of the agent's `unprompted_turn` (lib/scheduledTasks.ts).
  // Persisted as a role='event' row. Source 'reminder' = the hub's own
  // (§14.142): `schedule` is already in words, `title` its name.
  | {
      type: 'scheduled_fire'; source: string; prompt: string;
      taskId?: string; title?: string; schedule?: string; recurring?: boolean; rowId?: number;
    }
  // provider_notice = a non-blocking warning the provider addressed to the
  // user (Codex deprecation/config/warning notifications). Persisted as a
  // role='event' row, once per distinct summary per session.
  | { type: 'provider_notice'; provider?: string; kind?: string; summary: string; details?: string; rowId?: number }
  // side_question / side_answer = a question beside the conversation (Claude
  // `side_question`, §14.119): never part of the model's context. Two
  // role='event' rows; the answer names its question's row.
  | { type: 'side_question'; question: string; rowId?: number }
  | { type: 'side_answer'; questionRowId: number; answer?: string; error?: string; rowId?: number }
  // session_info (agent >= 0.36.0) = the CLI's init frame. `capabilities` is
  // the sanctioned feature-detection channel (CLI >= 2.1.205). Broadcast-only:
  // it describes the running CLI process, so it must not outlive it.
  | {
      type: 'session_info';
      capabilities?: string[]; slashCommands?: string[]; tools?: string[];
      plugins?: string[]; modelEfforts?: Record<string, string[]>;
      models?: Array<{
        id: string; resolved?: string; label?: string; hint?: string;
        efforts?: string[]; supports_effort?: boolean;
        supports_adaptive_thinking?: boolean;
      }>;
    }
  // rate_limit (agent >= 0.37.0) — "am I limited right now / when does the
  // window reset", free off the stream. `utilization` is null on subscription
  // accounts; the live 5h/7d percentages reach the browser as `account_usage`
  // instead (§14.72).
  | {
      type: 'rate_limit'; status?: string; window?: string;
      resets_at?: number; utilization?: number; overage_status?: string;
    }
  // external_message (agent >= 0.36.0) = a turn driven by ANOTHER agent
  // (origin 'peer' | 'coordinator'). It arrives as plain-string user content,
  // which the tool-result path drops — so without this the session visibly
  // acts on nothing.
  | {
      type: 'external_message'; origin: string; text: string; from?: string;
      fromProvider?: SessionProvider; sourceSessionId?: string;
      messageId?: string; conversationId?: string; replyTo?: string;
      expectsReply?: boolean; midTurn?: boolean; rowId?: number;
    }
  // Row `rowId` (an assistant answer) was sent as the reply to `replyTo`.
  | { type: 'peer_reply_sent'; rowId: number; replyTo: string }
  | {
      type: 'peer_message_status'; messageId: string; conversationId: string;
      targetSessionId?: string; target?: string; targetProvider?: SessionProvider;
      text?: string; status: 'accepted' | 'processing' | 'replied' | 'delivered' | 'failed' | 'timed_out';
      error?: string; replyId?: string; rowId?: number;
      /** Held (§14.93): what the target still waits on. */
      pending?: PeerPending;
    }
  // turn_error (agent >= 0.36.0) = typed turn failure off AssistantMessage
  // .error (authentication_failed, billing_error, …). The same fact §14.65
  // infers by regexing prose; layered over it, not replacing it.
  | { type: 'turn_error'; kind: string }
  // `retrying`: a provider-side retry; the browser retires its banner once the
  // stream resumes.
  | { type: 'error'; msg: string; fatal?: boolean; retrying?: boolean };

// Public compatibility name; the browser-safe provider contract owns the
// literals so protocol, routes and UI cannot drift independently.
export type EffortLevel = ClaudeEffort;

// ── Account usage (the `/usage` gauges) ─────────────────────────────────────
// Normalized shape of api.anthropic.com/api/oauth/usage, polled per-VPS from
// the agent's get_usage RPC (usagePoll.ts) and fanned onto the global bus as an
// `account_usage` synthetic event (sessionId = vpsId). ACCOUNT-scoped. §14.58.
export type AccountUsageWindow = {
  utilization: number | null;  // percent 0–100 (null = unknown / no active window)
  resetsAt: string | null;     // ISO 8601, or null when the window is idle
};
export type AccountUsageLimit = {
  kind: string;                // 'session' | 'weekly_all' | 'weekly_scoped' | 'monthly' | …
  group?: string | null;       // 'weekly' | 'session' | 'monthly' | …
  percent: number;             // 0–100
  severity: string;            // 'normal' | 'warning' | 'critical' | …
  resetsAt?: string | null;
  scopeModel?: string | null;  // scope.model.display_name (e.g. 'Fable'), else null
  isActive?: boolean;
};
export type AccountUsage = {
  accountProfile?: string;
  accountKey?: string | null;
  /** 'account' = a hub account's reading (§14.115): VPS-independent, ONE
   *  `account_usage` frame per reading (sessionId `accounts`), stored under the
   *  account, never per VPS. Absent = a legacy per-VPS reading (sessionId = vpsId).
   *  'endpoint' = a custom endpoint's key (OpenCode Go), read by the session's
   *  own route, never broadcast nor recorded in the usage history. */
  scope?: 'account' | 'endpoint';
  ok: boolean;
  fetchedAt: number;           // hub Date.now() (ms) — for "updated Ns ago"
  // Which coding-agent account these gauges belong to. 'claude' (default when
  // absent) reads api.anthropic.com/api/oauth/usage; 'codex' reads the Codex
  // app-server rate limits (get_codex_usage). A VPS can have BOTH — the header
  // shows the one matching the CURRENT session's kind. cf. CLAUDE.md §14.59.
  provider?: SessionProvider;
  subscriptionType?: string | null;  // 'max' | 'pro' | …
  error?: string | null;       // when !ok: 'no_credentials' | 'http_error' | 'request_failed'
  statusCode?: number | null;  // when error==='http_error' (401 stale token, 429 throttled)
  // Anthropic org id behind these gauges (agent >= 0.22.0). The hub groups
  // VPSes by it and polls ONE per account — usage is account-scoped, so N
  // VPSes on one account return identical numbers. cf. CLAUDE.md §14.72.
  orgId?: string | null;
  // Set on an OK snapshot when the LATEST refresh attempt failed: the gauges
  // below are real but no longer fresh. The widget keeps rendering them (with
  // the "updated Nm ago" age) and mentions the reason — blanking working
  // numbers on a transient 429 is what read as "usage is broken". §14.72.
  degraded?: { reason: string; statusCode?: number | null; retryAt?: number | null } | null;
  // When a session's rate_limit event last refreshed the 5h/7d windows (and
  // their limits[] rows) — newer than `fetchedAt` while the poll lags or is
  // throttled; the per-model caps stay as of `fetchedAt`. 0-poll snapshots
  // built from live windows alone carry fetchedAt 0. §14.72.
  windowsAt?: number | null;
  fiveHour?: AccountUsageWindow | null;
  sevenDay?: AccountUsageWindow | null;
  limits?: AccountUsageLimit[] | null;
  extraUsage?: { isEnabled?: boolean; utilization?: number | null } | null;
  /** Banked limit resets the provider granted (hub accounts only, §14.126).
   *  Absent = never read; null/empty = none. */
  resets?: AccountResets | null;
};

/** One banked reset (Claude `cedar_ember` grant, Codex reset credit). */
export type AccountResetGrant = {
  /** The provider's id: what a claim names. */
  id: string;
  title: string;
  description?: string | null;
  /** The windows it refills: Claude's names (`five_hour`, `seven_day`,
   *  `seven_day_overage_included` = the model-scoped weekly, …); `all` = every
   *  limit (Codex). */
  clears: string[];
  /** Those windows' use right now, 0–100, when the provider says. */
  used?: Record<string, number> | null;
  /** Resets left in this grant (Codex: one per credit). */
  left: number;
  /** ISO; null = never expires. */
  expiresAt: string | null;
  /** The provider's last word, a HINT: every grant can still be tried — the
   *  claim is judged again and a refusal spends nothing. */
  usable: boolean;
  /** Why not now (`cooldown`, `nothing_to_reset`, `needs_limit`, …). */
  blockedBy?: string | null;
};
export type AccountResets = {
  /** Resets left across every grant. */
  available: number;
  grants: AccountResetGrant[];
  /** Why the provider offers none (`surface`, `tier`, …). */
  ineligible?: string | null;
  cooldownUntil?: string | null;
};
/** POST /api/accounts/[id]/resets. `reset` = refilled; the others used nothing. */
export type AccountResetOutcome =
  | 'reset' | 'nothing_to_reset' | 'no_credit' | 'already_used' | 'cooldown' | 'ineligible' | 'unavailable' | 'error';

// Synthetic events that the worker fabricates itself (not received from the bridge).
export type SyntheticEvent =
  | { type: 'status'; status: WorkerStatus }
  // `rowId` = the persisted user row; `clientMessageId` = the agent's input
  // idempotency key (the browser's own UUID for a composer send), so an
  // optimistic bubble reconciles by identity, not by content.
  | { type: 'user_echo'; content: string; createdAt: number; rowId?: number; clientMessageId?: string }
  // A blocking provider/SDK failure persisted as role='error'. Unlike the
  // transient raw `error` event, this survives reload and may carry a concrete
  // recovery action (sign in / continue).
  | { type: 'blocking_error'; error: SessionErrorPayload; createdAt: number; messageId?: number }
  | { type: 'scheduled_resume'; messageId: number; content: string; createdAt: number }
  // A delta provider's reasoning block was cut into its row (`rowId`, whose
  // text is `length` chars). `content` only when a replay rebuilt the block
  // or EXTENDED a persisted prefix (the row's text). The hub cuts thinking bubbles;
  // focused-only like the `thinking` deltas it closes. CLAUDE.md §14.17.
  | { type: 'thinking_flushed'; rowId: number; length: number; content?: string }
  // A replay reopened a delta provider's reasoning block from its anchor (no
  // row yet: the hub died before writing it). The browser drops its open
  // text (what it received of that block live) before the replayed frames
  // rebuild it. Focused-only like `thinking_flushed`.
  | { type: 'thinking_reopened' }
  // The hub cut the assistant bubble (sync refonte I7, lib/assistantBoundaries.ts):
  // the buffered text is row `rowId` (`length` chars, dated `tsMs`, stamped
  // `model`). `content` only when a replay EXTENDED a persisted prefix (the
  // row's full text replaces the bubble). `duplicate`: the replayed text was
  // already persisted (row `rowId`; null = the legacy content path) — the
  // browser discards its buffer. A failed flush announces nothing (the buffer
  // runs on). Focused-only, like the `assistant_text` deltas it closes.
  | { type: 'assistant_flushed'; rowId: number | null; length: number; tsMs: number | null;
      model: string | null; substitutedFor?: string; content?: string; duplicate?: true }
  // Replay only: the `assistant_text` deltas that follow EXTEND persisted row
  // `rowId`, whose first `length` chars are already rendered (a SIGTERM
  // partial). Never sent for a buffer that stays inside that prefix.
  | { type: 'assistant_reopened'; rowId: number; length: number }
  | { type: 'history_begin' }
  | { type: 'history_end' }
  // Shell lifecycle status fanned onto the global SSE bus (sessionId = shellId).
  // 'busy' = streaming output → the UI's blue "thinking" tab; 'active' =
  // idle/at-prompt; 'exited' = bash ended. Fed by the persistent AgentClient's
  // shell_watch via shellNotify → emitGlobalShellStatus (agent >= 0.9.0).
  // Routed LOW (frameRouting.ts § FRAME_CLASS) so it reaches every tab (shells are
  // not focus-tracked on the SSE). Not a real Claude-session event — it just
  // reuses the GlobalSessionEvent pipe with the shell id as sessionId.
  // `lastActivityMs`: the persisted `shells.last_activity_ms` this status just
  // moved (a busy span ended, a job finished), absent when it did not.
  | { type: 'shell_status'; status: 'active' | 'busy' | 'exited'; lastActivityMs?: number }
  // A shell's durable "finished, unread" marker flipped (sessionId = shellId;
  // `shells.unread_finish`, the twin of `session_unread`, §14.47).
  | { type: 'shell_unread'; unread: boolean }
  // Live agentStatus push (sessionId = vpsId). Mirrors every DB persist of
  // `vps.agentStatus` inside AgentClient (hello success / classified exit) so
  // the sidebar badge + action buttons follow reality without an F5. Same
  // bus-reuse trick as shell_status; LOW_VOLUME → broadcast to every tab.
  | { type: 'vps_status'; agentStatus: 'unknown' | 'ok' | 'missing' | 'error'; agentVersion?: string | null; agentPyzSha?: string | null; sdkVersion?: string | null;
      // Classified failure ('ssh-auth: …' | 'ssh-hostkey: …' | 'ssh-unreachable: …' | 'daemon-down: …'
      // | 'error: …', null = cleared) + codex availability — feed the per-VPS
      // health chips (app/vpsHealth.tsx). Keys present only when known
      // (no-clobber contract, mirrors sdkVersion).
      agentLastError?: string | null; codexAvailable?: number | null; codexSdkVersion?: string | null; codexCliVersion?: string | null;
      // Set by the codex device-code login route on completion (§14.61) and by
      // the claude device-code login session on success (§14.64).
      codexLoggedIn?: number | null; claudeLoggedIn?: number | null;
      // Third backend, same contract (§14.103/§14.104). The emitter forwards
      // every provider's columns by derivation (`pickVpsRuntimeFields`), so
      // these are here to TYPE the payload, not to enumerate it.
      cursorAvailable?: number | null; cursorSdkVersion?: string | null;
      cursorLoggedIn?: number | null;
      antigravityAvailable?: number | null; antigravityVersion?: string | null;
      antigravityLoggedIn?: number | null }
  // Per-session "finished, unread" marker fanned onto the global SSE bus
  // (sessionId = the Claude session id). unread=true when a turn finished
  // (`stop`), on screen or not; unread=false when an attended view leaves it
  // or the user sends (markSessionRead). Lets the sidebar's green
  // "finished" glow appear live across tabs/devices and clear on read. Source
  // of truth is agentSessions.unreadStop; this event is just the live mirror.
  // Routed LOW (frameRouting.ts § FRAME_CLASS) so it reaches every tab regardless
  // of SSE focus. cf. CLAUDE.md §14.47.
  | { type: 'session_unread'; unread: boolean }
  // How many background tasks (§14.91) this session still has running — the
  // sidebar card's count, live on EVERY tab (LOW_VOLUME), while the `bg_task`
  // lifecycle itself stays focused-only. Emitted on change; the list GET
  // (`runningBgTasks`) is the truth this mirrors.
  | { type: 'session_bg_tasks'; running: number }
  // The ids of EVERY pending gate, by kind (sessionId 'pending'), sent once by
  // the legacy SSE connect snapshot after its pending replays: a consumer drops
  // the queued gates it does not list (resolved while it was disconnected).
  // LOW_VOLUME. Never published on the bus.
  | {
      type: 'pending_snapshot';
      permissions: Array<{ id: string; sessionId: string }>;
      questions: Array<{ id: string; sessionId: string; delivery?: 'async' }>;
      exitPlans: Array<{ id: string; sessionId: string }>;
    }
  // A cold bg registry finished warming (bgTaskState.ts): its full-history
  // ACTIVE set, the one a window GET answering `backgroundTasksPending` could
  // not give. Routed LOW (frameRouting.ts § FRAME_CLASS), unlike `bg_task`: it
  // can be published before the view's focus POST lands; the session hook's
  // `subscribeSession` filters it by session id. One-shot: a view that missed
  // it gets the set from its delta poll (`bg=1`).
  | { type: 'bg_tasks_snapshot'; tasks: import('@/lib/types/api').SessionBackgroundTask[] }
  // The set of Claude sessions changed (one was created, imported or deleted).
  // A pure "refetch the list" signal so the sidebar/tab bar update live across
  // tabs AND devices — e.g. a session started on a phone appears on the desktop
  // without waiting for the 15s poll (or an F5). `sessionId` is the affected
  // session id (informational only; the client just refetches GET
  // /api/sessions). Charon-internal synthetic event (no JSON-RPC / pyz
  // change), classed LOW_VOLUME so it reaches every tab. cf. CLAUDE.md §14.52.
  | { type: 'session_list_changed' }
  // THE cross-session fact (CLAUDE.md §14.108, lib/server/sync/sessionSummaries.ts):
  // the session's full list row + gates + attention, published once per tick
  // when its key changes. `null` = deleted OR archived (it leaves the list).
  // LOW (every connection).
  | { type: 'session_summary'; summary: import('@/lib/sessionSummary').SessionSummary | null }
  // What a session is doing right now, for the desk (lib/sessionActivity.ts):
  // a rate-capped digest of its focus-routed frames, published only while a
  // desk watches. LOW; in memory, never persisted.
  | { type: 'session_activity'; activity: import('@/lib/sessionActivity').SessionActivity }
  // A rewind removed a suffix of this session's transcript rows: a view
  // re-windows (focused only, like the rows it invalidates).
  | { type: 'transcript_reset'; reason: 'rollback' | 'edit' | 'fork' }
  // The workspace layout changed (a tab opened / closed / pinned / activated).
  // LOW_VOLUME: tabs are shared across devices, so every connection needs it
  // regardless of which session it is focused on. §14.78.
  | { type: 'tabs_changed' }
  | { type: 'settings_changed' }
  // Account usage gauges on the global bus, LOW_VOLUME → every tab. A hub
  // account's reading = ONE frame (sessionId `accounts`, `scope:'account'`,
  // accounts engine); a legacy per-VPS reading = sessionId = vpsId
  // (usagePoll.ts). Browser: app/usageStore.ts. cf. CLAUDE.md §14.72/§14.115.
  | { type: 'account_profiles_changed' }
  | ({ type: 'account_usage' } & AccountUsage);

export type WorkerEvent = (BridgeEvent | SyntheticEvent) & { replay?: boolean };

// `failed` is connected/idle: the last Claude turn ended in a synthetic
// API/auth error, but the SDK session is still alive and accepts input.
// `error` is reserved for an actually broken/stopped SDK session.
// `background` is idle-but-not-done: the turn ended, yet background tasks it
// launched are still running, so the session is neither working nor finished
// (§14.91). Hub-only, like `failed` — the daemon never emits either.
export type WorkerStatus =
  | 'starting' | 'active' | 'thinking' | 'failed' | 'background'
  | 'sleeping' | 'killed' | 'error' | 'reconnecting';

export type PermissionMode = ClaudeMode;

export type UserQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};
