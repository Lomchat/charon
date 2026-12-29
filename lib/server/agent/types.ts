// TypeScript mirror of the agent's JSON-RPC protocol (agent/charon_agent/protocol.py).
// Events are aligned with lib/server/hub/types.ts (BridgeEvent) — the wire
// type differs slightly: we have an "event" string instead of a "type".
import type {
  ClaudeEffort, ClaudeMode, CodexEffort as ProviderCodexEffort,
  CodexSandboxMode as ProviderCodexSandboxMode,
  SessionEffort, SessionMode as ProviderSessionMode, SessionProvider,
} from '@/lib/sessionCapabilities';
import type { WireScheduledTask, WireScheduleTz } from '@/lib/scheduledTasks';
import type { BgStopCause } from '@/lib/types/api';
import type { WireSessionGoal } from '@/lib/sessionGoal';

// Agent-type discriminator (multi-agent support). 'claude' = Claude Agent SDK
// (ClaudeSDKClient), 'codex' = OpenAI Codex (openai-codex → codex app-server).
export type AgentKind = SessionProvider;

export type PermissionMode = ClaudeMode;

// Codex's ordinary modes are SANDBOX levels. `accept-all` deliberately adds
// approvalPolicy=never; human/auto review otherwise stays independent.
// Both mode namespaces share the historical permission_mode DB field.
export type CodexSandboxMode = ProviderCodexSandboxMode;

// Superset used wherever a session's mode is read regardless of kind.
export type SessionMode = ProviderSessionMode;

// Mirrors claude_agent_sdk.EffortLevel literal. Newer SDK versions may add
// values; if so, also extend this union (the agent silently drops unknown
// effort values, so adding new ones here without bumping the agent is safe).
// 'ultracode' = Charon pseudo-effort (xhigh + dynamic-workflow orchestration),
// applied agent-side via options.settings, not the SDK effort kwarg (§14.56).
export type EffortLevel = ClaudeEffort;

// Codex reasoning-effort levels (catalog-driven per model). 'ultra' is Codex's
// Workflow-delegation tier (the analog of Claude's 'ultracode').
export type CodexEffort = ProviderCodexEffort;

// Superset effort used at the wire/hub level regardless of kind.
export type AnyEffort = SessionEffort;

export type AgentSessionStatus =
  | 'starting'
  | 'active'
  | 'thinking'
  | 'sleeping'
  | 'killed'
  | 'error';

export type AgentSessionInfo = {
  // 'claude' (default when absent — agents < 0.15.0 omit it) | 'codex'.
  kind?: AgentKind;
  session_id: string;
  claude_session_id: string | null;
  cwd: string;
  name: string | null;
  permission_mode: SessionMode;
  status: AgentSessionStatus;
  // Optional because agents < 0.5.0 don't emit these fields. null/undefined
  // both mean "use the default" (global setting → SDK default).
  model?: string | null;
  fallback_model?: string | null;
  effort?: AnyEffort | null;
  // Session runtimes (agent >= 0.127.0, §14.117): which runtime process runs
  // it, and whether that is an older generation than the daemon's (the
  // session still runs the code of before an update until it is moved).
  runtime_generation?: string | null;
  outdated?: boolean;
  /** What its runtime runs (agent >= 0.131.0): `RuntimeVersions`. */
  runtime_versions?: unknown;
};

export type AgentHelloResult = {
  agent_version: string;
  // SHA256 (first 12 chars) of the .pyz that is running. Compared to the sha
  // of the pyz embedded in the dashboard to detect "agent out of date".
  // Optional because older agents (<0.2.0) don't return it.
  agent_pyz_sha?: string;
  sdk_available: boolean;
  sdk_error: string | null;
  // Installed `claude-agent-sdk` version in the VPS venv (>= 0.12.0 agents).
  // Absent on older agents — persist ONLY when !== undefined so an old
  // agent's hello never null-clobbers a value written by the update flow.
  sdk_version?: string | null;
  // ── Codex (OpenAI) availability (agent >= 0.15.0). ──
  // Absent on older agents — persist ONLY when !== undefined so an old
  // agent's hello never null-clobbers a value written by the update flow.
  codex_available?: boolean;
  codex_error?: string | null;
  codex_sdk_version?: string | null;
  codex_cli_version?: string | null;
  // Cursor availability (§14.103). Absent on an agent predating the probe —
  // same no-null-clobber contract as the codex fields above.
  cursor_available?: boolean;
  // Hub-owned accounts (§14.115): the agent takes `accounts_set` (>= 0.120.0).
  global_accounts?: boolean;
  // A parent's message wakes its own sub-session asleep (agent >= 0.182.0, §14.137).
  sub_wake?: boolean;
  cursor_error?: string | null;
  cursor_sdk_version?: string | null;
  // Antigravity: the managed `agy` binary (same no-null-clobber contract).
  antigravity_available?: boolean;
  antigravity_error?: string | null;
  antigravity_version?: string | null;
  pid: number;
  sessions: AgentSessionInfo[];
  // Sessions live in runtime processes (agent >= 0.127.0, §14.117): a daemon
  // restart — an agent update — leaves them running. False while any session
  // is hosted inline (no runtime could start); absent on older agents.
  hot_update?: boolean;
  runtime_generation?: string;
};

