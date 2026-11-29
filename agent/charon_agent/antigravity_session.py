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
import re
import time
import traceback
import uuid
from typing import Any, Callable, Optional

from .acp_client import AcpClient, AcpError
from . import antigravity_runtime as rt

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
                await self._fail(f"Antigravity sign-in refused: {e}", auth=True)
                return
            params = {"cwd": self.cwd, "mcpServers": self._mcp_servers()}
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
            self._emit_usage(usage)
        reason = str(result.get("stopReason") or "end_turn")
        if reason == "cancelled":
            self._end_turn(subtype="cancelled")
        elif reason == "refusal":
            self._emit("turn_error", kind="refusal")
            self._end_turn(subtype="error", stop_reason=reason)
        else:
            self._end_turn(stop_reason=reason)

    def _emit_usage(self, usage: dict[str, Any]) -> None:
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
        self._emit("usage", **payload)

    def _end_turn(self, *, subtype: Optional[str] = None, stop_reason: Optional[str] = None) -> None:
        if not self._turn_open:
            return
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
        if kind in _WORK_UPDATES and not self._turn_open and self._ready_evt.is_set() and not self._closing:
            self._open_turn(unprompted=True)
        if self._turn_open:
            self._last_update_at = time.monotonic()
        try:
            if kind == "agent_message_chunk":
                text = _text_of(update.get("content"))
                if text:
                    self._emit("assistant_text", delta=text)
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
        return raw_name or str(update.get("title") or "tool"), dict(args)

    def _on_tool(self, update: dict[str, Any]) -> None:
        tid = str(update.get("toolCallId") or "")
        if not tid:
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
        if status not in ("completed", "failed") or tool.get("done"):
            return
        tool["done"] = True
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
        self._emit("tool_result", tool_use_id=tid, content=text, is_error=bool(failed))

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
        self._emit("permission_request", id=gate_id, tool=name, input=inp,
                   expires_at=int(time.time() + GATE_TIMEOUT_S) + 1,
                   **({"description": str(title)[:500]} if isinstance(title, str) and title else {}))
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

