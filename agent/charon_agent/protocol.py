"""Format of line-delimited JSON-RPC messages between Charon and the agent.

Three message types:

- Request  (Charon → Agent)  : {"id": <int>, "method": str, "params": {...}}
- Response (Agent → Charon)  : {"id": <int>, "result": {...}}
                            or {"id": <int>, "error": {"code": int, "message": str}}
- Event    (Agent → Charon)  : {"event": str, "session_id": str, ...}

An Event has no "id" — that's what distinguishes it from a Response.
"""
from __future__ import annotations

from typing import Any


# ── JSON-RPC errors ──────────────────────────────────────────────────────────
class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# Codes (modeled on JSON-RPC 2.0 but extended for our case)
ERR_PARSE = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL = -32603
ERR_SESSION_NOT_FOUND = -32000
ERR_SESSION_DEAD = -32001
ERR_SDK_UNAVAILABLE = -32010


# ── Serialization helpers ────────────────────────────────────────────────────
def make_response(req_id: int, result: Any) -> dict[str, Any]:
    return {"id": req_id, "result": result}


def make_error(req_id: int | None, code: int, message: str) -> dict[str, Any]:
    payload: dict[str, Any] = {"error": {"code": code, "message": message}}
    if req_id is not None:
        payload["id"] = req_id
    return payload


def make_event(event: str, session_id: str | None, **fields: Any) -> dict[str, Any]:
    msg: dict[str, Any] = {"event": event}
    if session_id is not None:
        msg["session_id"] = session_id
    msg.update(fields)
    return msg