// A single Codex model from the catalog (list_codex_models RPC). The catalog
// is account-driven and per-VPS (openai_codex .models()). efforts is the
// per-model supported reasoning-effort list (drives the effort picker,
// catalog-style like Claude).
export type CodexModelInfo = {
  id: string;
  display_name?: string | null;
  description?: string | null;
  is_default?: boolean;
  hidden?: boolean;
  default_effort?: string | null;
  efforts?: string[];
  supports_personality?: boolean;
  /** Catalog speed tiers (agent >= 0.137): `priority` = Fast, `ultrafast`. */
  service_tiers?: { id: string; name?: string | null; description?: string | null }[];
  default_service_tier?: string | null;
};

export type AgentCodexModelsResult =
  | { ok: true; models: CodexModelInfo[]; sdk_version?: string | null; cli_version?: string | null }
  | { ok: false; error: string };

// Codex account-usage snapshot (get_codex_usage RPC) — rate-limit utilization,
// mapped onto the same shape the Claude /usage gauges consume (§14.58).
export type CodexRateWindow = {
  used_percent: number | null;
  resets_at: number | null;
  window_minutes: number | null;
};
export type AgentCodexUsageResult =
  | {
      ok: true; provider: 'codex'; plan_type?: string | null;
      account_profile?: string; account_key?: string | null;
      five_hour: CodexRateWindow | null; seven_day: CodexRateWindow | null;
      windows?: CodexRateWindow[]; fetched_at: number;
    }
  | { ok: false; error: string };

// Common fields attached to every event by the agent's durable event log
// (>= 0.4.0). Both are optional because (a) older agents don't emit them
// and (b) replay markers (`replay_begin`/`replay_end`) intentionally omit
// the seq — they wrap the replayed events, they aren't replayed themselves.
export type AgentEventCommonFields = {
  account_profile?: string;
  account_key?: string | null;
  // Monotonically increasing per-session sequence number. Used by Charon
  // to checkpoint progress (`last_seen_seq` in DB) and request durable
  // replay via `subscribe({after_seq: lastSeenSeq})`. Absent on agents
  // pre-0.4.0 and on replay marker events.
  seq?: number;
  // Server-side timestamp (Unix seconds, float) the agent stamped when
  // appending to the log. Useful for debugging out-of-order delivery.
  ts?: number;
};

// A streamed search's hits (agent >= 0.116.0), sent only to the client that
// asked, ahead of the fs_search answer. Keyed on the caller's search id, not a
// session: it never reaches the session subscribers or the sync bus — the
// HTTP route that started the search relays it (§14.84).
export type FsSearchProgressEvent = {
  event: 'fs_search_progress';
  search_id: string;
  files: unknown[];
  scanned?: number;
  total_files?: number;
  total_matches?: number;
};

