"""Antigravity backend (`kind='antigravity'`): Google's `agy` over ACP.

One `agy acp` process per Charon session (`acp_client.AcpClient`), signed in
with the session's hub account (`antigravity_runtime.account_home`).
`claude_session_id` stores agy's conversation id; a resume is `session/resume`
on it — never a fresh conversation (§14.74).

Turn model, measured against agy 1.5:
  * `session/prompt` answers when the run ends (`stopReason`, `usage`).
  * A prompt sent while one runs is STEERED into that run: the earlier
    prompt answers `end_turn` at once (no usage) and the later one carries the
    run to its end. So a turn ends only when the NEWEST open prompt answers.
  * `session/cancel` (a notification) ends the run: the prompt answers
    `cancelled`.
  * Work can resume after a prompt ended (a scheduled wake, a background
    command finishing): updates with no open prompt are an unprompted turn,
    closed when the stream goes quiet.

Human gates: `session/request_permission` (tool approvals) and
`elicitation/create` (agy's `ask_question`, a form).
"""
from __future__ import annotations

import asyncio
import json
import os
import re
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from .acp_client import AcpClient, AcpError
from . import antigravity_runtime as rt
from . import antigravity_usage

# Charon's freedom ladder → agy's session mode + who answers its tool gates.
# agy's own modes are `default` (asks before edits and commands), `accept-edits`
# and `plan`; `allow-all` is Charon answering every gate itself, the way
# Claude's `bypass` does (agy's `--dangerously-skip-permissions` is a launch
# flag, and a mode change must not need a new process).
MODES: dict[str, dict[str, Any]] = {
    "plan":         {"agy_mode": "plan",         "auto_allow": False},
    "default":      {"agy_mode": "default",      "auto_allow": False},
    "accept-edits": {"agy_mode": "accept-edits", "auto_allow": False},
    "allow-all":    {"agy_mode": "accept-edits", "auto_allow": True},
}
DEFAULT_MODE = "default"
EFFORTS = ("low", "medium", "high", "xhigh")

GATE_TIMEOUT_S = 1800.0
# An unprompted turn (no open prompt) closes after this much silence.
UNPROMPTED_QUIET_S = 6.0
TOOL_RESULT_MAX = 64_000
SNAPSHOT_MAX = 256 * 1024
PEER_SERVER = "charon_peer"

# Updates that mean the agent is WORKING. Anything else (usage, title, the
# command list, config echoes) may trail a finished run and opens nothing.
_WORK_UPDATES = {"agent_message_chunk", "agent_thought_chunk", "tool_call"}

# agy tool name → (Charon's display name, how its input reads there). The
# Claude names are what Charon's tool cards and file-activity tracking
# (§14.88) understand; the original arguments ride along untouched.
_TOOL_NAMES: dict[str, tuple[str, Callable[[dict[str, Any]], dict[str, Any]]]] = {
    "run_command": ("Bash", lambda a: {"command": a.get("CommandLine"),
                                       "description": a.get("toolSummary")}),
    "read_file": ("Read", lambda a: {"file_path": a.get("Path") or a.get("AbsolutePath")}),
    "view_file": ("Read", lambda a: {"file_path": a.get("AbsolutePath") or a.get("Path")}),
    "write_file": ("Write", lambda a: {"file_path": a.get("Path") or a.get("TargetFile"),
                                       "content": a.get("Content")}),
    "write_to_file": ("Write", lambda a: {"file_path": a.get("TargetFile") or a.get("Path"),
                                          "content": a.get("CodeContent") or a.get("Content")}),
    "replace_file_content": ("Edit", lambda a: {"file_path": a.get("TargetFile") or a.get("Path")}),
    "multi_replace_file_content": ("Edit", lambda a: {"file_path": a.get("TargetFile") or a.get("Path")}),
    "edit_file": ("Edit", lambda a: {"file_path": a.get("TargetFile") or a.get("Path")}),
    "grep_search": ("Grep", lambda a: {"pattern": a.get("Query"),
                                       "path": a.get("SearchPath") or a.get("SearchDirectory")}),
    "find_by_name": ("Glob", lambda a: {"pattern": a.get("Pattern"),
                                        "path": a.get("SearchDirectory")}),
    "list_dir": ("LS", lambda a: {"path": a.get("DirectoryPath") or a.get("Path")}),
    "search_web": ("WebSearch", lambda a: {"query": a.get("query") or a.get("Query")}),
    "read_url_content": ("WebFetch", lambda a: {"url": a.get("Url") or a.get("url")}),
    "ask_question": ("AskUserQuestion", lambda a: {"questions": [
        {"question": str(q.get("question") or ""), "header": "Antigravity",
         "multiSelect": bool(q.get("is_multi_select")),
         "options": [{"label": str(o).removeprefix("(Recommended)").strip(), "description": ""}
                     for o in q.get("options") or []]}
        for q in a.get("questions") or [] if isinstance(q, dict)]}),
    "invoke_subagent": ("Task", lambda a: {"description": a.get("Role"),
                                           "prompt": a.get("Prompt"),
                                           "subagent_type": a.get("TypeName")}),
    "start_subagent": ("Task", lambda a: {"description": a.get("Role"),
                                          "prompt": a.get("Prompt"),
                                          "subagent_type": a.get("TypeName")}),
}
# Sub-agents (`_on_child_tool`): the tools that launch one, the frise task type.
_SUBAGENT_TOOLS = {"invoke_subagent", "start_subagent", "swarm"}
SUBAGENT_TASK_TYPE = "antigravity_subagent"
MAX_CHILD_ITEMS = 2000
CHILD_RESULT_MAX = 8000
CHILD_WATCH_S = 3.0
_NATIVE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

# The steps checklist renders as Charon's plan card, not as a tool call.
_PLAN_TOOL = "update_steps"
_PLAN_STATUS = {"done": "completed", "completed": "completed",
                "in_progress": "in_progress", "pending": "pending"}


def _family_efforts(result: dict[str, Any]) -> dict[str, list[str]]:
    """Per model family, the thinking levels the account offers.

    `configOptions.model` lists FAMILIES (`gemini-4-neon`); `models.
    availableModels` lists every family×level pair (`gemini-4-neon-high`).
    A family with no suffixed pair has no thinking axis (Orchestrators)."""
    families = []
    for opt in result.get("configOptions") or []:
        if isinstance(opt, dict) and opt.get("id") == "model":
            families = [o.get("value") for o in _flat_options(opt) if isinstance(o.get("value"), str)]
    ids = [m.get("modelId") for m in ((result.get("models") or {}).get("availableModels") or [])
           if isinstance(m, dict) and isinstance(m.get("modelId"), str)]
    out: dict[str, list[str]] = {}
    for fam in families:
        out[fam] = [e for e in EFFORTS if f"{fam}-{e}" in ids]
    return out


def _flat_options(option: dict[str, Any]) -> list[dict[str, Any]]:
    """A select's choices, flattening grouped options."""
    out: list[dict[str, Any]] = []
    for entry in option.get("options") or []:
        if not isinstance(entry, dict):
            continue
        if "value" in entry:
            out.append(entry)
        elif isinstance(entry.get("options"), list):
            out.extend(e for e in entry["options"] if isinstance(e, dict) and "value" in e)
    return out


def model_catalog(result: dict[str, Any]) -> list[dict[str, Any]]:
    """`session/new`|`resume` answer → Charon's catalog rows."""
    efforts = _family_efforts(result)
    rows = []
    for opt in result.get("configOptions") or []:
        if isinstance(opt, dict) and opt.get("id") == "model":
            for o in _flat_options(opt):
                value = o.get("value")
                if isinstance(value, str) and value:
                    rows.append({"id": value, "label": str(o.get("name") or value),
                                 "efforts": efforts.get(value, [])})
    return rows


def _text_of(content: Any) -> str:
    """Plain text out of an ACP content block or a list of tool contents."""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        if content.get("type") == "text" and isinstance(content.get("text"), str):
            return content["text"]
        if content.get("type") == "content":
            return _text_of(content.get("content"))
        return ""
    if isinstance(content, list):
        return "".join(_text_of(c) for c in content)
    return ""


