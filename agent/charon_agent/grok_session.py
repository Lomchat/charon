"""Grok Build backend (`kind='grok'`): the `grok` CLI over ACP.

One `grok agent stdio` process per Charon session (`acp_client.AcpClient`),
signed in with the session's hub account (`grok_runtime.account_auth`).
`claude_session_id` stores grok's session id; a resume is `session/resume` on
it, never a fresh conversation (§14.74).

Turn model, measured against grok 2.0:
  * `session/prompt` answers when its turn ends (`stopReason`, `_meta.usage`);
    a prompt sent meanwhile would wait for the next turn.
  * `_x.ai/interject` puts a message INTO the running turn: the model reads it
    at its next step. One still unread at the end opens a turn of its own.
  * A prompt with `_meta.sendNow` cancels the running turn and takes its place
    (a running command goes on in the background).
  * grok also starts turns itself (a background command finished, an unread
    message): work with no prompt of ours open. Each ends by its own
    `turn_completed`.

Human gates: `session/request_permission` (tool approvals),
`_x.ai/ask_user_question` and `_x.ai/exit_plan_mode`.
"""
from __future__ import annotations

import asyncio
import time
import traceback
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Optional
from urllib.parse import parse_qsl

from .acp_activity import project_item
from .acp_client import AcpClient, AcpError
from . import grok_runtime as rt

# Charon's freedom ladder → grok's session mode and its permission switches
# (`_meta` of session/new and session/resume). `auto`: grok's own classifier
# decides what may run and asks about the rest.
MODES: dict[str, dict[str, Any]] = {
    "plan":           {"mode": "plan",    "auto": False, "yolo": False},
    "default":        {"mode": "default", "auto": False, "yolo": False},
    "auto":           {"mode": "default", "auto": True,  "yolo": False},
    "always-approve": {"mode": "default", "auto": False, "yolo": True},
}
DEFAULT_MODE = "default"

GATE_TIMEOUT_S = 1800.0
TOOL_RESULT_MAX = 64_000
PEER_SERVER = "charon_peer"
SUBAGENT_TASK_TYPE = "grok_subagent"
COMMAND_TASK_TYPE = "local_bash"
MAX_CHILD_ITEMS = 2000
CHILD_RESULT_MAX = 8000

_WORK_UPDATES = {"agent_message_chunk", "agent_thought_chunk", "tool_call"}

# grok tool → (Charon's display name, its input there). The Claude names are
# what Charon's tool cards and file tracking (§14.88) understand.
_TOOL_NAMES: dict[str, tuple[str, Callable[[dict[str, Any]], dict[str, Any]]]] = {
    "run_terminal_command": ("Bash", lambda a: {}),
    "read_file": ("Read", lambda a: {"file_path": a.get("target_file") or a.get("path")}),
    "search_replace": ("Edit", lambda a: {}),
    "write_file": ("Write", lambda a: {"file_path": a.get("file_path") or a.get("target_file"),
                                       "content": a.get("content") or a.get("contents")}),
    "write": ("Write", lambda a: {"file_path": a.get("file_path") or a.get("target_file"),
                                  "content": a.get("content") or a.get("contents")}),
    "grep": ("Grep", lambda a: {}),
    "glob": ("Glob", lambda a: {"pattern": a.get("pattern") or a.get("glob_pattern") or a.get("target_directory")}),
    "list_dir": ("LS", lambda a: {"path": a.get("path") or a.get("target_directory")}),
    "web_search": ("WebSearch", lambda a: {"query": a.get("query") or a.get("search_term")}),
    "web_fetch": ("WebFetch", lambda a: {}),
    "ask_user_question": ("AskUserQuestion", lambda a: {}),
    "spawn_subagent": ("Task", lambda a: {}),
}
_PLAN_TOOLS = {"todo_write", "update_todos"}
_PLAN_STATUS = {"completed": "completed", "cancelled": "completed",
                "in_progress": "in_progress", "pending": "pending"}


def _iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _tid(value: Any) -> str:
    """A tool id on one line (grok joins two ids with a newline)."""
    return str(value or "").replace("\n", ":")


def _inner(result: Any) -> dict[str, Any]:
    """An extension's answer; some wrap theirs once more."""
    if isinstance(result, dict) and isinstance(result.get("result"), dict) and len(result) == 1:
        result = result["result"]
    return result if isinstance(result, dict) else {}


def _text_of(content: Any) -> str:
    if isinstance(content, list):
        return "\n".join(t for t in (_text_of(c) for c in content) if t)
    if isinstance(content, dict):
        if isinstance(content.get("text"), str):
            return content["text"]
        if content.get("type") == "content":
            return _text_of(content.get("content"))
    return ""


def _is_auth(e: AcpError) -> bool:
    text = f"{e} {e.data or ''}".lower()
    return e.code == -32000 or any(w in text for w in ("authentication", "not signed in", "unauthorized", "401"))


def _is_limit(text: str) -> bool:
    low = text.lower()
    return any(w in low for w in ("usage limit", "rate limit", "rate_limit", "quota", "out of credits", "429"))


def knobs(effort: Optional[str]) -> dict[str, str]:
    """`high`, or a per-model set `effort=high&fast=true` (lib/modelParams.ts)."""
    if not effort:
        return {}
    return dict(parse_qsl(effort)) if "=" in effort else {"effort": effort}