// Events pushed by the agent. session_id required for all except global
// errors (rare). We keep a wide union to not lie to ourselves.
export type AgentEvent = (
  | { event: 'replay_begin'; session_id: string; count: number }
  // `synthetic`: made by AgentClient, not the agent, to close a replay window
  // the connection dropped in the middle of (§14.31).
  | { event: 'replay_end'; session_id: string; synthetic?: true }
  // HUB-SYNTHETIC (not sent by the agent): AgentClient fabricates this from
  // the subscribe RPC result when the agent (>= 0.18.0) reports that its
  // durable log rotated past our cursor — events (after_seq, earliest_seq)
  // exclusive are gone for good. sessionOps surfaces the hole explicitly
  // (log + persisted event row + UI banner) instead of silently presenting
  // a truncated transcript. No seq (it isn't a logged event).
  | { event: 'replay_gap'; session_id: string; after_seq: number; earliest_seq: number }
  // HUB-SYNTHETIC: a READABLE durable log answered `current_seq < after_seq`
  // — it was recreated and its seqs restarted (§14.71). The stream flushes its
  // old-epoch buffers, resets its cursors and replays the new log from 0
  // (ts-matched identity dedupes, §14.31). No seq.
  | { event: 'seq_epoch_reset'; session_id: string; after_seq: number; current_seq: number }
  // `compacting` (agent >= 0.125.0) rides only the post-replay status frame:
  // the session's compaction state as of the subscribe. Absent ⇒ unknown.
  | { event: 'status'; session_id: string; status: AgentSessionStatus; compacting?: boolean }
  | { event: 'ready'; session_id: string }
  | { event: 'session_id'; session_id: string; claude_session_id: string }
  // `uuid` (agent >= 0.39.0) is the CLI transcript's own id for the message
  // these deltas belong to — the anchor a fork branches at. First delta of a
  // message carries it; the hub stamps it on the flush row.
  // `synthetic`: Claude only, the CLI's own notice (true) or the model's text
  // (false); absent = not said (older agent/SDK).
  | { event: 'assistant_text'; session_id: string; delta: string; uuid?: string; synthetic?: boolean }
  // Transient, Claude main thread (agent >= 0.185.0): the text block being
  // generated, `delta` appended at `offset` (0 restarts it), or `clear` (the
  // block will get no AssistantMessage). Display only: the block's
  // `assistant_text` that follows is the text, and replaces the preview.
  | { event: 'assistant_preview'; session_id: string; delta?: string; offset?: number; clear?: boolean }
  | { event: 'structured_output'; session_id: string; value: unknown; truncated?: boolean }
  | { event: 'thinking'; session_id: string; text: string }
  // Transient cumulative text/thinking characters within one model request.
  // Zero resets the request; full assistant blocks must not be counted again.
  // agent >= 0.136.0, Claude main thread: the content `block` being generated
  // (`null` = a new request, nothing streamed yet) — its `index`, size, tool
  // name, first readable argument (`detail`) and reasoning `tail`. The hub's
  // live activity reads them (lib/liveActivity.ts, §14.124).
  | {
      event: 'generation_progress'; session_id: string; characters: number;
      block?: 'thinking' | 'text' | 'tool_use' | null; index?: number | null; block_chars?: number;
      tool?: string; detail?: string; tail?: string;
    }
  // Transient: the provider is summarising the conversation (on a CHANGE).
  | { event: 'compacting'; session_id: string; active: boolean }
  // Which runtime process runs the session (agent >= 0.127.0, §14.117).
  // Transient: hello re-states it on every (re)connect.
  // `versions` = what that runtime runs (agent >= 0.131.0, §14.117).
  | { event: 'session_runtime'; session_id: string; generation: string | null; outdated: boolean; versions?: unknown }
  | { event: 'tool_use'; session_id: string; id: string; name: string; input: any }
  | { event: 'tool_result'; session_id: string; tool_use_id: string; content: string; is_error: boolean }
  | { event: 'tool_progress'; session_id: string; tool_use_id: string; delta: string }
  | { event: 'edit_progress'; session_id: string; tool_use_id: string; file_path: string; diff: string; size: number; truncated: boolean }
  | { event: 'plan_progress'; session_id: string; id: string; text: string }
  | { event: 'plan_update'; session_id: string; id: string; explanation?: string | null; steps: Array<{ step: string; status: string }> }
  | { event: 'tool_activity'; session_id: string; kind: string; id: string; status: string; detail?: any }
  | { event: 'codex_signal'; session_id: string; kind: string; id: string; status: string; detail?: any }
  | {
      event: 'permission_request'; session_id: string; id: string; tool: string; input: any; expires_at?: number;
      reason?: string; suggestions?: unknown[];
      // Claude: the CLI's card text (lib/permissionSuggestions.ts § PermissionPrompt).
      title?: string; description?: string; blocked_path?: string; agent_id?: string;
    }
  | { event: 'user_question'; session_id: string; id: string; questions: any[]; expires_at?: number; delivery?: 'async' }
  | { event: 'exit_plan_request'; session_id: string; id: string; plan: string; expires_at?: number }
  // Provider-side timeout/cancellation. Durable in the agent event log so a
  // hub transport outage cannot resurrect an already-closed approval card.
  | { event: 'interaction_resolved'; session_id: string; id: string; kind: 'permission' | 'question' | 'exit_plan'; outcome: 'expired' | 'cancelled' }
  // phase 'before'/'after' (Claude, content-based) OR 'diff' (Codex: `diff`
  // holds a unified diff, content is null). The GET /edits route strips both
  // `content` and `diff` from the poll payload (egress, §14.41).
  | { event: 'edit_snapshot'; session_id: string; phase: 'before' | 'after' | 'diff'; tool_use_id: string; file_path: string; content: string | null; diff?: string | null; size: number; truncated: boolean }
  | { event: 'mode_changed'; session_id: string; mode: SessionMode }
  // model_changed / effort_changed: emitted by agent >= 0.5.0 when set_model
  // or set_effort is invoked. applied_at_next_start is true when the SDK
  // client is currently running (= the change takes effect on next sleep/resume),
  // false when there's no live client (= takes effect on the next start).
  // null fields mean "cleared back to default".
  | { event: 'model_changed'; session_id: string; model: string | null; fallback_model: string | null; applied_at_next_start?: boolean }
  // ultracode (agent >= 0.134.0, Claude): the switch beside effort (§14.56).
  | { event: 'effort_changed'; session_id: string; effort: AnyEffort | null; ultracode?: boolean; fast_mode?: boolean; service_tier?: string | null; persistent?: boolean; applied_at_next_start?: boolean }
  // effective_model (agent >= 0.6.0): the model id Anthropic actually used on
  // the last AssistantMessage. Emitted on CHANGE only (= once per turn at
  // most). Useful when the configured `model` is an alias ('opus' → real id)
  // or when fallback_model kicked in. Decouples reality from what the LLM
  // claims about itself in text (which is unreliable — training cutoff).
  // Persisted: agent_sessions.effective_model + stamped per assistant row
  // (session_messages.model, migration 0020).
  // `instead_of`: the provider says it replaced that model (Codex's reroute).
  | { event: 'effective_model'; session_id: string; model: string; instead_of?: string; why?: string }
  // bg_task (agent >= 0.13.0): normalized background-task lifecycle, from the
  // SDK's first-class TaskStartedMessage / TaskUpdatedMessage /
  // TaskNotificationMessage (SDK ≥ 0.2.11x). kind: 'started' (Bash
  // run_in_background / background subagent spawned — tool_use_id links to
  // the launching tool call), 'updated' (status change), 'finished' (task
  // completed; the CLI re-invokes the model right after and the agent's
  // continuous reader streams that turn live). The hub persists each as a
  // role='event' row {type:'bg_task'} and the client keeps a per-session
  // registry (BgTasks bar). Durable (has seq) → replayed.
  | {
      event: 'bg_task'; session_id: string;
      kind: 'started' | 'updated' | 'finished';
      task_id: string;
      description?: string; tool_use_id?: string; task_type?: string;
      status?: string; output_file?: string; summary?: string;
      // Workflow-tool runs (task_type 'local_workflow') carry the script name.
      workflow_name?: string;
      // agent >= 0.98.3, on `started`: a sub-agent's own command, which the
      // Stop hook's `background_tasks` never lists (§14.91).
      owned_by_subagent?: boolean;
      // agent >= 0.36.0: the SDK's OWN verdict (TERMINAL_TASK_STATUSES) on
      // whether this status ends the task. Absent on older agents, where the
      // hub falls back to its word-list normaliser. Prefer this when present:
      // the two hand-written lists drifted in opposite directions (§14.91).
      terminal?: boolean;
      // agent >= 0.134.0: the CLI stopped it itself; 'time_limit' = an
      // unattended session's background command reached its `timeout`.
      // agent >= 0.169.0: how a sub-agent's run ended (turn limit, API
      // error, no report).
      stop_cause?: BgStopCause;
      // agent >= 0.169.0, on `updated`: a sub-agent that ended a pass but
      // waits for agents it started (or its own background work).
      waiting?: boolean;
    }
  // bg_task_progress (agent >= 0.13.1): high-frequency progress for a running
  // background task. TRANSIENT (broadcast-only, no seq, not replayed — like
  // usage). For a Workflow run, `agents[]` is the per-sub-agent fan-out
  // (label/state/model/tokens/resultPreview) from the raw workflow_progress[].
  // §14.54.
  | {
      event: 'bg_task_progress'; session_id: string;
      task_id: string;
      description?: string; last_tool_name?: string; workflow_name?: string;
      usage?: { tokens?: number | null; tool_uses?: number | null; duration_ms?: number | null };
      agents?: Array<{
        index?: number | null; label?: string | null; state?: string | null;
        model?: string | null; phaseTitle?: string | null; tokens?: number | null;
        toolCalls?: number | null; durationMs?: number | null; resultPreview?: string | null;
      }>;
      phases?: Array<{ index?: number | null; title?: string | null }>;
    }
  // usage (agent >= 0.11.0): live token counter for the CURRENT turn, emitted
  // broadcast-only (transient, no seq) and throttled (~0.6s). `final:true`
  // carries the turn totals (duration_ms, cost_usd) from the ResultMessage. §14.50.
  // `tree` (agent >= 0.36.0) is the WHOLE-TREE total from ResultMessage
  // .model_usage — subagents included. The flat fields count the main thread
  // only, which under-reports every ultracode/Workflow session; the CLI had
  // the same bug in its own /stats until 2.1.89. Absent on older agents.
  | {
      event: 'usage'; session_id: string; output_tokens: number;
      input_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number;
      final?: boolean; duration_ms?: number; cost_usd?: number | null;
      // Final frame only (agent >= 0.121.0): the model-API share of the
      // turn's wall time (Claude) and the per-request prompt-cache counters
      // (lib/promptCache.ts § AgentTurnCache).
      duration_api_ms?: number;
      turn_cache?: import('@/lib/promptCache').AgentTurnCache;
      sdk_throughput?: { output_tokens: number; elapsed_ms: number };
      endpoint_accounted?: boolean;
      tree?: {
        input_tokens: number; output_tokens: number;
        cache_read_tokens: number; cache_write_tokens: number;
        cost_usd: number | null; models: string[];
      };
    }
  | { event: 'endpoint_usage'; session_id: string; request_id: string;
      input_tokens: number | null; output_tokens: number | null; total_tokens: number | null; partial?: boolean }
  | { event: 'interrupted'; session_id: string; forced?: boolean }
  // stop (agent >= 0.36.0 adds the typed outcome): `terminal_reason` says WHY
  // the turn ended (completed | max_turns | aborted_streaming | aborted_tools),
  // `api_error_status` the HTTP status when the API is what failed. These layer
  // OVER the assistant-prose classifiers of §14.65/68 — they do not replace
  // them, because an older CLI reports failures only as prose.
  | {
      event: 'stop'; session_id: string; subtype?: string;
      // Target of an internal peer request; null explicitly means a normal
      // completion. Older agents omit it (hub falls back to durable input).
      peer_request_id?: string | null;
      terminal_reason?: string; stop_reason?: string;
      api_error_status?: number | string; is_error?: boolean;
      // The hub inputs (`client_message_id`) this turn took in, as the CLI
      // states it (Claude, agent >= 0.141.0). Absent = not stated.
      inputs?: string[];
    }
  // compaction (agent >= 0.36.0): the CLI replaced the conversation with a
  // summary. Charon's own transcript is untouched (it lives in SQLite, not in
  // the CLI's file), so nothing is lost — but from here on the model no longer
  // remembers what is above, which is invisible without a marker. Durable:
  // persisted as a role='event' row so it survives a refetch and keeps its
  // place in history.
  | { event: 'compaction'; session_id: string; trigger?: string; pre_tokens?: number; post_tokens?: number }
  // The CLI read these inputs (Claude, agent >= 0.142.0): their bubbles stop
  // saying they wait.
  | { event: 'inputs_taken'; session_id: string; client_message_ids: string[] }
  // A provider's own non-blocking warning (Codex deprecation/config/warning).
  // `each`: one row per occurrence (a refusal, a denial), never merged with
  // an earlier notice of the same words.
  | { event: 'provider_notice'; session_id: string; provider?: string; kind?: string; summary: string; details?: string; each?: boolean;
      // A Claude refusal answered by another model for the rest of the session.
      substitution?: { asked: string; got: string; why: string | null };
      // A Claude refusal that ended the turn: the hub writes its error card.
      declined?: import('@/lib/sessionError').DeclinedTurn }
  // The user's likely next message, after a finished turn (Claude's CLI;
  // Codex answers the `prompt_suggestion` RPC instead). Transient, §14.138.
  | { event: 'prompt_suggestion'; session_id: string; text: string }
  // session_info (agent >= 0.36.0): the CLI's init frame. `capabilities` is the
  // sanctioned feature-detection channel (CLI >= 2.1.205) — prefer it to
  // comparing version strings. `model_efforts` is per-model effort support,
  // which the hub otherwise hard-codes in three places (§14.35).
  | {
      event: 'session_info'; session_id: string;
      capabilities?: string[]; slash_commands?: string[]; tools?: string[];
      plugins?: string[]; model_efforts?: Record<string, string[]>;
      /** Claude CLI's fast-mode verdict at init (agent >= 0.137). */
      fast_mode?: { state: string; reason: string | null };
      // The account's REAL model catalog with per-model effort support, read
      // from get_server_info() at start (agent >= 0.37.0). Solves what §14.43
      // could not: a live catalog with no api key. `resolved` expands aliases
      // ('default' → 'claude-opus-5[1m]').
      models?: Array<{
        id: string; resolved?: string; label?: string; hint?: string;
        efforts?: string[]; supports_effort?: boolean;
        supports_adaptive_thinking?: boolean;
      }>;
    }
  // turn_end (agent >= 0.37.0): the Stop hook's verdict at the moment the turn
  // ended — which background tasks are STILL ALIVE, straight from the process
  // that owns them, plus the final assistant text. Replaces §14.91's
  // reconstruction of the same fact. Ordering vs `stop` is not guaranteed, so
  // the hub reconciles rather than assuming it arrives first.
  // `scheduled_tasks` (agent >= 0.113.0): the session's CronCreate /
  // ScheduleWakeup / /loop tasks, next fire computed agent-side in
  // `schedule_tz` (lib/scheduledTasks.ts). Absent ⇒ unknown, [] ⇒ none.
  | {
      event: 'turn_end'; session_id: string;
      background_tasks?: string[];
      scheduled_tasks?: WireScheduledTask[]; schedule_tz?: WireScheduleTz;
      last_assistant_message?: string;
    }
  // unprompted_turn (agent >= 0.113.0): the CLI opened a turn nobody sent and
  // no background task woke it. The hub names the scheduled task that was due
  // and persists a `scheduled_fire` row; anything else leaves no row.
  // `prompt` only when the opening stream message carried one.
  // goal_active (agent >= 0.134.0): an active /goal may be what re-opened it.
  | { event: 'unprompted_turn'; session_id: string; prompt?: string; goal_active?: boolean }
  // goal (agent >= 0.134.0, §14.119): the session's goal changed. Claude: read
  // from its transcript's goal_status records; Codex: thread/goal/*. null =
  // none (cleared, or the transcript holds none).
  | { event: 'goal'; session_id: string; goal: WireSessionGoal | null }
  // rate_limit (agent >= 0.37.0): from the SDK's RateLimitEvent. ⚠ The
  // top-level `utilization` is NULL on subscription accounts (measured); the
  // percentages ride `windows` (agent >= 0.98.0, the CLI's `unifiedWindows`):
  // utilization is a FRACTION (0-1, may exceed 1), resets_at unix seconds.
  // Absent on old agents/CLIs and custom endpoints — the poll covers those.
  | {
      event: 'rate_limit'; session_id: string;
      status?: string; window?: string; resets_at?: number;
      utilization?: number; overage_status?: string;
      windows?: Record<string, { utilization: number; resets_at: number }>;
    }
  // external_message (agent >= 0.36.0): a user turn that did NOT come from the
  // human — currently only the agent-to-agent kinds (`peer`, `coordinator`).
  // It arrives as plain-string content, which the tool-result branch drops, so
  // without this the session acts on a message nobody can see.
  // `from` (agent >= 0.44.0) is the SENDER's addressable name, pulled from the
  // `<cross-session-message from-name=…>` envelope. ⚠ These messages carry NO
  // `origin` field — the envelope inside plain string content is the only
  // signal, which is why the first implementation caught nothing.
  | {
      event: 'external_message'; session_id: string; origin: string; text: string; from?: string;
      from_provider?: AgentKind; source_session_id?: string; message_id?: string;
      conversation_id?: string; reply_to?: string; expects_reply?: boolean;
      // agent >= 0.167.0: read inside a turn someone else opened (§14.93).
      mid_turn?: boolean;
    }
  // agent >= 0.167.0, target side: request `reply_to` got its reply, the
  // session's latest answer — that row gets `peer_reply_to` (§14.93).
  | { event: 'peer_reply_sent'; session_id: string; reply_to: string; message_id?: string; to?: string }
  | {
      event: 'peer_message_status'; session_id: string; message_id: string;
      conversation_id: string; target_session_id?: string; target?: string;
      target_provider?: AgentKind; text?: string;
      status: 'accepted' | 'processing' | 'replied' | 'delivered' | 'failed' | 'timed_out';
      error?: string; reply_id?: string;
      // agent >= 0.144.0: the target's turn ended, the work it started did
      // not — the request is HELD until it does (§14.93).
      pending?: { background_tasks?: number; waiting_on?: string[]; sub_sessions_starting?: number };
    }
  // TRANSIENT (agent >= 0.144.0): a peer answer waits for this SLEEPING
  // session, which ended its turn to wait for it: the hub wakes it (§14.93).
  // With `target_session_id`: this session wrote to its own sub-session asleep.
  | { event: 'peer_wake'; session_id: string; message_id?: string; target_session_id?: string }
  // TRANSIENT (never logged): the parent's agent asks the hub to create a
  // sub-session (charon_peer `start_sub_session`). Hub-internal, never persisted.
  | {
      event: 'peer_spawn_request'; session_id: string; request_id: string; task: string;
      name?: string | null; provider?: AgentKind | null; model?: string | null;
      effort?: string | null; mode?: string | null; cwd?: string | null;
      // agent >= 0.134.0: nobody will watch the child (§14.119).
      unattended?: boolean;
      // agent >= 0.192.0: which of the provider's accounts, by number or name.
      account?: string | null;
    }
  // TRANSIENT (agent >= 0.139.0): the parent asks the hub to DELETE one of its
  // sub-sessions (charon_peer `kill_sub_session`); answered by `peer_kill_resolve`.
  | { event: 'peer_kill_request'; session_id: string; request_id: string; handle: string }
  // TRANSIENT (agent >= 0.184.0): the session's agent sets, lists, changes or
  // deletes its own reminders (charon_peer `schedule_*`, §14.142); answered by
  // `peer_schedule_resolve`.
  | { event: 'peer_schedule_request'; session_id: string; request_id: string; op: string; args?: Record<string, unknown> }
  // TRANSIENT (agent >= 0.191.0): the session's agent asks what is left of the
  // plans (charon_peer `usage_limits`); answered by `peer_usage_resolve`.
  | { event: 'peer_usage_request'; session_id: string; request_id: string }
  // turn_error (agent >= 0.36.0): typed failure off AssistantMessage.error
  // (authentication_failed, billing_error, …) — the same fact §14.65 infers by
  // regexing prose, stated.
  // `message`: the CLI's own words about it, sent in place of an answer.
  | { event: 'turn_error'; session_id: string; kind: string; message?: string }
  // `retrying` (agent >= 0.114.0): the provider retries on its own (Codex
  // "Reconnecting... n/5") — progress, not the turn's failure.
  | { event: 'error'; session_id: string; msg: string; fatal?: boolean; retrying?: boolean }
  // ── Persistent PTY shells (agent >= 0.7.0) ───────────────────────────────
  // Routed through the same `session_id` channel as Claude sessions (the
  // agent's _emit pipeline keys by that string); the value here is the
  // shell_id. `shell_id` is duplicated as an explicit field for clarity.
  // `shell_output.data` is raw terminal stream (utf-8 with errors='replace').
  // status: 'active' = idle/at-prompt, 'busy' = streaming output (drives the
  // UI's blue "thinking" tab, agent >= 0.9.0), 'exited' = bash ended.
  | { event: 'shell_status'; session_id: string; shell_id: string; status: 'active' | 'busy' | 'exited'; cols: number; rows: number; pid: number | null }
  | { event: 'shell_output'; session_id: string; shell_id: string; data: string }
  | { event: 'shell_exit'; session_id: string; shell_id: string; code: number | null }
  // shell_idle: "the shell finished what you asked" (§14.42, rules in
  // agent/charon_agent/shell_activity.py). Agent >= 0.106.0 adds `reason`
  // ('command' = returned to the prompt, 'turn' = an interactive program
  // answered), `work_seconds` and the foreground `command` name; older agents
  // send only the burst fields. TRANSIENT: not persisted in the agent's
  // durable log (no seq), delivered to shell_subscribe subscribers AND global
  // shell_watch watchers. Charon's notify consumer turns it into a push/telegram.
  | {
      event: 'shell_idle'; session_id: string; shell_id: string;
      idle_seconds: number; burst_seconds: number; burst_bytes: number;
      reason?: 'command' | 'turn'; work_seconds?: number; command?: string | null;
    }
) & AgentEventCommonFields;