_COMMAND_HEADER = re.compile(
    r"\ACreated At: [^\n]*\n(?:Completed At: [^\n]*\n)?(?P<exit>Command exited with code -?\d+\.)?\s*"
    r"(?:Command output:\n)?")


def _command_output(text: str) -> str:
    """agy wraps a command's output in a timing header; the card shows the
    output (and a non-zero exit code, which the header is the only place of)."""
    m = _COMMAND_HEADER.match(text)
    if not m:
        return text
    body = text[m.end():].replace("\r\n", "\n")
    code = m.group("exit")
    if code and "code 0." not in code:
        body = f"{body.rstrip()}\n{code}".lstrip("\n")
    return body


def auto_review_reason(params: dict[str, Any]) -> Optional[str]:
    """Why agy asks (≥ 1.5.25, accept-edits/auto modes): `_meta.antigravity.
    autoReview` on the request, e.g. `{decision: "escalated", mode, trigger?}`.
    The card's reason, as Claude's carries the CLI's."""
    meta = params.get("_meta")
    review = ((meta.get("antigravity") or {}) if isinstance(meta, dict) else {}).get("autoReview")
    if not isinstance(review, dict):
        call = params.get("toolCall")
        meta = call.get("_meta") if isinstance(call, dict) else None
        review = ((meta.get("antigravity") or {}) if isinstance(meta, dict) else {}).get("autoReview")
    if not isinstance(review, dict) or review.get("decision") != "escalated":
        return None
    trigger = review.get("trigger") or review.get("triggers")
    if isinstance(trigger, list):
        trigger = next((t for t in trigger if t), None)
    words: list[str] = []
    if isinstance(trigger, str):
        words.append(trigger)
    elif isinstance(trigger, dict):
        words.extend(str(trigger[k]) for k in ("reason", "description", "message", "rule", "kind", "type")
                     if isinstance(trigger.get(k), str) and trigger[k])
    detail = ": " + " · ".join(dict.fromkeys(words)) if words else ""
    return f"Escalated by auto-review{detail}"[:500]


def _child_of(tool_call_id: str) -> Optional[str]:
    """`<child conversation id>:call_…` → the child id; None for our own tools."""
    head, sep, _ = tool_call_id.partition(":")
    return head if sep and _NATIVE_ID.fullmatch(head) else None


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _read_json(path: Path) -> Optional[dict[str, Any]]:
    try:
        if path.stat().st_size > 1_000_000:
            return None
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _inbox(directory: Path) -> list[dict[str, Any]]:
    """A conversation's delivered messages (`read.json` is read receipts)."""
    try:
        names = sorted(n for n in os.listdir(directory) if n.endswith(".json") and n != "read.json")
    except OSError:
        return []
    return [m for m in (_read_json(directory / n) for n in names[:500]) if m]


def _delivered_text(content: str) -> str:
    """The body of an inter-agent `[Message] … content=…` envelope, else the text."""
    inner = content
    start = content.find("[Message]")
    if start >= 0:
        end = content.find("</SYSTEM_MESSAGE>", start)
        inner = content[start:end if end >= 0 else None]
        marker = inner.find(" content=")
        if marker >= 0:
            return inner[marker + len(" content="):].strip()
    return re.sub(r"</?SYSTEM_MESSAGE>", "", inner).strip()


def _project_item(n: int, item: dict[str, Any]) -> list[dict[str, Any]]:
    """One child item → AgentActivity entries (lib/subagentActivity.ts)."""
    if item.get("type") == "text":
        return [{"id": f"{n}:0", "kind": "text", "at": item.get("at"), "content": item.get("content", "")}]
    name, inp = item.get("name") or "tool", item.get("input") or {}
    entry: dict[str, Any] = {"id": f"{n}:0", "kind": "tool", "at": item.get("at"), "name": name,
                             "toolId": item.get("toolId")}
    path = inp.get("file_path") or inp.get("path")
    if name == "Bash":
        entry.update(target=inp.get("description") or inp.get("command"), detail=inp.get("command"))
    elif name in ("Read", "Write", "Edit"):
        entry.update(target=path, file=path, operation="read" if name == "Read" else "write")
    elif name in ("Grep", "Glob", "LS"):
        entry.update(target=inp.get("pattern") or path, operation="search")
    elif name in ("WebFetch", "WebSearch"):
        entry.update(target=inp.get("url") or inp.get("query"))
    else:
        target = next((inp.get(k) for k in ("description", "command", "file_path", "path", "query", "url")
                       if isinstance(inp.get(k), str)), None)
        if target:
            entry["target"] = target
    out = [{k: v for k, v in entry.items() if v is not None}]
    if item.get("done"):
        out.append({"id": f"{n}:1", "kind": "tool_result", "at": item.get("finished_at"),
                    "toolId": item.get("toolId"), "content": item.get("result", ""),
                    "error": bool(item.get("error"))})
    return out


# The session log's error step (CORTEX_STEP_TYPE_ERROR_MESSAGE): its payload
# leads with the harness's rendering of the Google API error.
_ERROR_STEP_TYPE = 17
_API_ERROR = re.compile(r"Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)", re.S)
_STATUS_ERROR = re.compile(r"(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): ([^\x00-\x1f]+)")
_QUOTA_EXHAUSTED = re.compile(r"\breason:QUOTA_EXHAUSTED\b")
_RESET_STAMP = re.compile(r"\bquotaResetTimeStamp:([^\s\]]+)")
_RESET_DELAY = re.compile(r"\b(?:quotaResetDelay|retryDelay):((?:\d+(?:\.\d+)?(?:ns|us|µs|ms|h|m|s))+)(?=[\s\]])")
_RESETS_IN = re.compile(r"\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|ms|h|m|s))+)(?!\w|\.\d)")
_GO_DURATION = re.compile(r"(\d+(?:\.\d+)?)(ns|us|µs|ms|h|m|s)")
_GO_UNIT_S = {"ns": 1e-9, "us": 1e-6, "µs": 1e-6, "ms": 1e-3, "s": 1, "m": 60, "h": 3600}


def _reset_from(text: str) -> Optional[int]:
    """The quota's reset, unix seconds: a stamp, else a delay from now."""
    m = _RESET_STAMP.search(text)
    if m:
        try:
            from datetime import datetime
            return int(datetime.fromisoformat(m.group(1).replace("Z", "+00:00")).timestamp())
        except ValueError:
            pass
    m = _RESET_DELAY.search(text) or _RESETS_IN.search(text)
    if not m:
        return None
    seconds = sum(float(n) * _GO_UNIT_S[u] for n, u in _GO_DURATION.findall(m.group(1)))
    return int(time.time() + seconds) if seconds > 0 else None


def _classify_failure(text: str, reason: str) -> tuple[str, str, Optional[int]]:
    """An error step's payload (or a bare `refusal`) → (kind, message, reset)."""
    api = _API_ERROR.search(text)
    http, message, status = (api.group(1), api.group(2).strip(), api.group(3)) if api else (None, None, None)
    if api is None:
        m = _STATUS_ERROR.search(text)
        if m:
            http, message, status = m.group(2), m.group(3).strip(), m.group(1)
    if reason == "refusal" or _QUOTA_EXHAUSTED.search(text):
        return "rate_limit", "You have reached your Antigravity quota for this period.", _reset_from(text)
    if http == "429" or status == "RESOURCE_EXHAUSTED":
        return "rate_limit", message or "Antigravity is rate limited.", _reset_from(text)
    if http in ("401", "403") and status in ("UNAUTHENTICATED", "PERMISSION_DENIED") and _is_auth_text(text):
        return "authentication_failed", message or "Antigravity's Google sign-in was refused.", None
    return "turn_failed", (message or "Antigravity stopped this turn because of an error.")[:2000], None