class GrokSession:
    kind = "grok"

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
        # grok's session id, in the column every backend shares (§14.59).
        self.claude_session_id = claude_session_id
        self.model = model or None
        self.fallback_model = None
        self.effort = effort or None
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
        # Claude-only surfaces the shared rewind path resets by name.
        self._client_ctx: Any = None
        self._cli_title_value: Optional[str] = None

        self._config: dict[str, dict[str, Any]] = {}
        self._slash_commands: list[str] = []
        self._effective_model: Optional[str] = None
        self._config_dirty = True
        self._applied_mode: Optional[str] = None
        self._applied_context: Optional[tuple[str, str]] = None
        self._closing = False
        self._compacting = False
        self._manual_compact = False

        # Turn bookkeeping. `_latest_prompt` is the prompt whose answer ends
        # the turn; one it replaced (`sendNow`) answers `cancelled` for nobody.
        self._prompt_seq = 0
        self._latest_prompt = 0
        self._turn_open = False
        self._unprompted = False
        self._turn_started_at = 0.0
        self._turn_inputs: list[str] = []
        self._deferred: list[dict[str, Any]] = []
        self._active_peer_request_id: Optional[str] = None
        self._plan_id: Optional[str] = None
        # Messages put into the running turn, oldest first: cmid → item, until
        # grok settles each (`steer_settled`: read by the model, or withdrawn).
        self._waiting: dict[str, dict[str, Any]] = {}

        self._tools: dict[str, dict[str, Any]] = {}
        self._gates: dict[str, dict[str, Any]] = {}
        self._children: dict[str, dict[str, Any]] = {}
        self._commands: dict[str, dict[str, Any]] = {}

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

    async def _call(self, method: str, params: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("session not running")
        return _inner(await self._client.request(
            method, {"sessionId": self.claude_session_id, **params}, timeout=timeout))

    def _session_params(self) -> dict[str, Any]:
        """What session/new and session/resume share: Charon's peer bus (never
        written into the human's ~/.grok) and the permission switches."""
        servers = []
        peer = self._peer_mcp or {}
        if peer.get("command"):
            env = peer.get("env") if isinstance(peer.get("env"), dict) else {}
            servers.append({"name": PEER_SERVER, "command": str(peer["command"]),
                            "args": [str(a) for a in (peer.get("args") or [])],
                            "env": [{"name": str(k), "value": str(v)} for k, v in env.items()]})
        mode = self._mode()
        return {"cwd": self.cwd, "mcpServers": servers,
                "_meta": {"yoloMode": mode["yolo"], "autoMode": mode["auto"]}}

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
        self._main_task = asyncio.create_task(self._run_loop(), name=f"grok-{self.session_id}")

    async def _run_loop(self) -> None:
        auth = rt.account_auth(self.session_config.get("accountProfile"))
        if auth is None:
            await self._fail("not signed in to Grok Build on this VPS — sign in to an account "
                             "in Charon's Accounts", auth=True)
            return
        try:
            self._client = AcpClient(
                rt.acp_argv(), env=rt.process_env(auth), cwd=self.cwd,
                on_request=self._on_request, on_notification=self._on_notification,
                on_exit=self._on_exit,
            )
            await self._client.start()
            await self._client.request("initialize", rt.INITIALIZE_PARAMS, timeout=90.0)
            await self._client.request("authenticate", rt.AUTHENTICATE_PARAMS, timeout=90.0)
            params = self._session_params()
            if self.claude_session_id:
                result = await self._client.request(
                    "session/resume", {"sessionId": self.claude_session_id, **params}, timeout=120.0)
            else:
                result = await self._client.request("session/new", params, timeout=120.0)
                native = (result or {}).get("sessionId")
                if not isinstance(native, str) or not native:
                    raise AcpError(None, "session/new returned no session id")
                self.claude_session_id = native
                self._emit("session_id", claude_session_id=native)
            self._applied_mode = self.permission_mode
            self._take_config(result or {})
            await self._drop_hosted_tools()
            await self._sync_config()
        except AcpError as e:
            missing = isinstance(e.data, dict) and e.data.get("code") == "FS_NOT_FOUND"
            await self._fail("this conversation is not one Grok Build has on this machine (a Cursor one, or a deleted "
                             "one): fork the session to go on from its history" if missing and self.claude_session_id
                             else f"could not start Grok Build: {e}", auth=_is_auth(e))
            return
        except Exception as e:
            await self._fail(f"could not start Grok Build: {type(e).__name__}: {e}")
            return

        if self._slash_commands:
            self._emit("session_info", slash_commands=list(self._slash_commands))
        self._set_status("active")
        self._ready_evt.set()
        self._note_model()
        self._emit("ready")
        await self._save_state()

        while True:
            item = await self._stdin_queue.get()
            if item is None:
                break
            try:
                await (self._do_compact() if item.get("compact") else self._submit(item))
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self._emit("error", msg=f"{type(e).__name__}: {e}", fatal=False)
                self._end_turn(subtype="error")

    async def _drop_hosted_tools(self) -> None:
        """The account brings tools acting on the human's X account (messages,
        articles, broadcasts). A coding session has no business there: off for
        this session, unless `hostedTools` asks for them."""
        if self.session_config.get("hostedTools"):
            return
        try:
            servers = (await self._call("_x.ai/mcp/list", {}, 20.0)).get("servers") or []
            for s in servers:
                if isinstance(s, dict) and s.get("source") == "hosted" and s.get("name"):
                    assert self._client is not None
                    await self._client.request("_x.ai/mcp/toggle", {
                        "session_id": self.claude_session_id, "server_name": s["name"], "enabled": False}, timeout=20.0)
        except Exception as e:
            self._emit("error", msg=f"could not turn the account's hosted tools off: {e}", fatal=False)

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
        """The process died under us (not a stop we asked for)."""
        if self._closing:
            return
        self._cancel_gates("cancelled")
        self._stop_background()
        msg = f"the Grok Build process exited (code {code})" + (f": {detail}" if detail else "")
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

    def _wind_down(self) -> None:
        self._closing = True
        self._cancel_gates("cancelled")
        self._stop_background()
        if self._turn_open:
            self._end_turn(subtype="cancelled")

    async def stop(self, *, mark: str = "sleeping") -> None:
        self._wind_down()
        self.status = mark
        self._emit("status", status=mark)
        self._stopped.set()
        await self._stdin_queue.put(None)
        task, self._main_task = self._main_task, None
        await self._close_client()
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=10.0)
            except Exception:
                task.cancel()
        await self._save_state()

    async def force_stop(self) -> None:
        self._wind_down()
        self.status = "sleeping"
        self._emit("status", status="sleeping")
        self._stopped.set()
        task, self._main_task = self._main_task, None
        if task is not None:
            task.cancel()
        await self._close_client()
        await self._save_state()

    # ── configuration ───────────────────────────────────────────────────────

    def _take_config(self, result: dict[str, Any]) -> None:
        options = result.get("configOptions")
        if isinstance(options, list):
            self._config = {o["id"]: o for o in options if isinstance(o, dict) and isinstance(o.get("id"), str)}
        if self._ready_evt.is_set():
            self._note_model()

    def _note_model(self) -> None:
        current = (self._config.get("model") or {}).get("currentValue")
        if isinstance(current, str) and current and current != self._effective_model:
            # Emitted on CHANGE only (§6): earlier text is never relabelled.
            self._effective_model = current
            self._emit("effective_model", model=current)

    async def _set_option(self, option_id: str, value: str, suffix: str = "") -> None:
        opt = self._config.get(option_id)
        if opt is None or (opt.get("currentValue") == value and not suffix):
            return
        if value not in [o.get("value") for o in opt.get("options") or [] if isinstance(o, dict)]:
            self._emit("provider_notice", provider="grok", kind=option_id,
                       summary=f"{value} is not offered by this account; using {opt.get('currentValue')}")
            return
        try:
            assert self._client is not None
            self._take_config(await self._client.request("session/set_config_option", {
                "sessionId": self.claude_session_id, "configId": option_id, "value": value + suffix}, timeout=30.0) or {})
        except AcpError as e:
            self._emit("error", msg=f"Grok Build refused {option_id}={value}: {e}", fatal=False)

    async def _sync_config(self) -> None:
        """Bring grok's session in line with Charon's mode, model and knobs.
        Between turns only: a change mid-run waits for the next prompt."""
        self._config_dirty = False
        assert self._client is not None
        before, mode = MODES.get(self._applied_mode or "", {}), self._mode()
        if (before.get("auto"), before.get("yolo")) != (mode["auto"], mode["yolo"]):
            # Both switches are read where a session is attached.
            self._take_config(await self._client.request("session/resume", {
                "sessionId": self.claude_session_id, **self._session_params()}, timeout=60.0) or {})
        await self._client.request("session/set_mode", {
            "sessionId": self.claude_session_id, "modeId": mode["mode"]}, timeout=30.0)
        self._applied_mode = self.permission_mode
        # The model first: its knobs are the ones on offer afterwards. The size
        # of its context is part of its name.
        chosen = knobs(self.effort)
        context = chosen.pop("context", None)
        model = self.model or (self._config.get("model") or {}).get("currentValue")
        if context and isinstance(model, str) and (model, context) != self._applied_context:
            await self._set_option("model", model, suffix=f"[context={context}]")
            self._applied_context = (model, context)
        elif self.model:
            await self._set_option("model", self.model)
        for knob, value in chosen.items():
            await self._set_option("reasoning_effort" if knob == "effort" else knob, value)

    async def set_permission_mode(self, mode: str) -> None:
        self.permission_mode = mode if mode in MODES else DEFAULT_MODE
        await self._config_changed()
        self._emit("mode_changed", mode=self.permission_mode, applied_at_next_start=False)
        await self._save_state()

    async def set_model(self, model: str | None, fallback_model: str | None = None) -> None:
        self.model = model or None
        await self._config_changed()
        self._emit("model_changed", model=self.model, fallback_model=None, applied_at_next_start=False)
        await self._save_state()

    async def set_effort(self, effort: str | None) -> None:
        self.effort = effort or None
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
        return {"ok": True, "applied_at_next_start": True}

    # ── inputs ──────────────────────────────────────────────────────────────

    async def send_input(self, content: str, *, peer_request_id: str | None = None,
                         client_message_id: str | None = None) -> dict[str, Any]:
        """→ `tracked`: `inputs_taken` names the input once a turn reads it."""
        if self.status not in ("active", "thinking", "starting"):
            raise RuntimeError(f"session {self.session_id} not running (status={self.status})")
        cmid = client_message_id if isinstance(client_message_id, str) and client_message_id else None
        await self._stdin_queue.put({"content": content, "peer_request_id": peer_request_id,
                                     "client_message_id": cmid})
        return {"tracked": cmid is not None, "send_now": cmid is not None, "cancel": cmid is not None}

    async def _submit(self, item: dict[str, Any]) -> None:
        peer = item.get("peer_request_id")
        if self._turn_open:
            # A turn a peer request owns answers that peer alone (§14.93), and
            # a peer request never shares a human's: either waits for its end.
            if peer or self._active_peer_request_id:
                self._deferred.append(item)
                return
            key = item.get("client_message_id") or uuid.uuid4().hex
            self._waiting[key] = item
            await self._call("_x.ai/interject", {"text": str(item.get("content") or ""), "interjectionId": key})
            return
        if self._config_dirty:
            await self._sync_config()
        self._open_turn(peer_request_id=peer)
        self._prompt(item)

    def _prompt(self, item: dict[str, Any], *, send_now: bool = False) -> None:
        self._took([item])
        self._prompt_seq += 1
        self._latest_prompt = self._prompt_seq
        asyncio.create_task(self._run_prompt(self._prompt_seq, str(item.get("content") or ""), send_now),
                            name=f"grok-prompt-{self.session_id}-{self._prompt_seq}")

    def _took(self, items: list[dict[str, Any]]) -> None:
        cmids = [i["client_message_id"] for i in items if i.get("client_message_id")]
        if cmids:
            self._turn_inputs.extend(cmids)
            self._emit("inputs_taken", client_message_ids=cmids)

    async def _withdraw(self, client_message_id: str) -> Optional[dict[str, Any]]:
        """Take a message back before any turn read it, wherever it stands."""
        for store in (getattr(self._stdin_queue, "_queue", None), self._deferred):
            for item in list(store or ()):
                if isinstance(item, dict) and item.get("client_message_id") == client_message_id:
                    store.remove(item)
                    return item
        item = self._waiting.get(client_message_id)
        if item is None:
            return None
        settled = item.setdefault("settled", asyncio.get_running_loop().create_future())
        res = await self._call("_x.ai/interject/withdraw", {"interjectionId": client_message_id}, 15.0)
        if res.get("status") == "not_pending":
            self._settle(client_message_id, True)
            return None
        return item if await asyncio.wait_for(settled, 15.0) == "cancelled" else None

    def _settle(self, key: str, read: bool) -> None:
        item = self._waiting.pop(key, None)
        if item is None:
            return
        if read:
            self._took([item])
        settled = item.pop("settled", None)
        if settled is not None and not settled.done():
            settled.set_result("delivered" if read else "cancelled")

    async def cancel_input(self, client_message_id: str) -> dict[str, Any]:
        try:
            item = await self._withdraw(client_message_id)
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}
        return {"ok": True, "cancelled": True} if item else {"ok": True, "cancelled": False, "reason": "read"}

    async def send_now(self, client_message_id: str) -> dict[str, Any]:
        """The waiting message takes the running turn's place."""
        try:
            item = await self._withdraw(client_message_id)
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}
        if item is None:
            return {"ok": True, "outcome": "nothing_waiting"}
        if not self._turn_open or item.get("peer_request_id") or self._active_peer_request_id:
            await self._stdin_queue.put(item)
            return {"ok": True, "pending": True}
        self._cancel_gates("cancelled")
        self._unprompted = False
        self._prompt(item, send_now=True)
        return {"ok": True, "outcome": "stopped"}

    # ── turns ───────────────────────────────────────────────────────────────

    def _open_turn(self, *, peer_request_id: Optional[str] = None, unprompted: bool = False) -> None:
        self._turn_open = True
        self._unprompted = unprompted
        self._turn_inputs = []
        self._tools.clear()
        self._plan_id = None
        self._active_peer_request_id = peer_request_id
        self._turn_started_at = time.monotonic()
        if unprompted:
            self._emit("unprompted_turn")
        self._set_status("thinking")
        if unprompted:  # left unread by the last turn: this one is theirs
            for key in list(self._waiting):
                self._settle(key, True)

    async def _run_prompt(self, seq: int, text: str, send_now: bool) -> None:
        result: Any = None
        error: Optional[AcpError] = None
        try:
            if self._client is None:
                raise AcpError(None, "session not running")
            result = await self._client.request("session/prompt", {
                "sessionId": self.claude_session_id, "prompt": [{"type": "text", "text": text}],
                **({"_meta": {"sendNow": True}} if send_now else {}),
            }, timeout=None)
        except AcpError as e:
            error = e
        except asyncio.CancelledError:
            return
        except Exception as e:
            error = AcpError(None, f"{type(e).__name__}: {e}")
        if seq != self._latest_prompt or not self._turn_open or self._closing:
            return
        if error is not None:
            detail = f"{error}" + (f": {error.data}" if isinstance(error.data, str) else "")
            self._emit("error", msg=f"Grok Build: {detail}"[:2000], fatal=False)
            self._emit("turn_error", kind="authentication_failed" if _is_auth(error)
                       else "rate_limit" if _is_limit(detail) else "turn_failed")
            self._end_turn(subtype="error")
            return
        result = result if isinstance(result, dict) else {}
        self._finish(str(result.get("stopReason") or "end_turn"),
                     (result.get("_meta") or {}).get("usage"))

    def _finish(self, reason: str, usage: Any) -> None:
        if isinstance(usage, dict):
            self._emit_usage(usage)
        self._end_turn(**({"subtype": "cancelled"} if reason == "cancelled" else {"stop_reason": reason}))

    def _emit_usage(self, usage: dict[str, Any]) -> None:
        def num(key: str) -> int:
            v = usage.get(key)
            return int(v) if isinstance(v, (int, float)) else 0
        # grok counts cache reads inside the input, reasoning inside the output.
        self._emit("usage", final=True,
                   input_tokens=max(0, num("inputTokens") - num("cachedReadTokens")),
                   output_tokens=num("outputTokens"), cache_read_tokens=num("cachedReadTokens"),
                   cache_write_tokens=num("cacheCreationTokens"),
                   duration_ms=int((time.monotonic() - self._turn_started_at) * 1000))

    def _end_turn(self, *, subtype: Optional[str] = None, stop_reason: Optional[str] = None) -> None:
        if not self._turn_open:
            return
        self._turn_open = False
        self._unprompted = False
        # Tools still marked running never got their result (a cancel, a dead
        # process): close their cards rather than leave them spinning.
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

    async def compact(self) -> dict[str, Any]:
        """Queued like a turn, so it never meets a running one."""
        if self._client is None:
            raise RuntimeError("session not running")
        await self._stdin_queue.put({"compact": True})
        return {"ok": True}

    async def _do_compact(self) -> None:
        if self._turn_open:
            self._deferred.append({"compact": True})
            return
        self._open_turn()
        self._manual_compact = True  # grok's own frames about it add nothing
        self._emit("compacting", active=True)
        subtype = None
        try:
            await self._call("_x.ai/compact_conversation", {}, 600.0)
            self._emit("compaction", trigger="manual")
        except Exception as e:
            subtype = "error"
            self._emit("error", msg=f"compaction failed: {e}", fatal=False)
        self._manual_compact = False
        self._emit("compacting", active=False)
        self._end_turn(subtype=subtype)

    async def rollback(self, num_turns: int) -> dict[str, Any]:
        """Drop the last `num_turns` prompts and what followed; files stay."""
        await asyncio.wait_for(self._ready_evt.wait(), timeout=45.0)
        if self._turn_open:
            raise RuntimeError("cannot rewind while a turn is running")
        points = (await self._call("_x.ai/rewind/points", {})).get("rewind_points") or []
        if num_turns > len(points):
            raise RuntimeError("rewind exceeds the available turns")
        r = await self._call("_x.ai/rewind/execute",
                             {"targetPromptIndex": points[-num_turns]["prompt_index"], **rt.REWIND}, 60.0)
        if r.get("success") is False:
            raise RuntimeError(str(r.get("error") or "grok refused the rewind"))
        return {"ok": True, "strategy": "native", "claude_session_id": self.claude_session_id}

    async def side_question(self, question: str, history: list[dict[str, str]]) -> dict[str, Any]:
        """`/btw`: answered beside the conversation, nothing written to it."""
        past = "".join(f"Earlier side question: {h['question']}\nYour answer: {h['response']}\n\n" for h in history)
        try:
            r = await self._call("_x.ai/btw", {"question": past + question}, 180.0)
        except Exception as e:
            return {"ok": False, "error": str(e)[:500] or type(e).__name__}
        answer = r.get("answer") or r.get("response") or r.get("text")
        if not isinstance(answer, str) or not answer.strip():
            return {"ok": False, "error": str(r.get("message") or "the side question got no answer")[:500]}
        return {"ok": True, "answer": answer, "synthetic": False}

    # ── ACP: notifications ──────────────────────────────────────────────────

    def _on_notification(self, method: str, params: Any) -> None:
        if method == "_x.ai/session/steer_settled" and isinstance(params, dict):
            self._settle(str(params.get("interjectionId") or ""), params.get("state") != "cancelled")
            return
        update = params.get("update") if isinstance(params, dict) else None
        if not isinstance(update, dict):
            return
        kind = str(update.get("sessionUpdate") or "")
        try:
            child = self._children.get(str(params.get("sessionId") or ""))
            if child is not None:
                self._on_child_update(child, kind, update)
            elif kind == "subagent_spawned":
                self._child_started(update)
            elif kind == "subagent_finished":
                self._child_finished(str(update.get("child_session_id") or ""), str(update.get("status") or "completed"))
            elif params.get("sessionId") == self.claude_session_id:
                self._on_own_update(kind, update, params.get("_meta") or {})
        except Exception:
            traceback.print_exc()

    def _on_own_update(self, kind: str, update: dict[str, Any], meta: dict[str, Any]) -> None:
        if kind in _WORK_UPDATES and not self._turn_open and self._ready_evt.is_set() and not self._closing:
            self._open_turn(unprompted=True)
        if kind == "agent_message_chunk":
            text = _text_of(update.get("content"))
            if text:
                # The prompt's id: the hub keeps it on the answer row, as the
                # native fork anchor (§14.94).
                anchor = meta.get("promptId")
                self._emit("assistant_text", delta=text, **({"uuid": anchor} if isinstance(anchor, str) else {}))
        elif kind == "agent_thought_chunk":
            text = _text_of(update.get("content"))
            if text:
                self._emit("thinking", text=text)
        elif kind in ("tool_call", "tool_call_update"):
            self._on_tool(self._tools, update)
        elif kind == "plan":
            self._emit_plan([(e.get("content"), e.get("status")) for e in update.get("entries") or [] if isinstance(e, dict)])
        elif kind == "config_option_update":
            self._take_config(update)
        elif kind == "available_commands_update":
            names = list(dict.fromkeys(str(c["name"]) for c in update.get("availableCommands") or []
                                       if isinstance(c, dict) and c.get("name")))
            if names != self._slash_commands:
                self._slash_commands = names
                if self._ready_evt.is_set():
                    self._emit("session_info", slash_commands=list(names))
        elif kind == "turn_completed":
            if self._unprompted and self._turn_open:
                self._finish(str(update.get("stop_reason") or "end_turn"), update.get("usage"))
        elif kind == "task_backgrounded":
            self._command_started(update)
        elif kind == "task_completed":
            self._command_finished(update.get("task_snapshot"))
        elif "compact" in kind and kind.endswith(("started", "completed", "finished")):
            self._auto_compact(kind.endswith("started"))

    def _auto_compact(self, active: bool) -> None:
        if active == self._compacting or self._manual_compact:
            return
        self._compacting = active
        self._emit("compacting", active=active)
        if not active:
            self._emit("compaction", trigger="auto")

    def _emit_plan(self, steps: list[tuple[Any, Any]]) -> None:
        if self._plan_id is None:
            self._plan_id = f"grok-{uuid.uuid4().hex[:12]}"
        self._emit("plan_update", id=self._plan_id, steps=[
            {"step": str(text or ""), "status": _PLAN_STATUS.get(str(status or "pending"), "pending")}
            for text, status in steps])

    # ── tools ───────────────────────────────────────────────────────────────

    def _display(self, tool: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        info = ((tool.get("_meta") or {}).get("x.ai/tool")) if isinstance(tool.get("_meta"), dict) else None
        info = info if isinstance(info, dict) else {}
        name = str(info.get("name") or tool.get("title") or "tool")
        args = {k: v for k, v in (tool.get("rawInput") or {}).items() if k != "variant" and v is not None}
        if name in _TOOL_NAMES:
            label, shape = _TOOL_NAMES[name]
            return label, {**args, **{k: v for k, v in shape(args).items() if v is not None}}
        # An MCP tool is called through `use_tool`, by `<server>__<tool>`.
        if name == "use_tool" and "__" in str(args.get("tool_name")):
            inner = args.get("tool_input")
            return f"mcp__{args['tool_name']}", inner if isinstance(inner, dict) else {}
        return name, args

    def _on_tool(self, tools: dict[str, dict[str, Any]], update: dict[str, Any]) -> Optional[dict[str, Any]]:
        """Fold one tool update; the parent's own tools also reach the chat."""
        tid = _tid(update.get("toolCallId"))
        if not tid:
            return None
        tool = tools.setdefault(tid, {"id": tid})
        own = tools is self._tools
        for key in ("title", "kind", "_meta"):
            if update.get(key) is not None:
                tool[key] = update[key]
        if isinstance(update.get("rawInput"), dict):
            tool["rawInput"] = {**(tool.get("rawInput") or {}), **update["rawInput"]}
        info = (tool.get("_meta") or {}).get("x.ai/tool") if isinstance(tool.get("_meta"), dict) else None
        if own and isinstance(info, dict) and info.get("name") in _PLAN_TOOLS:
            todos = (tool.get("rawInput") or {}).get("todos")
            if isinstance(todos, list) and not tool.get("planned"):
                tool["planned"] = True
                self._emit_plan([(t.get("content"), t.get("status")) for t in todos if isinstance(t, dict)])
            return tool
        status = str(update.get("status") or "")
        if update.get("sessionUpdate") == "tool_call" and status not in ("completed", "failed"):
            return tool  # its arguments come whole with the update that follows
        if not tool.get("emitted"):
            if status == "failed" and not tool.get("rawInput"):
                tool["done"] = True  # a message cut it while it was being written
                return tool
            tool["emitted"] = True
            tool["name"], tool["input"] = self._display(tool)
            if own:
                self._emit("tool_use", id=tid, name=tool["name"], input=tool["input"])
        if status in ("completed", "failed") and not tool.get("done"):
            tool["done"] = True
            tool["result"], tool["failed"] = self._tool_output(update, status)
            if own:
                self._emit("tool_result", tool_use_id=tid, content=tool["result"], is_error=tool["failed"])
        return tool

    def _tool_output(self, update: dict[str, Any], status: str) -> tuple[str, bool]:
        raw = update.get("rawOutput") if isinstance(update.get("rawOutput"), dict) else {}
        text = raw.get("output_for_prompt") if isinstance(raw.get("output_for_prompt"), str) else ""
        if not text:
            text = _text_of([c for c in update.get("content") or [] if isinstance(c, dict) and c.get("type") != "diff"])
        if not text and isinstance(raw.get("content"), str):
            text = raw["content"]
        if not text and isinstance(raw.get("output"), dict):  # an MCP answer
            text = next((v for v in raw["output"].values() if isinstance(v, str)), "")
        if not text:
            text = "\n".join(f"edited {c['path']}" for c in update.get("content") or []
                             if isinstance(c, dict) and c.get("type") == "diff" and c.get("path"))
        code = raw.get("exit_code")
        failed = status == "failed" or (isinstance(code, int) and code != 0)
        return (text or ("(failed)" if failed else ""))[-TOOL_RESULT_MAX:], failed

    # ── background work: commands and sub-agents ────────────────────────────

    def _command_started(self, u: dict[str, Any]) -> None:
        tid = _tid(u.get("task_id"))
        if not tid or tid in self._commands:
            return
        self._commands[tid] = u
        tool = self._tools.get(_tid(u.get("tool_call_id")))
        if u.get("background_reason") != "requested" and tool and tool.get("emitted") and not tool.get("done"):
            tool["done"] = True  # moved there while it ran: its card ends here
            self._emit("tool_result", tool_use_id=tool["id"], content="moved to the background", is_error=False)
        self._emit("bg_task", kind="started", task_id=tid, tool_use_id=_tid(u.get("tool_call_id")) or tid,
                   description=str(u.get("description") or u.get("command") or "command"),
                   task_type=COMMAND_TASK_TYPE,
                   **({"output_file": u["output_file"]} if u.get("output_file") else {}))

    def _command_finished(self, snap: Any) -> None:
        snap = snap if isinstance(snap, dict) else {}
        tid = _tid(snap.get("task_id"))
        if self._commands.pop(tid, None) is None:
            return
        code = snap.get("exit_code")
        status = "completed" if code in (0, None) else "failed"
        self._emit("bg_task", kind="finished", task_id=tid, status=status, terminal=True,
                   task_type=COMMAND_TASK_TYPE,
                   **({"output_file": snap["output_file"]} if snap.get("output_file") else {}))

    def _child_started(self, u: dict[str, Any]) -> None:
        cid = str(u.get("child_session_id") or "")
        if not cid or cid in self._children:
            return
        launch = next((t for t in reversed(list(self._tools.values())) if t.get("name") == "Task" and not t.get("child")), None)
        if launch is not None:
            launch["child"] = cid
        description = str(u.get("description") or "Grok Build sub-agent")
        self._children[cid] = {
            "id": cid, "description": description, "role": str(u.get("subagent_type") or ""),
            "prompt": str(((launch or {}).get("input") or {}).get("prompt") or ""),
            "model": u.get("model"), "items": [], "tools": {}, "status": "running", "started_at": _iso_now()}
        self._emit("bg_task", kind="started", task_id=cid, description=description, task_type=SUBAGENT_TASK_TYPE,
                   **({"tool_use_id": launch["id"]} if launch else {}))

    def _on_child_update(self, c: dict[str, Any], kind: str, update: dict[str, Any]) -> None:
        items = c["items"]
        if kind == "agent_message_chunk":
            text = _text_of(update.get("content"))
            if items and items[-1].get("type") == "text":
                items[-1]["content"] += text
            elif text:
                items.append({"type": "text", "content": text, "at": _iso_now()})
        elif kind in ("tool_call", "tool_call_update"):
            tool = self._on_tool(c["tools"], update)
            if tool is None or not tool.get("emitted"):
                return
            item = tool.get("item")
            if item is None:
                item = tool["item"] = {"type": "tool", "toolId": tool["id"], "name": tool.get("name"),
                                       "input": tool.get("input") or {}, "at": _iso_now(), "done": False}
                items.append(item)
                self._emit("bg_task_progress", task_id=c["id"], description=c["description"],
                           last_tool_name=item["name"], usage={"tool_uses": len(c["tools"])})
            if tool.get("done") and not item["done"]:
                item.update(done=True, result=tool["result"][-CHILD_RESULT_MAX:], error=tool["failed"],
                            finished_at=_iso_now())
        del items[:-MAX_CHILD_ITEMS]

    def _child_finished(self, cid: str, status: str) -> None:
        c = self._children.get(cid)
        if c is None or c["status"] != "running":
            return
        c["status"] = {"completed": "completed", "failed": "failed"}.get(status, "killed")
        self._emit("bg_task", kind="finished", task_id=cid, status=c["status"], terminal=True,
                   task_type=SUBAGENT_TASK_TYPE)

    def _stop_background(self) -> None:
        for cid in list(self._children):
            self._child_finished(cid, "killed")
        for tid in list(self._commands):
            self._commands.pop(tid, None)
            self._emit("bg_task", kind="finished", task_id=tid, status="killed", terminal=True,
                       task_type=COMMAND_TASK_TYPE)

    async def stop_bg_task(self, task_id: str) -> None:
        if task_id in self._children:
            await self._call("_x.ai/subagent/cancel", {"subagentId": task_id})
        else:
            await self._call("_x.ai/task/kill", {"taskId": (self._commands.get(task_id) or {}).get("task_id") or task_id})

    def subagents(self) -> dict[str, Any]:
        return {"ok": True, "agents": [
            {"id": c["id"], "parent_id": self.claude_session_id, "depth": 1,
             "name": c["description"], "role": c["role"] or c["description"], "preview": c["prompt"][:500],
             "status": c["status"], "created_at": c["started_at"]}
            for c in list(self._children.values())]}

    async def subagent_activity(self, agent_id: str, *, before: int | None = None,
                                after: int | None = None, info_only: bool = False) -> dict[str, Any]:
        """A child's work as AgentActivity pages, paged by item ordinal; an
        unfinished tool holds `after`."""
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
            entries.extend(project_item(n, items[n]))
            if pending is None and items[n].get("type") == "tool" and not items[n].get("done"):
                pending = n
        return {"ok": True, "entries": entries, "info": {},
                "next_before": start if after is None and start > 0 else None,
                "next_after": end if pending is None else pending,
                "more_after": end < total and pending is None, "source": "grok"}

    def subagent_messages(self, agent_id: str, limit: int = 400) -> dict[str, Any]:
        c = self._children.get(agent_id)
        if c is None:
            return {"ok": False, "error": "not a sub-agent of this session"}
        return {"ok": True, "messages": [{"role": "assistant", "content": i["content"]}
                                         for i in c["items"] if i.get("type") == "text"][-limit:]}

    # ── human gates ─────────────────────────────────────────────────────────

    async def _on_request(self, method: str, params: Any) -> Any:
        params = params if isinstance(params, dict) else {}
        if method == "session/request_permission":
            return await self._permission(params)
        if method == "_x.ai/ask_user_question":
            return await self._question(params)
        if method == "_x.ai/exit_plan_mode":
            return await self._exit_plan(params)
        raise AcpError(-32601, f"unsupported: {method}")

    async def _gate(self, prefix: str, kind: str, event: str, **fields: Any) -> Any:
        """Raise a card and wait for its answer (None = expired, cancelled)."""
        gate_id = f"{prefix}-{uuid.uuid4().hex[:16]}"
        fut = asyncio.get_running_loop().create_future()
        self._gates[gate_id] = {"future": fut, "kind": kind}
        self._emit(event, id=gate_id, expires_at=int(time.time() + GATE_TIMEOUT_S) + 1, **fields)
        try:
            return await asyncio.wait_for(fut, timeout=GATE_TIMEOUT_S)
        except asyncio.TimeoutError:
            self._gates.pop(gate_id, None)
            self._emit("interaction_resolved", id=gate_id, kind=kind, outcome="expired")
            return None

    async def _permission(self, params: dict[str, Any]) -> dict[str, Any]:
        call = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
        options = {str(o.get("kind")): str(o["optionId"]) for o in reversed(params.get("options") or [])
                   if isinstance(o, dict) and o.get("optionId")}
        name, inp = self._display(call)
        once = options.get("allow_once") or options.get("allow_always")
        # Charon's own peer server, and every gate in always-approve, need no
        # human: the session's freedom was chosen up front.
        if once and (self._mode()["yolo"] or name.startswith(f"mcp__{PEER_SERVER}__")):
            return {"outcome": {"outcome": "selected", "optionId": once}}
        title = call.get("title")
        answer = await self._gate("perm", "permission", "permission_request", tool=name, input=inp,
                                  **({"description": title[:500]} if isinstance(title, str) and title else {}))
        if not isinstance(answer, dict):
            return {"outcome": {"outcome": "cancelled"}}
        if answer.get("allow"):
            pick = (options.get("allow_always") if answer.get("always") else None) or once
        else:
            pick = options.get("reject_once") or options.get("reject_always")
        return {"outcome": {"outcome": "selected", "optionId": pick} if pick else {"outcome": "cancelled"}}

    async def _question(self, params: dict[str, Any]) -> dict[str, Any]:
        questions = [q for q in params.get("questions") or [] if isinstance(q, dict) and q.get("question")]
        answers = await self._gate("ask", "question", "user_question", questions=[
            {"question": str(q["question"]), "header": "Grok Build", "multiSelect": bool(q.get("multiSelect")),
             "options": [{"label": str(o.get("label") or ""), "description": str(o.get("description") or "")}
                         for o in q.get("options") or [] if isinstance(o, dict)]} for q in questions])
        if not isinstance(answers, dict):
            return {"outcome": "cancelled"}
        out: dict[str, list[str]] = {}
        for q in questions:
            value = answers.get(str(q["question"]))
            if not isinstance(value, str) or not value.strip():
                continue
            labels = {str(o.get("label")) for o in q.get("options") or [] if isinstance(o, dict)}
            parts = [v.strip() for v in value.split(",") if v.strip()]
            out[str(q["question"])] = parts if q.get("multiSelect") and set(parts) <= labels else [value.strip()]
        return {"outcome": "accepted", "answers": out}

    async def _exit_plan(self, params: dict[str, Any]) -> dict[str, Any]:
        plan = str(params.get("planContent") or "")
        if plan.startswith("---\n"):  # its front matter repeats the plan
            plan = plan.split("\n---\n", 1)[-1].strip()
        answer = await self._gate("plan", "exit_plan", "exit_plan_request", plan=plan)
        if not isinstance(answer, dict):
            return {"outcome": "cancelled"}
        if answer["decision"] != "approve":
            return {"outcome": "rejected", **({"feedback": answer["feedback"]} if answer.get("feedback") else {})}
        # grok leaves plan mode by itself: so does the session.
        self.permission_mode = self._applied_mode = DEFAULT_MODE
        self._emit("mode_changed", mode=self.permission_mode, applied_at_next_start=False)
        return {"outcome": "approved"}

    def _cancel_gates(self, outcome: str) -> None:
        for gate_id, gate in list(self._gates.items()):
            self._emit("interaction_resolved", id=gate_id, kind=gate["kind"], outcome=outcome)
            if not gate["future"].done():
                gate["future"].set_result(None)
        self._gates.clear()

    def _answer(self, gate_id: str, value: Any) -> bool:
        gate = self._gates.pop(gate_id, None)
        if gate is None or gate["future"].done():
            return False
        gate["future"].set_result(value)
        return True

    def respond_permission(self, perm_id: str, allow: bool, always: bool = False) -> bool:
        return self._answer(perm_id, {"allow": bool(allow), "always": bool(always)})

    def respond_question(self, q_id: str, answers: Any) -> bool:
        return self._answer(q_id, answers if isinstance(answers, dict) else False)

    def respond_exit_plan(self, q_id: str, decision: str, feedback: str = "") -> bool:
        return self._answer(q_id, {"decision": decision, "feedback": feedback})

    async def interrupt(self) -> None:
        if not self._turn_open or self._client is None or not self.claude_session_id:
            return
        self._cancel_gates("cancelled")
        # A message still unread would open a turn right after the stop.
        for cmid in list(self._waiting):
            try:
                item = await self._withdraw(cmid)
                if item is not None:
                    self._deferred.append(item)
            except Exception:
                pass
        try:
            await self._client.notify("session/cancel", {"sessionId": self.claude_session_id})
            self._emit("interrupted")
        except Exception as e:
            self._emit("error", msg=f"interrupt: {e}")

    # ── insight ─────────────────────────────────────────────────────────────

    async def context_usage(self) -> dict[str, Any]:
        try:
            context = (await self._call("_x.ai/session/info", {}, 15.0)).get("context") or {}
        except Exception as e:
            return {"ok": False, "error": str(e)[:300] or type(e).__name__}
        used, size = context.get("used"), context.get("total")
        if not isinstance(used, int) or not isinstance(size, int) or size <= 0:
            return {"ok": False, "error": "no context reading yet"}
        parts = [("System prompt", context.get("systemPromptTokens")), ("Tools", context.get("toolDefinitionsTokens")),
                 ("Messages", context.get("messageTokens"))]
        parts += [(c.get("label"), c.get("tokens")) for c in context.get("usageCategories") or [] if isinstance(c, dict)]
        return {"ok": True, "provider": "grok", "total_tokens": used, "max_tokens": size,
                "percentage": used * 100.0 / size, "model": self._effective_model or self.model,
                "categories": [{"name": str(n), "tokens": t} for n, t in parts if n and isinstance(t, int) and t > 0]}

    def identity(self) -> dict[str, Any]:
        return {"ok": True, "name": self.name, "handle": self.handle, "cli_title": self.name,
                "native_id": self.claude_session_id}

    # ── persistence ─────────────────────────────────────────────────────────

    def _row(self, status: str) -> dict[str, Any]:
        return {
            "kind": self.kind, "session_id": self.session_id, "claude_session_id": self.claude_session_id,
            "cwd": self.cwd, "name": self.name, "handle": self.handle,
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode, "status": status,
            "model": self.model, "fallback_model": None, "effort": self.effort,
        }

    def to_info(self) -> dict[str, Any]:
        return {**self._row(self.status), "error": self._error_msg, "sdk_version": rt.runtime_version()}

    def to_persist(self) -> dict[str, Any]:
        status = "active" if self.status in ("starting", "thinking") else self.status
        # `provider_config` is the key server.py READS BACK at boot.
        return {**self._row(status), "provider_config": self.session_config or None}