// ── Names of JSON-RPC methods supported by the agent ───────────────────────
// Python source of truth: agent/charon_agent/protocol.py (METHODS set).
// The script scripts/check-protocol-sync.mjs (run before each build via
// `npm run build`) compares both lists and fails the build on drift.
// Any protocol change must touch both places.
export type AgentMethodName =
  | 'hello'
  | 'peer_spawn'
  | 'peer_spawn_resolve'
  | 'peer_interrupt'
  | 'peer_kill'
  | 'peer_kill_resolve'
  | 'peer_schedule'
  | 'peer_schedule_resolve'
  | 'peer_usage'
  | 'peer_usage_resolve'
  | 'ping'
  | 'list_sessions'
  | 'get_usage'
  | 'account_profiles'
  | 'accounts_set'
  | 'accounts_list'
  | 'accounts_merge_history'
  | 'accounts_transcript_check'
  | 'list_codex_models'
  | 'list_codex_threads'
  | 'get_codex_usage'
  // This box's session history (agent >= 0.124.0, history.py).
  | 'history_index'
  | 'history_preview'
  // Edit a session's native history (agent >= 0.162.0, history_edit.py, §14.133).
  | 'history_edit_read'
  | 'history_edit_apply'
  | 'history_edit_finish'
  // Codex ChatGPT device-code login (agent >= 0.16.0) — headless `codex
  // login`: start → {verification_url, user_code}, hub polls status. §14.61.
  | 'codex_login_start'
  | 'codex_login_status'
  | 'codex_login_cancel'
  | 'codex_login_api_key'
  | 'codex_logout'
  | 'codex_auth_status'
  | 'codex_archive_thread'
  | 'codex_unarchive_thread'
  // ── Cursor (§14.103) ───────────────────────────────────────────────────────
  // Sign-in is the SDK's browser-link PKCE flow (§14.104), driven through the
  // Node runtime bundled inside the cursor-sdk wheel: start → surface the URL →
  // poll. No code is pasted back, unlike Claude's, and it is not a device code.
  | 'cursor_login_start'
  | 'cursor_login_status'
  | 'cursor_login_cancel'
  // Authoritative sign-in verdict (the stored key must also be unexpired and
  // minted against this backend) + local sign-out.
  | 'cursor_auth_status'
  | 'cursor_logout'
  // Box-level queries answered by a short-lived bridge, so a VPS whose
  // sessions are all asleep still has a model catalog and an import list.
  | 'cursor_list_models'
  | 'cursor_list_agents'
  | 'cursor_agent_messages'
  | 'cursor_archive_agent'
  | 'cursor_unarchive_agent'
  // ── Antigravity (`agy` over ACP) ───────────────────────────────────────────
  // Sign-in: `agy acp --login` held open between start (the Google link) and
  // submit (the code its landing page shows). The rest is a short-lived agy.
  | 'antigravity_login_start'
  | 'antigravity_login_submit'
  | 'antigravity_login_cancel'
  | 'antigravity_list_models'
  | 'antigravity_list_sessions'
  | 'antigravity_session_messages'
  // The 5h/weekly quota windows: `agy usage --json`, else a hidden agy TUI's
  // status line (agy serves them to no ACP client).
  | 'antigravity_quota'
  // A whole conversation forked natively (`session/fork`) by a short-lived agy.
  | 'antigravity_fork'
  // Subdirs of a path — hub path autocomplete (agent >= 0.17.0, fsnav.py).
  // The fs route falls back to a one-shot ssh ls on older agents. NB: no
  // semicolon CHARACTER anywhere in comments inside this union —
  // check-protocol-sync.mjs slices the type body at the first one.
  | 'endpoint_probe'
  | 'list_dir'
  // Read-only file tree (agent >= 0.25.0, fsnav.py) - fs_list is ONE directory
  // per call (lazy expansion) and fs_read returns utf-8 or base64. Both are
  // contained under the session cwd.
  | 'fs_list'
  | 'fs_read'
  | 'fs_stat'
  // Claude's auto-memory of a project (agent >= 0.163.0, claude_memory.py).
  | 'claude_memory'
  | 'claude_memory_forget'
  | 'claude_memory_search'
  // File viewers (agent >= 0.108.0, filetools.py, §14.112): byte range,
  // read-only SQLite, archives (extract = a NEW sibling folder), conversions.
  | 'fs_read_range'
  | 'sqlite_schema'
  | 'sqlite_query'
  | 'archive_list'
  | 'archive_read'
  | 'archive_extract'
  | 'fs_convert'
  // Text write for the editor (agent >= 0.26.0) - atomic, sha-gated.
  | 'fs_write'
  // Explorer context menu (agent >= 0.27.0, symlink >= 0.75.0).
  | 'fs_mkdir'
  | 'fs_rename'
  | 'fs_symlink'
  | 'fs_delete'
  // Search across the tree (agent >= 0.29.0) - grep inside files, or match
  // file names. Bounded in files, matches and wall clock, and every bound it
  // hits comes back as truncated. cf. CLAUDE.md §14.84. With a stream id
  // (agent >= 0.116.0) the hits arrive first as progress events, and the
  // cancel method stops a search a newer one replaced.
  | 'fs_search'
  | 'fs_search_cancel'
  // Disk usage of one folder (agent >= 0.165.0, fsusage.py): total, largest
  // branches, files and extensions, one bounded walk. cf. CLAUDE.md §14.136.
  | 'fs_usage'
  // Token usage read from the CLIs own transcripts (agent >= 0.183.0,
  // usage_scan.py): counters only, in bounded acknowledged steps. §14.141
  | 'usage_scan'
  // Source control for the hub's git panel (agent >= 0.24.0, git.py). Scoped
  // to the repo containing a cwd, NOT to a session. No ssh fallback exists on
  // purpose - duplicating the porcelain-v2 parser hub-side is the real cost,
  // so an older agent degrades to the unsupported reason. cf. CLAUDE.md §14.76.
  // NB: no quoted words in comments here - check-protocol-sync.mjs reads every
  // quoted token in this type body as a method name.
  | 'git_status'
  // A folder OF projects is a normal cwd: one call returns every checkout at
  // or below it, since --show-toplevel only walks up (agent >= 0.29.0, §14.83).
  | 'git_workspace'
  // Branches (agent >= 0.31.0): list with drift vs upstream AND vs HEAD,
  // switch/create, fetch (what makes behind a real number), safe delete.
  // History (agent >= 0.32.0): paged log for a repo or one file, and one
  // commit's patch. Read-only.
  // Language servers hosted on the VPS (agent >= 0.33.0, lsp.py): diagnostics,
  // hover, go-to-definition and completion for the in-hub editor. §14.89
  | 'lsp_status'
  | 'lsp_open'
  | 'lsp_close'
  | 'lsp_diagnostics'
  | 'lsp_request'
  | 'lsp_apply_edit'
  | 'lsp_stop'
  | 'git_log'
  | 'git_show'
  | 'git_branches'
  | 'git_checkout'
  | 'git_fetch'
  | 'git_delete_branch'
  | 'git_diff'
  | 'git_commit'
  | 'git_push'
  | 'git_pull'
  | 'git_discard'
  | 'start_session'
  | 'resume_session'
  | 'peer_list'
  | 'peer_send'
  | 'peer_status'
  | 'peer_conversation'
  | 'peer_inbox'
  // A sub-session's state and latest activity, for its ancestors (§14.93).
  | 'peer_read'
  // Hub-hidden sessions left out of peer_list (agent >= 0.130.0, §14.118).
  | 'peer_hidden_set'
  | 'subscribe'
  | 'unsubscribe'
  | 'send_input'
  | 'interrupt'
  | 'force_stop'
  // Stop ONE background task, leaving the session running (agent >= 0.35.0).
  | 'stop_bg_task'
  | 'send_now'
  // Withdraw a waiting input no turn has read (agent >= 0.170.0, §14.125).
  | 'cancel_input'
  | 'set_permission_mode'
  | 'set_model'
  | 'set_effort'
  | 'side_question'
  | 'set_goal'
  | 'set_switch_on_flag'
  // The composer's next-prompt suggestion (Codex, agent >= 0.174.0, §14.138).
  | 'prompt_suggestion'
  // Mirror Charon's display name into the provider transcript (agent >=
  // 0.38.0). Peer routing has its own stable handle.
  | 'set_session_name'
  | 'set_session_handle'
  // Branch a transcript into a NEW session, optionally cutting at a message
  // (agent >= 0.39.0). Pure file work — the original session keeps running.
  | 'fork_session'
  | 'codex_fork_points'
  | 'compact_session'
  | 'rollback_session'
  | 'review_session'
  | 'codex_security_status'
  | 'set_codex_security'
  | 'approve_codex_denial'
  | 'codex_resources'
  | 'session_resources'
  | 'set_codex_skill'
  | 'list_background_terminals'
  | 'stop_background_terminal'
  // Append bounded Responses message items to a loaded Codex thread's durable
  // model-visible history (agent >= 0.46.0). Used by Claude -> Codex forks.
  | 'inject_history'
  // Provider-neutral context-window usage, MCP health and sub-agent/resource
  // inspection. Provider adapters retain richer native fields.
  | 'get_context_usage'
  | 'mcp_status'
  | 'mcp_toggle'
  | 'mcp_reconnect'
  | 'mcp_oauth_login'
  | 'list_subagents'
  | 'get_subagent_messages'
  // What Charon calls this session vs what the CLI calls it — so a divergence
  // is visible rather than something the UI asks you to trust (§14.93).
  | 'session_identity'
  // VPS-level: what the CLI itself calls each live session — the ADDRESSABLE
  // name another agent types, which is NOT the transcript title (§14.93).
  | 'cli_agents'
  | 'shell_list'
  | 'shell_start'
  | 'shell_input'
  | 'shell_resize'
  | 'shell_subscribe'
  | 'shell_unsubscribe'
  | 'shell_kill'
  | 'shell_watch'
  | 'shell_unwatch'
  | 'respond_permission'
  | 'respond_question'
  | 'respond_exit_plan'
  | 'sleep_session'
  | 'kill_session'
  // Hot updates (agent >= 0.127.0, §14.117): move one idle session from an
  // outdated runtime onto the current one.
  | 'migrate_session';