def _is_auth_text(text: str) -> bool:
    lowered = text.lower()
    return any(s in lowered for s in (
        "authentication required", "unauthenticated", "not signed in", "sign in",
        "invalid_grant", "token has been expired or revoked", "401",
    ))


def _is_limit_text(text: str) -> bool:
    lowered = text.lower()
    return any(s in lowered for s in (
        "resource_exhausted", "quota", "rate limit", "rate_limit", "429", "too many requests",
    ))


class AntigravitySession:
    kind = "antigravity"

    def __init__(
        self,
        session_id: str,
        *,
        cwd: str,
        name: str | None,
        permission_mode: str,
        claude_session_id: str | None,
        emit: Callable[[dict[str, Any]], None],
        on_state_change: Callable[[], Any],
        model: str | None = None,
        fallback_model: str | None = None,
        effort: str | None = None,
        handle: str | None = None,
        peer_mcp: dict[str, Any] | None = None,
        session_config: dict[str, Any] | None = None,
    ) -> None:
        self.session_id = session_id
        self.cwd = cwd
        self.name = name
        self.handle = handle
        self.permission_mode = permission_mode if permission_mode in MODES else DEFAULT_MODE
        # agy's conversation id, in the column every backend shares (§14.59).
        self.claude_session_id = claude_session_id
        self.model = model or None
        self.fallback_model = None
        self.effort = effort if effort in EFFORTS else None
        self.status = "starting"
        self.session_config = dict(session_config or {})
        self._peer_mcp = peer_mcp
        self._emit_to_server = emit
        self._on_state_change = on_state_change

        # `_client` is the live ACP peer (the name the shared driver resets).
        self._client: Optional[AcpClient] = None
        self._main_task: Optional[asyncio.Task] = None
        self._stdin_queue: asyncio.Queue = asyncio.Queue()
        self._error_msg: Optional[str] = None
        self._stopped = asyncio.Event()
        self._ready_evt = asyncio.Event()
        self._session_id_emitted = False
        # Claude-only surfaces the shared rewind path resets by name.
        self._client_ctx: Any = None
        self._cli_title_value: Optional[str] = None

        self._config: dict[str, dict[str, Any]] = {}
        self._catalog: list[dict[str, Any]] = []
        self._slash_commands: list[str] = []
        self._effective_model: Optional[str] = None
        self._config_dirty = True
        self._announcing = False
        self._context: tuple[Optional[int], Optional[int]] = (None, None)
        self._closing = False

        # Turn bookkeeping. `_latest_prompt` is the prompt whose answer ends
        # the turn; earlier ones were steered into it.
        self._prompt_seq = 0
        self._latest_prompt = 0
        self._open_prompts: set[int] = set()
        self._turn_open = False
        self._unprompted = False
        self._quiet_task: Optional[asyncio.Task] = None
        self._last_update_at = 0.0
        self._turn_started_at = 0.0
        self._turn_inputs: list[str] = []
        self._deferred: list[dict[str, Any]] = []
        self._active_peer_request_id: Optional[str] = None
        self._plan_id: Optional[str] = None

        self._tools: dict[str, dict[str, Any]] = {}
        self._gates: dict[str, dict[str, Any]] = {}
        # Sub-agents (`_on_child_tool`): live children by conversation id,
        # launches not yet matched to one, the inbox watcher.
        self._home: Optional[Path] = None
        self._children: dict[str, dict[str, Any]] = {}
        self._launches: list[dict[str, Any]] = []
        self._child_watch: Optional[asyncio.Task] = None
        self._turn_step_start = -1
        self._turn_request_start: Optional[int] = None
        self._turn_usages: list[dict[str, Any]] = []  # `turnUsage` frames of the open turn
        self._compacting = False

    # ── plumbing ────────────────────────────────────────────────────────────

    def _emit(self, event: str, **fields: Any) -> None:
        msg = {"event": event, "session_id": self.session_id}
        msg.update(fields)
        if self._active_peer_request_id:
            msg["_peer_request_id"] = self._active_peer_request_id
        try:
            self._emit_to_server(msg)
        except Exception:
            traceback.print_exc()

    async def _save_state(self) -> None:
        try:
            res = self._on_state_change()
            if asyncio.iscoroutine(res):
                await res
        except Exception:
            pass

    def _set_status(self, status: str) -> None:
        self.status = status
        self._emit("status", status=status)

    def _mode(self) -> dict[str, Any]:
        return MODES.get(self.permission_mode, MODES[DEFAULT_MODE])

    def _mcp_servers(self) -> list[dict[str, Any]]:
        """Charon's peer bus, passed per session (never written into the
        human's ~/.gemini MCP config)."""
        peer = self._peer_mcp or {}
        command = peer.get("command")
        if not command:
            return []
        env = peer.get("env") if isinstance(peer.get("env"), dict) else {}
        return [{
            "name": PEER_SERVER,
            "command": str(command),
            "args": [str(a) for a in (peer.get("args") or [])],
            "env": [{"name": str(k), "value": str(v)} for k, v in env.items()],
        }]

    # ── lifecycle ───────────────────────────────────────────────────────────

    async def start(self) -> None:
        if self._main_task is not None:
            return
        ok, why = rt.availability()
        if not ok:
            self.status = "error"
            self._error_msg = why
            self._emit("error", msg=why, fatal=True)
            self._emit("status", status="error")
            await self._save_state()
            return
        self._closing = False
        self._main_task = asyncio.create_task(self._run_loop(), name=f"antigravity-{self.session_id}")

    async def _run_loop(self) -> None:
        home = rt.account_home(self.session_config.get("accountProfile"))
        self._home = home
        if home is None:
            await self._fail("not signed in to Antigravity on this VPS — sign in to a Google "
                             "account in Charon's Accounts", auth=True)
            return
        try:
            self._client = AcpClient(
                rt.acp_argv(home), env=rt.process_env(home), cwd=self.cwd,
                on_request=self._on_request, on_notification=self._on_notification,
                on_exit=self._on_exit,
            )
            await self._client.start()
            await self._client.request("initialize", rt.INITIALIZE_PARAMS, timeout=90.0)
            try:
                await self._client.request("authenticate", {"methodId": "oauth-personal"}, timeout=90.0)
            except AcpError as e:
                # agy's own text points at a terminal login; in Charon the
                # account is signed in again from Accounts.
                await self._fail("Google refused this Antigravity account's sign-in (expired or revoked) "
                                 f"— sign in again in Accounts. ({str(e)[:200]})", auth=True)
                return
            servers = self._mcp_servers()
            params: dict[str, Any] = {"cwd": self.cwd, "mcpServers": servers}
            if servers:
                # agy ≥ 1.5.26 loads a client's MCP servers lazily, behind a
                # generic `call_mcp_tool` that asks a permission per call: keep
                # the peer bus a direct tool (`mcp_charon_peer_*`). Older agy
                # ignores the key.
                params["_meta"] = {"antigravity": {"eagerMcpServers": [PEER_SERVER]}}
            if self.claude_session_id:
                result = await self._client.request(
                    "session/resume", {"sessionId": self.claude_session_id, **params}, timeout=120.0)
            else:
                result = await self._client.request("session/new", params, timeout=120.0)
                native = (result or {}).get("sessionId")
                if not isinstance(native, str) or not native:
                    raise AcpError(None, "session/new returned no session id")
                self.claude_session_id = native
                if not self._session_id_emitted:
                    self._emit("session_id", claude_session_id=native)
                    self._session_id_emitted = True
            self._take_config(result or {})
            self._catalog = model_catalog(result or {})
            await self._sync_config()
        except AcpError as e:
            text = str(e)
            await self._fail(f"could not start Antigravity: {text}",
                             auth=e.code == -32000 or _is_auth_text(text))
            return
        except Exception as e:
            await self._fail(f"could not start Antigravity: {type(e).__name__}: {e}")
            return

        self._announcing = True
        self._take_config({})
        self._announcing = False
        self._announce_info()
        self._set_status("active")
        self._ready_evt.set()
        self._emit("ready")
        await self._save_state()

        while True:
            item = await self._stdin_queue.get()
            if item is None:
                break
            try:
                await self._submit(item)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self._emit("error", msg=f"{type(e).__name__}: {e}", fatal=False)
                self._end_turn(subtype="error")

    async def _fail(self, msg: str, *, auth: bool = False) -> None:
        self._ready_evt.set()
        self.status = "error"
        self._error_msg = msg
        self._emit("error", msg=msg, fatal=True, **({"kind": "authentication"} if auth else {}))
        if auth:
            self._emit("turn_error", kind="authentication_failed")
        self._emit("status", status="error")
        await self._save_state()
        await self._close_client()

    def _on_exit(self, code: Optional[int], detail: str) -> None:
        """The agy process died under us (not a stop we asked for)."""
        if self._closing:
            return
        self._cancel_gates("cancelled")
        self._stop_children()
        msg = f"the Antigravity process exited (code {code})" + (f": {detail}" if detail else "")
        self._error_msg = msg
        if self._turn_open:
            self._emit("error", msg=msg, fatal=False)
            self._end_turn(subtype="error")
        self._client = None
        self._main_task = None
        self._stdin_queue.put_nowait(None)  # release the run loop
        self.status = "sleeping"
        self._emit("status", status="sleeping")
        asyncio.ensure_future(self._save_state())

    async def _close_client(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            self._closing = True
            try:
                await client.close()
            except Exception:
                pass

    async def stop(self, *, mark: str = "sleeping") -> None:
        self._closing = True
        self._cancel_gates("cancelled")
        self._stop_children()
        if self._turn_open:
            self._end_turn(subtype="cancelled")
        self.status = mark
        self._emit("status", status=mark)
        self._stopped.set()
        await self._stdin_queue.put(None)
        task = self._main_task
        self._main_task = None
        await self._close_client()
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=10.0)
            except Exception:
                task.cancel()
        await self._save_state()

    async def force_stop(self) -> None:
        self._closing = True
        self._cancel_gates("cancelled")
        self._stop_children()
        if self._turn_open:
            self._end_turn(subtype="cancelled")
        self.status = "sleeping"
        self._emit("status", status="sleeping")
        self._stopped.set()
        task = self._main_task
        self._main_task = None
        if task is not None:
            task.cancel()
        await self._close_client()
        await self._save_state()

    # ── configuration ───────────────────────────────────────────────────────

    def _take_config(self, result: dict[str, Any]) -> None:
        options = result.get("configOptions")
        if isinstance(options, list):
            self._config = {o["id"]: o for o in options if isinstance(o, dict) and isinstance(o.get("id"), str)}
        current = (self._config.get("model") or {}).get("currentValue")
        if not self._ready_evt.is_set() and not self._announcing:
            return  # start-up: announced once the session's own model is set
        if isinstance(current, str) and current and current != self._effective_model:
            # Emitted on CHANGE only (§6): earlier text is never relabelled.
            self._effective_model = current
            self._emit("effective_model", model=current)

    def _option_values(self, option_id: str) -> list[str]:
        opt = self._config.get(option_id)
        if not isinstance(opt, dict):
            return []
        return [o["value"] for o in _flat_options(opt) if isinstance(o.get("value"), str)]

    async def _set_option(self, option_id: str, value: str) -> bool:
        if self._client is None or not self.claude_session_id:
            return False
        current = (self._config.get(option_id) or {}).get("currentValue")
        if current == value:
            return True
        try:
            result = await self._client.request("session/set_config_option", {
                "sessionId": self.claude_session_id, "configId": option_id, "value": value,
            }, timeout=30.0)
        except AcpError as e:
            self._emit("error", msg=f"Antigravity refused {option_id}={value}: {e}", fatal=False)
            return False
        self._take_config(result or {})
        return True

    async def _sync_config(self) -> None:
        """Bring agy's session in line with Charon's mode/model/effort. Runs
        between turns only: a change mid-run waits for the next prompt."""
        self._config_dirty = False
        mode = self._mode()["agy_mode"]
        if mode in self._option_values("mode"):
            await self._set_option("mode", mode)
        if self.model and self.model in self._option_values("model"):
            await self._set_option("model", self.model)
        elif self.model:
            self._emit("provider_notice", provider="antigravity", kind="model",
                       summary=f"{self.model} is not offered by this account; "
                               f"using {self._effective_model or 'the default model'}")
        if self.effort and self.effort in self._option_values("thought_level"):
            await self._set_option("thought_level", self.effort)

    def _announce_info(self) -> None:
        info: dict[str, Any] = {}
        if self._catalog:
            info["models"] = self._catalog
            info["model_efforts"] = {m["id"]: m["efforts"] for m in self._catalog}
        if self._slash_commands:
            info["slash_commands"] = list(self._slash_commands)
        if info:
            self._emit("session_info", **info)

    async def set_permission_mode(self, mode: str) -> None:
        self.permission_mode = mode if mode in MODES else DEFAULT_MODE
        await self._config_changed()
        self._emit("mode_changed", mode=self.permission_mode, applied_at_next_start=False)
        await self._save_state()

    async def set_model(self, model: str | None, fallback_model: str | None = None) -> None:
        self.model = model or None
        await self._config_changed()
        self._emit("model_changed", model=self.model, fallback_model=None,
                   applied_at_next_start=False)
        await self._save_state()

    async def set_effort(self, effort: str | None) -> None:
        self.effort = effort if effort in EFFORTS else None
        await self._config_changed()
        self._emit("effort_changed", effort=self.effort, applied_at_next_start=False)
        await self._save_state()

    async def _config_changed(self) -> None:
        self._config_dirty = True
        if not self._turn_open and self._client is not None and self._ready_evt.is_set():
            await self._sync_config()

    async def apply_session_config(self, config: dict[str, Any] | None) -> dict[str, Any]:
        self.session_config = dict(config or {})
        await self._save_state()
        # The account is a launch input (its GEMINI_HOME): it applies at the
        # next start; everything else here is read per turn.
        return {"ok": True, "applied_at_next_start": True}

    # ── turns ───────────────────────────────────────────────────────────────

    async def send_input(self, content: str, *, peer_request_id: str | None = None,
                         client_message_id: str | None = None) -> dict[str, Any]:
        """→ `tracked`: `inputs_taken` names the input when agy has it, which
        is the moment it is sent (a running turn takes it at once)."""
        if self.status not in ("active", "thinking", "starting"):
            raise RuntimeError(f"session {self.session_id} not running (status={self.status})")
        cmid = client_message_id if isinstance(client_message_id, str) and client_message_id else None
        await self._stdin_queue.put({"content": content, "peer_request_id": peer_request_id,
                                     "client_message_id": cmid})
        return {"tracked": cmid is not None}

    async def _submit(self, item: dict[str, Any]) -> None:
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("session not running")
        peer = item.get("peer_request_id")
        if self._turn_open:
            # A run a peer request owns answers that peer alone (§14.93), and
            # a peer request never shares a human's run: either waits for the
            # end of this turn instead of being steered in.
            if peer or self._active_peer_request_id:
                self._deferred.append(item)
                return
            if self._unprompted:
                # A human answering a run nobody prompted: from here on that
                # run is this prompt's turn, ended by its answer.
                self._unprompted = False
                self._cancel_quiet()
        else:
            if self._config_dirty:
                await self._sync_config()
            self._open_turn(peer_request_id=peer)
        if str(item.get("content") or "").strip() == "/compact" and not self._compacting:
            # agy's own command: Charon shows it like Claude's (marker + state).
            self._compacting = True
            self._emit("compacting", active=True)
        cmid = item.get("client_message_id")
        if isinstance(cmid, str) and cmid:
            self._turn_inputs.append(cmid)
            self._emit("inputs_taken", client_message_ids=[cmid])
        self._prompt_seq += 1
        seq = self._latest_prompt = self._prompt_seq
        self._open_prompts.add(seq)
        asyncio.create_task(self._run_prompt(seq, str(item.get("content") or "")),
                            name=f"antigravity-prompt-{self.session_id}-{seq}")

    def _open_turn(self, *, peer_request_id: Optional[str] = None, unprompted: bool = False) -> None:
        # Where this turn's steps start in the session log (`_turn_failure`).
        self._turn_step_start = self._last_step_index()
        self._turn_request_start = antigravity_usage.last_request(self._conversation_db())
        self._turn_usages = []
        self._cancel_quiet()
        self._turn_open = True
        self._unprompted = unprompted
        self._turn_inputs = []
        self._tools.clear()
        self._plan_id = None
        self._active_peer_request_id = peer_request_id
        self._turn_started_at = time.monotonic()
        self._last_update_at = time.monotonic()
        if unprompted:
            self._emit("unprompted_turn")
        self._set_status("thinking")

    async def _run_prompt(self, seq: int, text: str) -> None:
        client = self._client
        result: Any = None
        error: Optional[AcpError] = None
        try:
            if client is None:
                raise AcpError(None, "session not running")
            result = await client.request("session/prompt", {
                "sessionId": self.claude_session_id,
                "prompt": [{"type": "text", "text": text}],
            }, timeout=None)
        except AcpError as e:
            error = e
        except asyncio.CancelledError:
            return
        except Exception as e:
            error = AcpError(None, f"{type(e).__name__}: {e}")
        finally:
            self._open_prompts.discard(seq)
        if seq != self._latest_prompt or not self._turn_open or self._unprompted:
            # Steered into a later prompt, whose answer ends the turn.
            return
        if self._closing:
            return
        if error is not None:
            detail = str(error)
            self._emit("error", msg=f"Antigravity: {detail}", fatal=False)
            kind = ("authentication_failed" if error.code == -32000 or _is_auth_text(detail)
                    else "rate_limit" if _is_limit_text(detail) else "turn_failed")
            self._emit("turn_error", kind=kind)
            self._end_turn(subtype="error")
            return
        result = result if isinstance(result, dict) else {}
        usage = result.get("usage") if isinstance(result.get("usage"), dict) else None
        if usage:
            await self._emit_usage(usage)
        reason = str(result.get("stopReason") or "end_turn")
        if reason == "cancelled":
            self._end_turn(subtype="cancelled")
            return
        # agy reports a failed API call (quota, 5xx, 429) as a chat message and
        # `end_turn`; the proof is the error step its session log ends the
        # turn with. A `refusal` is how it maps an exhausted quota.
        failure = await self._turn_failure(reason)
        if failure is None:
            self._end_turn(stop_reason=reason)
            return
        kind, message, reset_at = failure
        if reset_at is not None:
            self._emit("rate_limit", status="rejected", resets_at=reset_at)
        self._emit("error", msg=message, fatal=False)
        self._emit("turn_error", kind=kind)
        self._end_turn(subtype="error", stop_reason=reason)

    def _conversation_db(self) -> Optional[Path]:
        if self._home is None or not self.claude_session_id or not _NATIVE_ID.fullmatch(self.claude_session_id):
            return None
        return self._home / rt.APP_DIR / "conversations" / f"{self.claude_session_id}.db"

    def _read_steps(self, query: str, args: tuple) -> Any:
        """One read-only query on the session's log; None when unreadable."""
        path = self._conversation_db()
        if path is None or not path.is_file():
            return None
        try:
            db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=0.2)
        except sqlite3.Error:
            return None
        try:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").fetchone() is None:
                return None
            return db.execute(query, args).fetchone()
        except sqlite3.Error:
            return None
        finally:
            db.close()

    def _last_step_index(self) -> int:
        row = self._read_steps("SELECT max(idx) FROM steps", ())
        return row[0] if row and isinstance(row[0], int) else -1

    async def _turn_failure(self, reason: str) -> Optional[tuple[str, str, Optional[int]]]:
        """(turn_error kind, message, reset unix s) when this turn failed."""
        row = await asyncio.to_thread(
            self._read_steps,
            "SELECT step_type, substr(step_payload, 1, 16384) FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1",
            (self._turn_step_start,))
        text = ""
        if row and row[0] == _ERROR_STEP_TYPE and isinstance(row[1], (bytes, bytearray, str)):
            text = row[1].decode("utf-8", "replace") if not isinstance(row[1], str) else row[1]
        elif reason != "refusal":
            return None
        return _classify_failure(text, reason)

    async def _emit_usage(self, usage: dict[str, Any]) -> None:
        def num(key: str) -> int:
            v = usage.get(key)
            return int(v) if isinstance(v, (int, float)) else 0
        # agy reports uncached input apart from cache reads, and counts its
        # thoughts inside the output (input + cached + output = total).
        payload: dict[str, Any] = {
            "input_tokens": num("inputTokens"),
            "output_tokens": num("outputTokens"),
            "cache_read_tokens": num("cachedReadTokens"),
            "cache_write_tokens": num("cachedWriteTokens"),
            "final": True,
        }
        if self._turn_started_at:
            payload["duration_ms"] = int((time.monotonic() - self._turn_started_at) * 1000)
        turn_cache = antigravity_usage.from_turn_usage(
            self._turn_usages, model=self._effective_model or "",
            reported_input=payload["input_tokens"], reported_read=payload["cache_read_tokens"],
            reported_output=payload["output_tokens"])
        if turn_cache is None:  # agy < 1.6, or frames that do not add up: its log
            turn_cache = await asyncio.to_thread(
                antigravity_usage.turn_cache, self._conversation_db(), self._turn_request_start,
                reported_input=payload["input_tokens"], reported_read=payload["cache_read_tokens"])
        if turn_cache:
            payload["turn_cache"] = turn_cache
        self._emit("usage", **payload)

    def _end_turn(self, *, subtype: Optional[str] = None, stop_reason: Optional[str] = None) -> None:
        if not self._turn_open:
            return
        if self._compacting:
            self._compacting = False
            if subtype is None:
                self._emit("compaction", trigger="manual")
            self._emit("compacting", active=False)
        self._cancel_quiet()
        self._turn_open = False
        self._unprompted = False
        # Tools still marked running never got their result (a cancel, a
        # dead process): close their cards rather than leave them spinning.
        for tid, tool in list(self._tools.items()):
            if tool.get("emitted") and not tool.get("done"):
                tool["done"] = True
                self._emit("tool_result", tool_use_id=tid, content="(interrupted)", is_error=True)
        fields: dict[str, Any] = {"inputs": list(self._turn_inputs)}
        if subtype:
            fields["subtype"] = subtype
        if stop_reason:
            fields["stop_reason"] = stop_reason
        self._turn_inputs = []
        self._emit("stop", **fields)
        self._active_peer_request_id = None
        if self.status == "thinking":
            self._set_status("active")
        if self._deferred and not self._closing:
            pending, self._deferred = self._deferred, []
            for item in pending:
                self._stdin_queue.put_nowait(item)

    # ── unprompted turns ────────────────────────────────────────────────────

    def _cancel_quiet(self) -> None:
        if self._quiet_task is not None and not self._quiet_task.done():
            self._quiet_task.cancel()
        self._quiet_task = None

    def _arm_quiet(self) -> None:
        if not self._unprompted:
            return
        self._cancel_quiet()
        self._quiet_task = asyncio.ensure_future(self._quiet_close())

    async def _quiet_close(self) -> None:
        try:
            while True:
                await asyncio.sleep(UNPROMPTED_QUIET_S)
                if not self._unprompted or not self._turn_open:
                    return
                if self._gates or any(t.get("emitted") and not t.get("done") for t in self._tools.values()):
                    continue  # a card waits on the human, or a tool still runs
                if time.monotonic() - self._last_update_at >= UNPROMPTED_QUIET_S:
                    self._end_turn()
                    return
        except asyncio.CancelledError:
            return

    # ── ACP: notifications ──────────────────────────────────────────────────

    def _on_notification(self, method: str, params: Any) -> None:
        if method != "session/update" or not isinstance(params, dict):
            return
        update = params.get("update")
        if not isinstance(update, dict):
            return
        kind = update.get("sessionUpdate")
        # A sub-agent's tools are background work: they open no turn.
        own = not (kind in ("tool_call", "tool_call_update")
                   and _child_of(str(update.get("toolCallId") or "")) is not None)
        if own and kind in _WORK_UPDATES and not self._turn_open and self._ready_evt.is_set() and not self._closing:
            self._open_turn(unprompted=True)
        if self._turn_open:
            self._last_update_at = time.monotonic()
        try:
            if kind == "agent_message_chunk":
                text = _text_of(update.get("content"))
                if text:
                    # agy ≥ 1.5.28 names the step (`step-3`): the hub keeps it
                    # on the answer row as the native fork anchor (§14.94).
                    mid = update.get("messageId")
                    self._emit("assistant_text", delta=text,
                               **({"uuid": mid} if isinstance(mid, str) and mid else {}))
            elif kind == "agent_thought_chunk":
                text = _text_of(update.get("content"))
                if text:
                    self._emit("thinking", text=text)
            elif kind in ("tool_call", "tool_call_update"):
                self._on_tool(update)
            elif kind == "usage_update":
                used, size = update.get("used"), update.get("size")
                self._context = (used if isinstance(used, int) else None,
                                 size if isinstance(size, int) else None)
                meta = update.get("_meta")
                frame = ((meta.get("antigravity") or {}).get("turnUsage")
                         if isinstance(meta, dict) and isinstance(meta.get("antigravity"), dict) else None)
                if isinstance(frame, dict) and self._turn_open:
                    self._turn_usages.append(frame)
            elif kind == "config_option_update":
                self._take_config({"configOptions": update.get("configOptions")})
            elif kind == "available_commands_update":
                names = [str(c.get("name")) for c in update.get("availableCommands") or []
                         if isinstance(c, dict) and c.get("name")]
                if names != self._slash_commands:
                    self._slash_commands = names
                    self._emit("session_info", slash_commands=list(names))
            elif kind == "plan":
                self._emit_plan([{"title": e.get("content"), "status": e.get("status")}
                                 for e in update.get("entries") or [] if isinstance(e, dict)])
        except Exception:
            traceback.print_exc()
        self._arm_quiet()

    def _emit_plan(self, steps: list[dict[str, Any]]) -> None:
        if self._plan_id is None:
            self._plan_id = f"agy-{uuid.uuid4().hex[:12]}"
        self._emit("plan_update", id=self._plan_id, steps=[
            {"step": str(s.get("title") or ""),
             "status": _PLAN_STATUS.get(str(s.get("status") or "pending"), "pending")}
            for s in steps
        ])

    def _display(self, update: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        raw_name = str(update.get("name") or "")
        args = update.get("args") if isinstance(update.get("args"), dict) else (
            update.get("rawInput") if isinstance(update.get("rawInput"), dict) else {})
        if raw_name in _TOOL_NAMES:
            label, shape = _TOOL_NAMES[raw_name]
            mapped = {k: v for k, v in shape(args).items() if v is not None}
            return label, {**args, **mapped}
        prefix = f"mcp_{PEER_SERVER}_"
        if raw_name.startswith(prefix):
            return f"mcp__{PEER_SERVER}__{raw_name[len(prefix):]}", dict(args)
        # The lazy form, should agy ever ignore `eagerMcpServers`.
        if raw_name == "call_mcp_tool" and args.get("ServerName") == PEER_SERVER \
                and isinstance(args.get("ToolName"), str) and args["ToolName"]:
            inner = args.get("Arguments")
            return f"mcp__{PEER_SERVER}__{args['ToolName']}", dict(inner) if isinstance(inner, dict) else {}
        return raw_name or str(update.get("title") or "tool"), dict(args)

    def _on_tool(self, update: dict[str, Any]) -> None:
        tid = str(update.get("toolCallId") or "")
        if not tid:
            return
        child = _child_of(tid)
        if child is not None:
            self._on_child_tool(child, tid, update)
            return
        tool = self._tools.setdefault(tid, {})
        for key in ("name", "args", "rawInput", "kind", "title", "locations"):
            if update.get(key) is not None:
                tool[key] = update[key]
        status = str(update.get("status") or "")
        if tool.get("name") == _PLAN_TOOL:
            steps = (tool.get("args") or {}).get("steps") if isinstance(tool.get("args"), dict) else None
            if isinstance(steps, list) and status in ("in_progress", "pending") and not tool.get("planned"):
                tool["planned"] = True
                self._emit_plan([s for s in steps if isinstance(s, dict)])
            return
        if not tool.get("emitted"):
            tool["emitted"] = True
            name, inp = self._display(tool)
            tool["display"] = name
            self._emit("tool_use", id=tid, name=name, input=inp)
            if tool.get("name") in _SUBAGENT_TOOLS:
                args = tool.get("args") if isinstance(tool.get("args"), dict) else {}
                self._launches.append({"tool_id": tid, "role": str(args.get("Role") or ""),
                                       "prompt": str(args.get("Prompt") or "")})
        if status not in ("completed", "failed") or tool.get("done"):
            return
        tool["done"] = True
        text, failed = self._tool_output(tid, update, status)
        self._emit("tool_result", tool_use_id=tid, content=text, is_error=failed)

    def _tool_output(self, tid: str, update: dict[str, Any], status: str) -> tuple[str, bool]:
        """A finished tool's result text (and its edit snapshots)."""
        diffs = [c for c in update.get("content") or []
                 if isinstance(c, dict) and c.get("type") == "diff" and isinstance(c.get("path"), str)]
        for d in diffs:
            self._emit_snapshots(tid, d)
        raw = update.get("rawOutput")
        has_output = isinstance(raw, dict) and isinstance(raw.get("output"), str)
        text = ""
        if has_output:
            text = _command_output(raw["output"])
        elif isinstance(raw, str):
            text = raw
        if not text:
            text = _text_of(update.get("content"))
        if not text and diffs:
            text = "\n".join(f"edited {d['path']}" for d in diffs)
        if not text and status == "failed":
            text = "(stopped)"
        if not text and not has_output and isinstance(raw, (dict, list)) and raw:
            try:
                text = json.dumps(raw, ensure_ascii=False)
            except Exception:
                text = str(raw)
        if len(text) > TOOL_RESULT_MAX:
            text = text[-TOOL_RESULT_MAX:]
        failed = status == "failed" or (isinstance(raw, dict) and isinstance(raw.get("exit_code"), int)
                                         and raw["exit_code"] != 0)
        return text, bool(failed)

    # ── sub-agents (`invoke_subagent`) ──────────────────────────────────────
    #
    # A child's tool calls reach the parent's stream with the child's
    # conversation id as prefix (`<child>:call_…`). They go to the child's
    # background task (Charon's frise) instead of the transcript. agy reports no
    # end: a child is done once its message or idle notice is in the parent's
    # inbox (`brain/<root>/.system_generated/messages/`), or its record says it
    # was killed — watched while one runs.

    def _on_child_tool(self, child: str, tid: str, update: dict[str, Any]) -> None:
        c = self._children.get(child) or self._register_child(child)
        tool = c["tools"].setdefault(tid, {})
        for key in ("name", "args", "rawInput", "kind", "title", "locations"):
            if update.get(key) is not None:
                tool[key] = update[key]
        status = str(update.get("status") or "")
        if tool.get("name") == _PLAN_TOOL:
            return
        if "item" not in tool:
            name, inp = self._display(tool)
            item = {"type": "tool", "toolId": tid, "name": name, "input": inp,
                    "at": _iso_now(), "done": False}
            tool["item"] = item
            c["items"].append(item)
            del c["items"][:-MAX_CHILD_ITEMS]
            c["tool_uses"] += 1
            self._emit("bg_task_progress", task_id=child, description=c["description"],
                       last_tool_name=name, usage={"tool_uses": c["tool_uses"]})
        if status in ("completed", "failed") and not tool["item"]["done"]:
            text, failed = self._tool_output(tid, update, status)
            tool["item"].update(done=True, result=text[-CHILD_RESULT_MAX:], error=failed,
                                finished_at=_iso_now())

    def _register_child(self, child: str) -> dict[str, Any]:
        record = self._child_record(child) or {}
        role = str(((record.get("subagentDescriptor") or {}).get("role")) or "")
        launch_id = self._child_launch_id(child)
        launch = next((l for l in self._launches if l["tool_id"] == launch_id), None) or (
            self._launches[0] if self._launches else None)
        if launch is not None:
            self._launches.remove(launch)
        description = (role or (launch or {}).get("role") or (launch or {}).get("prompt", "")[:80]
                       or "Antigravity sub-agent")
        c = {"id": child, "description": description, "prompt": (launch or {}).get("prompt", ""),
             "tool_use_id": (launch or {}).get("tool_id"), "items": [], "tools": {}, "tool_uses": 0,
             "running": True, "status": "running", "started_at": _iso_now()}
        self._children[child] = c
        self._emit("bg_task", kind="started", task_id=child, description=description,
                   task_type=SUBAGENT_TASK_TYPE,
                   **({"tool_use_id": c["tool_use_id"]} if c["tool_use_id"] else {}))
        if self._child_watch is None or self._child_watch.done():
            self._child_watch = asyncio.ensure_future(self._watch_children())
        return c

    def _system_dir(self, conversation: str) -> Optional[Path]:
        if self._home is None or not _NATIVE_ID.fullmatch(conversation):
            return None
        return self._home / rt.APP_DIR / "brain" / conversation / ".system_generated"

    def _child_record(self, child: str) -> Optional[dict[str, Any]]:
        base = self._system_dir(self.claude_session_id or "")
        return _read_json(base / "subagents" / f"{child}.json") if base else None

    def _child_launch_id(self, child: str) -> Optional[str]:
        """The parent's tool call that launched `child`, from the child's inbox."""
        base = self._system_dir(child)
        for msg in _inbox(base / "messages") if base else []:
            call = (((msg.get("sourceMetadata") or {}).get("tool") or {}).get("toolCall") or {})
            if msg.get("sender") == self.claude_session_id and isinstance(call.get("id"), str):
                return call["id"]
        return None

    async def _watch_children(self) -> None:
        try:
            while not self._closing and any(c["running"] for c in self._children.values()):
                await asyncio.sleep(CHILD_WATCH_S)
                base = self._system_dir(self.claude_session_id or "")
                if base is None:
                    continue
                for msg in await asyncio.to_thread(_inbox, base / "messages"):
                    sender = msg.get("sender")
                    child = ((msg.get("sourceMetadata") or {}).get("conversationId")
                             if sender == "system" else sender)
                    c = self._children.get(child) if isinstance(child, str) else None
                    if c is not None and c["running"]:
                        body = _delivered_text(str(msg.get("content") or ""))
                        self._finish_child(c, "completed", body or ("went idle" if sender == "system" else ""))
                for c in list(self._children.values()):
                    if c["running"]:
                        record = await asyncio.to_thread(self._child_record, c["id"])
                        if (record or {}).get("state") == "SUBAGENT_STATE_KILLED":
                            self._finish_child(c, "killed", "")
        except asyncio.CancelledError:
            return
        except Exception:
            traceback.print_exc()

    def _finish_child(self, c: dict[str, Any], status: str, summary: str) -> None:
        c["running"] = False
        c["status"] = status
        if summary:
            c["items"].append({"type": "text", "content": summary[:CHILD_RESULT_MAX], "at": _iso_now()})
        self._emit("bg_task", kind="finished", task_id=c["id"], description=c["description"],
                   status=status, summary=summary[:2000], task_type=SUBAGENT_TASK_TYPE, terminal=True)

    def _stop_children(self) -> None:
        """The agy process ends: its children end with it."""
        if self._child_watch is not None and not self._child_watch.done():
            self._child_watch.cancel()
        self._child_watch = None
        for c in self._children.values():
            if c["running"]:
                self._finish_child(c, "stopped", "")

    def subagents(self) -> dict[str, Any]:
        return {"ok": True, "agents": [
            {"id": c["id"], "parent_id": self.claude_session_id, "depth": 1,
             "name": c["description"], "role": c["description"], "preview": c["prompt"][:500],
             "status": c["status"], "created_at": c["started_at"]}
            for c in list(self._children.values())]}

    async def subagent_activity(self, agent_id: str, *, before: int | None = None,
                                after: int | None = None, info_only: bool = False) -> dict[str, Any]:
        """A child's work as AgentActivity pages (the frise's reader), paged by
        item ordinal like Codex's; an unfinished tool holds `after`."""
        c = self._children.get(agent_id)
        if c is None:
            return {"ok": False, "reason": "unavailable", "error": "not a sub-agent of this session"}
        if info_only:
            return {"ok": True, "info": {}}
        items = list(c["items"])
        total, limit = len(items), 200
        if after is not None:
            start, end = min(after, total), min(total, after + limit)
        else:
            end = total if before is None else max(0, min(before, total))
            start = max(0, end - limit)
        entries: list[dict[str, Any]] = []
        pending = None
        for n in range(start, end):
            entries.extend(_project_item(n, items[n]))
            if pending is None and items[n].get("type") == "tool" and not items[n].get("done"):
                pending = n
        return {"ok": True, "entries": entries, "info": {},
                "next_before": start if after is None and start > 0 else None,
                "next_after": end if pending is None else pending,
                "more_after": end < total and pending is None, "source": "antigravity"}

    def subagent_messages(self, agent_id: str, limit: int = 400) -> dict[str, Any]:
        c = self._children.get(agent_id)
        if c is None:
            return {"ok": False, "error": "not a sub-agent of this session"}
        return {"ok": True, "messages": [{"role": "assistant", "content": i["content"]}
                                         for i in c["items"] if i.get("type") == "text"][-limit:]}

    def _emit_snapshots(self, tid: str, diff: dict[str, Any]) -> None:
        """agy's edit diff carries the whole file before and after: Charon's
        `contents` snapshots, diffed hub-side (editSnapshot 'contents')."""
        path = diff["path"]
        for phase, key in (("before", "oldText"), ("after", "newText")):
            value = diff.get(key)
            if value is None and phase == "before":
                content, size, truncated = None, 0, False  # a new file
            else:
                content = value if isinstance(value, str) else ""
                size = len(content)
                truncated = size > SNAPSHOT_MAX
                if truncated:
                    content = content[:SNAPSHOT_MAX]
            self._emit("edit_snapshot", phase=phase, tool_use_id=tid, file_path=path,
                       content=content, size=size, truncated=truncated)

    # ── ACP: requests from the agent (human gates) ──────────────────────────

    async def _on_request(self, method: str, params: Any) -> Any:
        params = params if isinstance(params, dict) else {}
        if method == "session/request_permission":
            return await self._permission(params)
        if method == "elicitation/create":
            return await self._elicitation(params)
        raise AcpError(-32601, f"unsupported: {method}")

    def _option_id(self, options: list[dict[str, Any]], *kinds: str) -> Optional[str]:
        for kind in kinds:
            for o in options:
                if isinstance(o, dict) and o.get("kind") == kind and isinstance(o.get("optionId"), str):
                    return o["optionId"]
        return None

    async def _permission(self, params: dict[str, Any]) -> dict[str, Any]:
        call = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
        options = [o for o in params.get("options") or [] if isinstance(o, dict)]
        tid = str(call.get("toolCallId") or "")
        if tid.startswith("interaction_"):
            return await self._choice_question(call, options)
        allow_once = self._option_id(options, "allow_once", "allow_always")
        name, inp = self._display(call)
        # Charon's own peer server, and every gate in allow-all mode, need no
        # human: the session's freedom was chosen up front.
        if allow_once and (self._mode()["auto_allow"] or name.startswith(f"mcp__{PEER_SERVER}__")):
            return {"outcome": {"outcome": "selected", "optionId": allow_once}}
        gate_id = f"perm-{uuid.uuid4().hex[:16]}"
        fut = asyncio.get_running_loop().create_future()
        self._gates[gate_id] = {"future": fut, "kind": "permission"}
        title = call.get("title")
        extra: dict[str, Any] = {}
        if isinstance(title, str) and title:
            extra["description"] = title[:500]
        reason = auto_review_reason(params)
        if reason:
            extra["reason"] = reason
        self._emit("permission_request", id=gate_id, tool=name, input=inp,
                   expires_at=int(time.time() + GATE_TIMEOUT_S) + 1, **extra)
        try:
            answer = await asyncio.wait_for(fut, timeout=GATE_TIMEOUT_S)
        except asyncio.TimeoutError:
            self._gates.pop(gate_id, None)
            self._emit("interaction_resolved", id=gate_id, kind="permission", outcome="expired")
            return {"outcome": {"outcome": "cancelled"}}
        finally:
            self._last_update_at = time.monotonic()
        if not isinstance(answer, dict):
            return {"outcome": {"outcome": "cancelled"}}
        if answer.get("allow"):
            option = (self._option_id(options, "allow_always", "allow_once") if answer.get("always")
                      else self._option_id(options, "allow_once", "allow_always"))
        else:
            option = self._option_id(options, "reject_once", "reject_always")
        if option is None:
            return {"outcome": {"outcome": "cancelled"}}
        return {"outcome": {"outcome": "selected", "optionId": option}}

    async def _choice_question(self, call: dict[str, Any], options: list[dict[str, Any]]) -> dict[str, Any]:
        """An older agy question: one choice, carried by the permission method."""
        question = str(call.get("title") or "Choose an option.")
        labels = {str(o.get("name") or o.get("optionId")): str(o.get("optionId")) for o in options
                  if o.get("optionId")}
        answers = await self._ask([{
            "question": question, "header": "Antigravity", "multiSelect": False,
            "options": [{"label": label, "description": ""} for label in labels],
        }])
        if not isinstance(answers, dict):
            return {"outcome": {"outcome": "cancelled"}}
        picked = str(answers.get(question) or "")
        option = labels.get(picked)
        if option is None:
            return {"outcome": {"outcome": "cancelled"}}
        return {"outcome": {"outcome": "selected", "optionId": option}}

    async def _elicitation(self, params: dict[str, Any]) -> dict[str, Any]:
        schema = params.get("requestedSchema") if isinstance(params.get("requestedSchema"), dict) else {}
        props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
        questions: list[dict[str, Any]] = []
        keys: list[tuple[str, str, dict[str, str]]] = []  # (key, question, label → const)
        for key, spec in props.items():
            if not isinstance(spec, dict) or key.endswith("_other"):
                continue
            question = str(spec.get("title") or key)
            choices: dict[str, str] = {}
            opts = []
            for choice in spec.get("oneOf") or (spec.get("items") or {}).get("anyOf") or []:
                if not isinstance(choice, dict) or "const" not in choice:
                    continue
                raw = str(choice.get("title") or choice["const"])
                recommended = raw.startswith("(Recommended)")
                label = raw.removeprefix("(Recommended)").strip() or raw
                choices[label] = str(choice["const"])
                opts.append({"label": label, "description": "Recommended" if recommended else ""})
            questions.append({"question": question, "header": "Antigravity",
                              "multiSelect": spec.get("type") == "array", "options": opts})
            keys.append((str(key), question, choices))
        if not questions:
            questions = [{"question": str(params.get("message") or "The agent asks a question."),
                          "header": "Antigravity", "multiSelect": False,
                          "options": [{"label": "Accept", "description": ""},
                                      {"label": "Decline", "description": ""}]}]
        answers = await self._ask(questions)
        if answers is None:
            return {"action": "cancel"}
        if not isinstance(answers, dict):
            return {"action": "decline"}
        if not keys:
            first = str(next(iter(answers.values()), ""))
            return {"action": "accept", "content": {}} if first.lower() == "accept" else {"action": "decline"}
        content: dict[str, Any] = {}
        for key, question, choices in keys:
            value = answers.get(question)
            if not isinstance(value, str) or not value.strip():
                continue
            picked = [v.strip() for v in value.split(",") if v.strip()]
            consts = [choices[v] for v in picked if v in choices]
            if consts and len(consts) == len(picked):
                content[key] = consts if props.get(key, {}).get("type") == "array" else consts[0]
            else:
                content[f"{key}_other"] = value.strip()  # free text ("Other")
        return {"action": "accept", "content": content}

    async def _ask(self, questions: list[dict[str, Any]]) -> Any:
        gate_id = f"ask-{uuid.uuid4().hex[:16]}"
        fut = asyncio.get_running_loop().create_future()
        self._gates[gate_id] = {"future": fut, "kind": "question"}
        self._emit("user_question", id=gate_id, questions=questions,
                   expires_at=int(time.time() + GATE_TIMEOUT_S) + 1)
        try:
            return await asyncio.wait_for(fut, timeout=GATE_TIMEOUT_S)
        except asyncio.TimeoutError:
            self._gates.pop(gate_id, None)
            self._emit("interaction_resolved", id=gate_id, kind="question", outcome="expired")
            return None
        finally:
            self._last_update_at = time.monotonic()

    def _cancel_gates(self, outcome: str) -> None:
        for gate_id, gate in list(self._gates.items()):
            self._emit("interaction_resolved", id=gate_id, kind=gate["kind"], outcome=outcome)
            fut = gate["future"]
            if not fut.done():
                fut.set_result(None)
        self._gates.clear()

    def respond_permission(self, perm_id: str, allow: bool, always: bool = False) -> bool:
        gate = self._gates.pop(perm_id, None)
        if gate is None or gate["future"].done():
            return False
        gate["future"].set_result({"allow": bool(allow), "always": bool(always)})
        return True

    def respond_question(self, q_id: str, answers: Any) -> bool:
        gate = self._gates.pop(q_id, None)
        if gate is None or gate["future"].done():
            return False
        # None = declined; a dict = the answers by question text.
        gate["future"].set_result(answers if isinstance(answers, dict) else False)
        return True

    def respond_exit_plan(self, plan_id: str, approve: bool, mode: str | None = None) -> bool:
        return False

    async def interrupt(self) -> None:
        if not self._turn_open or self._client is None or not self.claude_session_id:
            return
        # A card left pending would hold the run open past the cancel.
        self._cancel_gates("cancelled")
        try:
            await self._client.notify("session/cancel", {"sessionId": self.claude_session_id})
            self._emit("interrupted")
        except Exception as e:
            self._emit("error", msg=f"interrupt: {e}")
        if self._unprompted:
            self._end_turn(subtype="cancelled")

    # ── insight ─────────────────────────────────────────────────────────────

    async def context_usage(self) -> dict[str, Any]:
        used, size = self._context
        if used is None or not size:
            return {"ok": False, "error": "no context reading yet"}
        return {
            "ok": True, "provider": "antigravity",
            "total_tokens": used, "max_tokens": size,
            "percentage": float(used) * 100.0 / float(size),
            "categories": [], "model": self._effective_model or self.model,
        }

    def identity(self) -> dict[str, Any]:
        return {
            "ok": True,
            "name": self.name,
            "handle": self.handle,
            "cli_title": self.name,
            "native_id": self.claude_session_id,
        }

    # ── persistence ─────────────────────────────────────────────────────────

    def to_info(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "session_id": self.session_id,
            "claude_session_id": self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": self.handle,
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode,
            "status": self.status,
            "model": self.model,
            "fallback_model": None,
            "effort": self.effort,
            "error": self._error_msg,
            "sdk_version": rt.runtime_version(),
        }

    def to_persist(self) -> dict[str, Any]:
        status = self.status
        if status in ("starting", "thinking"):
            status = "active"
        return {
            "kind": self.kind,
            "session_id": self.session_id,
            "claude_session_id": self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": self.handle,
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode,
            "status": status,
            "model": self.model,
            "fallback_model": None,
            "effort": self.effort,
            # The key server.py READS BACK at boot (see cursor_session).
            "provider_config": self.session_config or None,
        }