# ── List of methods (reference) ──────────────────────────────────────────────
METHODS = {
    "hello",
    "ping",
    "list_sessions",
    # Account usage (the `/usage` equivalent) — reads the OAuth token and GETs
    # api.anthropic.com/api/oauth/usage. Daemon-level (account-scoped), so it's
    # a meta method. Agent >= 0.14.0. See agent/charon_agent/usage.py, §14.58.
    "get_usage",
    "account_profiles",
    # Hub-owned accounts (agent >= 0.120.0, global_accounts.py, CLAUDE.md
    # section 14.115): the hub pushes short-lived credentials, lists what a box
    # holds, and migrates a legacy profile's history into the shared home.
    "accounts_set",
    "accounts_list",
    "accounts_merge_history",
    "accounts_transcript_check",
    # Codex (OpenAI) support (agent >= 0.15.0). Model catalog + account usage
    # for Codex-kind sessions. See agent/charon_agent/codex_session.py.
    "list_codex_models",
    "list_codex_threads",
    "get_codex_usage",
    # This box's session history (agent >= 0.124.0, history.py): a cached
    # index of every transcript, and one session's last exchanges.
    "history_index",
    "history_preview",
    # Edit a session's native history (agent >= 0.162.0, history_edit.py):
    # read what the model sees since the last compaction, rewrite the file
    # (or write a new session from it), then drop or restore the backup.
    "history_edit_read",
    "history_edit_apply",
    "history_edit_finish",
    # Codex ChatGPT DEVICE-CODE login (agent >= 0.16.0): headless-safe
    # `codex login` — start returns verification_url + user_code, the hub
    # polls status until the user completes on any device. codex_login.py.
    # NB: no braces in these comments — check-protocol-sync.mjs's regex
    # stops at the first closing brace inside the METHODS block.
    "codex_login_start",
    "codex_login_status",
    "codex_login_cancel",
    "codex_login_api_key",
    "codex_logout",
    "codex_auth_status",
    "codex_archive_thread",
    "cursor_login_start",
    "cursor_login_status",
    "cursor_login_cancel",
    "cursor_auth_status",
    "cursor_logout",
    "cursor_list_models",
    "cursor_list_agents",
    "cursor_agent_messages",
    "cursor_archive_agent",
    "cursor_unarchive_agent",
    "antigravity_login_start",
    "antigravity_login_submit",
    "antigravity_login_cancel",
    "antigravity_list_models",
    "antigravity_list_sessions",
    "antigravity_session_messages",
    "antigravity_quota",
    "antigravity_fork",
    "codex_unarchive_thread",
    # Filesystem navigation for the hub's path autocomplete - subdirs of a
    # given path over the persistent pipe. Agent >= 0.17.0, fsnav.py.
    "endpoint_probe",
    "list_dir",
    # Read-only file tree for the ToolPanel explorer (agent >= 0.25.0,
    # fsnav.py). fs_list is one directory at a time - lazy expansion, so a
    # node_modules never costs anything until it is opened. fs_read returns
    # utf-8 for text and base64 for binaries. Both are contained under a
    # caller-supplied root, which is the session cwd.
    "fs_list",
    "fs_read",
    # Cheap open-editor change token (agent >= 0.28.0). No content transfer.
    "fs_stat",
    # Claude's auto-memory of a project, for the Memory tab (agent >= 0.163.0,
    # claude_memory.py): its folder, notes and CLAUDE.md files; forget = delete
    # one note and its index lines.
    "claude_memory",
    "claude_memory_forget",
    # Words across the notes of one project or of all (agent >= 0.164.0).
    "claude_memory_search",
    # File viewers (agent >= 0.108.0, filetools.py, CLAUDE.md §14.112): a byte
    # range (logs, past fs_read's cap), read-only SQLite, archives (list, read
    # a member, extract into a NEW sibling folder), conversions browsers cannot
    # do (TIFF/HEIC → PNG via Pillow, Office → PDF via LibreOffice).
    "fs_read_range",
    "sqlite_schema",
    "sqlite_query",
    "archive_list",
    "archive_read",
    "archive_extract",
    "fs_convert",
    # Text write for the in-browser editor (agent >= 0.26.0). Atomic, and
    # gated on an expected sha so a save cannot silently clobber a file a
    # coding agent wrote in the meantime.
    "fs_write",
    # Explorer context menu (agent >= 0.27.0): create, rename, delete, plus
    # same-folder symlink creation (>= 0.75.0). Same containment as the reads,
    # and none of them clobbers silently.
    "fs_mkdir",
    "fs_rename",
    "fs_symlink",
    "fs_delete",
    # Search across the tree for the ToolPanel search tab (agent >= 0.29.0):
    # text inside files, or file names, with include/exclude globs. Read-only,
    # bounded in files, matches and wall clock - and it reports every bound it
    # hit, because a silently truncated search reads as an empty one.
    "fs_search",
    "fs_search_cancel",
    # Disk usage of one folder (agent >= 0.165.0, fsusage.py): its total, its
    # largest branches, files and extensions in one bounded walk - the
    # explorer's size line and its disk-usage map.
    "fs_usage",
    # Token usage read from the CLIs' own transcripts (agent >= 0.183.0,
    # usage_scan.py): one compact row per API request, counters only, in
    # bounded steps the next call acknowledges - the hub's Usage view.
    "usage_scan",
    # Source control for the hub's git panel (agent >= 0.24.0, git.py). Scoped
    # to the repo containing a path, not to a session - the hub polls
    # git_status while a session is on screen, so it rides the persistent pipe
    # instead of one ssh per poll. Writes are an allow-list: add+commit, push,
    # pull --rebase, per-file discard. No reset, no force push.
    "git_status",
    # A folder OF projects is a normal cwd (/srv, /var/www/html): one call
    # returns every checkout at or below it, since --show-toplevel only walks
    # up (agent >= 0.29.0).
    "git_workspace",
    # Branches (agent >= 0.31.0): list with drift vs upstream AND vs HEAD,
    # switch/create, fetch (what makes `behind` a real number), safe delete.
    # History (agent >= 0.32.0): paged log for a repo or one file, and one
    # commit's patch. Read-only.
    # Language servers hosted on the VPS (agent >= 0.33.0, lsp.py). Diagnostics,
    # hover, go-to-definition and completion for the in-hub editor; the server
    # runs next to the code because that is where its node_modules and its
    # venv are. cf. CLAUDE.md §14.89.
    "lsp_status",
    "lsp_open",
    "lsp_close",
    "lsp_diagnostics",
    "lsp_request",
    "lsp_apply_edit",
    "lsp_stop",
    "git_log",
    "git_show",
    "git_branches",
    "git_checkout",
    "git_fetch",
    "git_delete_branch",
    "git_diff",
    "git_commit",
    "git_push",
    "git_pull",
    "git_discard",
    "start_session",
    "resume_session",
    "peer_list",
    "peer_send",
    "peer_spawn",
    "peer_spawn_resolve",
    "peer_interrupt",
    # Delete one of YOUR sub-sessions; the hub deletes (agent >= 0.139.0).
    "peer_kill",
    "peer_kill_resolve",
    # A session's own reminders; the hub keeps them (agent >= 0.184.0, §14.142).
    "peer_schedule",
    "peer_schedule_resolve",
    # What is left of the plans a sub-session would run on; the hub polls them
    # (agent >= 0.191.0, §14.93).
    "peer_usage",
    "peer_usage_resolve",
    "peer_status",
    "peer_conversation",
    "peer_inbox",
    # A sub-session's state and latest activity, for its ancestors (§14.93).
    "peer_read",
    # Hub-hidden sessions left out of peer_list (agent >= 0.130.0, §14.118).
    "peer_hidden_set",
    "subscribe",
    "unsubscribe",
    "send_input",
    "interrupt",
    "force_stop",
    # Stop ONE background task without touching the session (agent >= 0.35.0).
    # The SDK's `stop_task` control request - unlike interrupt/force_stop it
    # targets a single task_id, so the sub-agent dies and the main agent keeps
    # working. Terminal state arrives on the normal stream as a bg_task with a
    # terminal status. Codex (agent >= 0.191.0): its sub-agents, one
    # `turn/interrupt` per thread.
    "stop_bg_task",
    # Read a waiting input NOW (Claude: interrupt `send_now` + its uuid): the
    # CLI stops the running step and takes it (agent >= 0.142.0).
    "send_now",
    # Withdraw a waiting input no turn has read (Claude: `cancel_async_message`
    # + its uuid; agent >= 0.170.0).
    "cancel_input",
    "set_permission_mode",
    "set_model",
    "set_effort",
    # A question beside the conversation (Claude `side_question` control
    # request, agent >= 0.134.0) and the session goal (Codex thread/goal/*;
    # Claude's goal is the `/goal` command), §14.119.
    "side_question",
    "set_goal",
    "set_switch_on_flag",
    # The composer's next-prompt suggestion after a finished turn (Codex
    # `thread/sample`, agent >= 0.174.0, §14.138).
    "prompt_suggestion",
    "set_session_name",
    "set_session_handle",
    "fork_session",
    "codex_fork_points",
    "compact_session",
    "rollback_session",
    "review_session",
    "codex_security_status",
    "set_codex_security",
    "approve_codex_denial",
    "codex_resources",
    "session_resources",
    "set_codex_skill",
    "list_background_terminals",
    "stop_background_terminal",
    "inject_history",
    "get_context_usage",
    "mcp_status",
    "mcp_toggle",
    "mcp_reconnect",
    "mcp_oauth_login",
    "list_subagents",
    "get_subagent_messages",
    "session_identity",
    "cli_agents",
    "respond_permission",
    "respond_question",
    "respond_exit_plan",
    "sleep_session",
    "kill_session",
    # Hot updates (agent >= 0.127.0, §14.117): move ONE idle session from an
    # outdated runtime process onto the current one. Hub-driven, idle-gated.
    "migrate_session",
    # Persistent PTY shells (agent >= 0.7.0). See agent/charon_agent/shell.py.
    # All routing through the same _emit pipeline as sessions, with shell_id
    # as the channel key (in the `session_id` JSON field for protocol reuse).
    "shell_list",
    "shell_start",
    "shell_input",
    "shell_resize",
    "shell_subscribe",
    "shell_unsubscribe",
    "shell_kill",
    # Global, output-free shell lifecycle watch (agent >= 0.8.0). Charon uses
    # it to receive shell_idle ("finished something") + shell_status/exit for
    # ALL shells without subscribing to the high-volume output byte stream.
    "shell_watch",
    "shell_unwatch",
}