// Per-shell info returned by `shell_list` and `shell_start` (agent >= 0.7.0).
export type AgentShellInfo = {
  shell_id: string;
  cwd: string | null;
  name: string | null;
  created_at: number;
  cols: number;
  rows: number;
  exited: boolean;
  exit_code: number | null;
  pid: number | null;
};

// Raw envelope returned by the `get_usage` RPC (agent >= 0.14.0). `usage` is the
// verbatim api.anthropic.com/api/oauth/usage body — usagePoll.ts normalizes it
// into the client-facing AccountUsage. Never throws agent-side. See §14.58.
// `org_id` = the `anthropic-organization-id` response header (agent >= 0.22.0):
// organization metadata, not the account cache key. Absent on older agents and every
// failure envelope (429s are edge-generated and carry no org id).
// `retry_after` = seconds, straight from the `Retry-After` header (>= 0.22.0).
export type AgentUsageResult =
  | { ok: true; subscription_type?: string | null; org_id?: string | null; fetched_at: number; usage: any; account_profile?: string; account_key?: string | null }
  | { ok: false; error: string; status_code?: number; detail?: string; retry_after?: number; fetched_at: number };

export type AgentClientStatus =
  | 'idle'           // never connected
  | 'connecting'     // SSH in progress
  | 'connected'      // hello received, operational
  | 'reconnecting'   // drop detected, in backoff
  | 'closed';        // explicitly closed

// Error on the agent side: { code, message }
export class AgentRpcError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'AgentRpcError';
  }
}

// Codes aligned with protocol.py
export const ERR_SESSION_NOT_FOUND = -32000;
export const ERR_SDK_UNAVAILABLE = -32010;
