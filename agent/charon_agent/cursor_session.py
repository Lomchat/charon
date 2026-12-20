"""Cursor backend (`kind='cursor'`, §14.103).

The official SDK supplies persistent agents, per-turn usage, and runtime model
selection. Safety is a ladder: `plan`, `ask`, `sandbox`, `agent`, `force`. Sandbox,
auto-review and the approval handler (`LocalAgentOptions.on_tool_approval`,
cursor-sdk >= 1.6.1) are construction options; `_rebuild_agent_if_stale` resumes
the same agent id before the next turn when one changes. The handler turns what
the run would ask (or refuse) into Charon permission cards. `claude_session_id`
stores that Cursor agent id.
"""
from __future__ import annotations

import asyncio
import dataclasses
import re
import enum
import json
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from .cursor_runtime import (
    CURSOR_AVAILABLE,
    CURSOR_IMPORT_ERROR,
    CURSOR_SDK_VERSION,
    effective_api_key,
    legacy_store_config,
    require_sdk,
    state_root,
)

# `Agent.create` REQUIRES a model for a local agent, so a session with none
# configured still has to name one. `default` is the account's own choice —
# verified against a live catalog, unlike the plausible-looking `auto-smart`
# from the docs, which the backend rejects with `invalid_argument`. Pinning a
# concrete id here would age out instead; this one delegates.
DEFAULT_MODEL = "default"

# Charon's mode ladder → what the SDK actually receives. `mode` is the only
# knob the SDK calls a mode; the other two rungs are a sandbox flag and a
# per-send force, which is why this mapping exists in one place instead of
# being re-derived at each call site.
MODES: dict[str, dict[str, Any]] = {
    "plan":    {"sdk_mode": "plan",  "sandbox": False, "force": False, "auto_review": True,  "ask": False},
    # `ask`: no sandbox, no reviewer ⇒ the run asks for EVERY shell/write/
    # delete/outside read/MCP call, and the handler turns each into a card.
    "ask":     {"sdk_mode": "agent", "sandbox": False, "force": False, "auto_review": False, "ask": True},
    "sandbox": {"sdk_mode": "agent", "sandbox": True,  "force": False, "auto_review": True,  "ask": True},
    "agent":   {"sdk_mode": "agent", "sandbox": False, "force": False, "auto_review": True,  "ask": True},
    "force":   {"sdk_mode": "agent", "sandbox": False, "force": True,  "auto_review": False, "ask": False},
}
DEFAULT_MODE = "agent"
# A card nobody answers in time rejects the call (the run goes on without it).
GATE_TIMEOUT_S = 600.0
# What the model reads when the human says no without a reason.
DENY_TEXT = "The user denied this action in Charon. Do not retry it; ask what to do instead."


def sdk_supports_tool_approval() -> bool:
    """`LocalAgentOptions.on_tool_approval` exists from cursor-sdk 1.6.1."""
    try:
        sdk = require_sdk()
        return "on_tool_approval" in {f.name for f in dataclasses.fields(sdk.LocalAgentOptions)}
    except Exception:
        return False


def _decode_params(query: str | None) -> dict[str, str]:
    """`effort=high&thinking=true` → a dict. Malformed pairs are skipped."""
    out: dict[str, str] = {}
    for chunk in (query or "").split("&"):
        key, sep, value = chunk.partition("=")
        key, value = key.strip(), value.strip()
        if sep and key and value:
            out[key] = value
    return out


def parse_model(spec: str | None, effort: str | None = None) -> Any:
    """Turn Charon's stored model + effort into an SDK `ModelSelection`.

    Cursor's reasoning knob is a per-model PARAMETER, not a global effort
    level, so a selection is a model id AND the values it was picked with. The
    two Charon columns carry that pair: `model` is the id, `effort` is the
    parameter set (`effort=high&thinking=true`).

    Parameters may also appear in a model-id `?…` suffix. The effort column
    wins duplicate keys; an empty set lets the SDK choose the default variant.
    """
    sdk = require_sdk()
    raw = (spec or "").strip() or DEFAULT_MODEL
    model_id, _, query = raw.partition("?")
    model_id = model_id.strip() or DEFAULT_MODEL
    params = _decode_params(query)
    params.update(_decode_params(effort))
    if not params:
        return model_id
    return sdk.ModelSelection(
        id=model_id,
        params=[sdk.ModelParameterValue(id=k, value=v) for k, v in sorted(params.items())],
    )


class CursorSession:
    kind = "cursor"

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
        # The Cursor agent id. Named for the column it lands in, which predates
        # every backend but the first (§14.59).
        self.claude_session_id = claude_session_id
        self.model = model or None
        # No fallback model here — accepted and ignored so the common start/
        # resume path stays one shape for every provider. EFFORT is real: it
        # holds this model's parameter set (`effort=high&thinking=true`), which
        # is where Cursor puts what the others call a reasoning level.
        self.fallback_model = None
        self.effort = effort or None
        self.status = "starting"
        self.session_config = dict(session_config or {})
        self._peer_mcp = peer_mcp
        self._emit_to_server = emit
        self._on_state_change = on_state_change

        self._client: Any = None
        self._agent: Any = None
        self._run: Any = None
        self._main_task: Optional[asyncio.Task] = None
        self._stdin_queue: asyncio.Queue = asyncio.Queue()
        self._error_msg: Optional[str] = None
        # Shared lifecycle fields required by server.py and its contract test.
        self._stopped = asyncio.Event()
        self._ready_evt = asyncio.Event()
        self._session_id_emitted = False
        # Claude/Codex hold a client context and a mirrored CLI title; Cursor
        # has neither, but the attributes must EXIST because the shared rewind
        # path resets them by name.
        self._client_ctx: Any = None
        self._cli_title_value: Optional[str] = None
        self._effective_model: Optional[str] = None
        self._saw_text_delta = False
        # The run's own ERROR status text. A run the backend refuses (a model
        # parameter it does not declare, §14.103) ends with an EMPTY
        # `RunResult.result`; the reason rides only this stream message.
        self._run_status_error: Optional[str] = None
        self._active_peer_request_id: Optional[str] = None
        # A peer request steered into a run another input opened: that run's
        # stop stays its opener's (§14.93).
        self._peer_shared_turn = False
        # The account has no steering (cursor-sdk FeatureUnavailableError):
        # mid-run messages queue for the rest of this session object.
        self._steer_unavailable = False
        # The live run is a compaction (`agent.summarize()`): never steered.
        self._run_is_summary = False
        # Hub inputs steered into the live run, oldest first:
        # [client_message_id, text, announced]. `inputs_taken` names one when
        # the run appends it to the conversation (`user-message-appended`,
        # matched by text) — or at once (announced) until this process has
        # seen the SDK say so for a steer (`_append_echo`): no wait on a
        # signal that may never come. `_turn_inputs`: this run's `stop.inputs`.
        self._steered: list[list[Any]] = []
        self._append_echo = False
        self._turn_inputs: list[str] = []
        self._turn_opening_text: Optional[str] = None
        # Construction inputs the LIVE agent object was built with, so the turn
        # loop can tell a per-send change (model, mode) from one that needs the
        # agent rebuilt (the sandbox). See _construction_signature.
        self._agent_signature: Optional[str] = None
        # Open approval cards: gate id → future of {"allow", "message"} (None =
        # cancelled). The SDK waits on each one, so every exit path resolves them.
        self._gates: dict[str, asyncio.Future] = {}
        self._approval_notice_sent = False

    # ── plumbing ────────────────────────────────────────────────────────────

    def _emit(self, event: str, **fields: Any) -> None:
        msg = {"event": event, "session_id": self.session_id}
        msg.update(fields)
        if self._active_peer_request_id:
            msg["_peer_request_id"] = self._active_peer_request_id
            if self._peer_shared_turn and event == "stop":
                msg["_peer_shared"] = True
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

    @staticmethod
    def _json_safe(value: Any, _depth: int = 0) -> Any:
        """Coerce SDK objects to JSON-native data.

        Same rule as Codex (§14.59): an event carrying a dataclass or a Path
        crashes the writer at broadcast time, far from here. Bounded depth so a
        self-referencing structure cannot hang the loop.
        """
        if _depth > 6:
            return "…"
        if value is None or isinstance(value, (str, int, float, bool)):
            return value
        # ⚠ Before `__dict__`: an Enum member's only attributes are `_name_` /
        # `_value_`, which the private-key filter below drops — so every status
        # and error CODE the SDK types as an enum serialised as `{}`.
        if isinstance(value, enum.Enum):
            return CursorSession._json_safe(value.value, _depth + 1)
        if isinstance(value, Path):
            return str(value)
        if isinstance(value, dict):
            return {str(k): CursorSession._json_safe(v, _depth + 1) for k, v in value.items()}
        if isinstance(value, (list, tuple, set)):
            return [CursorSession._json_safe(v, _depth + 1) for v in value]
        for attr in ("model_dump", "to_dict", "_asdict"):
            fn = getattr(value, attr, None)
            if callable(fn):
                try:
                    return CursorSession._json_safe(fn(), _depth + 1)
                except Exception:
                    break
        if hasattr(value, "__dict__"):
            return {
                str(k): CursorSession._json_safe(v, _depth + 1)
                for k, v in vars(value).items() if not str(k).startswith("_")
            }
        return str(value)

    # ── construction ────────────────────────────────────────────────────────

    def _mode_spec(self) -> dict[str, Any]:
        return MODES.get(self.permission_mode, MODES[DEFAULT_MODE])

    def _tool_lists(self) -> dict[str, Any]:
        """Built-in tool allow/deny lists.

        ⚠ These live on `AgentOptions`, NOT on `LocalAgentOptions` — that one is
        a frozen dataclass, so passing them there is a `TypeError` at
        construction, i.e. a session that cannot start at all the moment anyone
        configures a tool list.
        """
        cfg = self.session_config
        out: dict[str, Any] = {}
        tools = cfg.get("tools")
        if isinstance(tools, list) and tools:
            out["tools"] = [str(t) for t in tools]
        denied = cfg.get("disallowedTools")
        if isinstance(denied, list) and denied:
            out["disallowed_tools"] = [str(t) for t in denied]
        return out

    def _local_options(self) -> dict[str, Any]:
        sdk = require_sdk()
        spec = self._effective_spec()
        cfg = self.session_config
        auto_review = cfg.get("autoReview")
        if not isinstance(auto_review, bool):
            auto_review = spec["auto_review"]
        sources = cfg.get("settingSources")
        # No `store` override: only create/resume can carry one on the wire, so
        # a private store makes a session's conversation invisible to the import
        # list and to archive, which have no store field at all. The CWD selects
        # the SDK's own per-workspace store — see cursor_runtime.workspace_ref.
        opts: dict[str, Any] = {
            "cwd": self.cwd,
            "auto_review": bool(auto_review),
        }
        # ⚠ EXCEPT for an agent that predates that rule: it lives in the old
        # private JSONL store, and the default store has never heard of it, so
        # resuming without the override answers AgentNotFoundError and the
        # conversation reads as lost. The two store formats are JSONL vs a
        # private SQLite schema, so there is nothing to migrate — the old ones
        # are read where they are. Scoped to ids the legacy index really lists,
        # so a new agent never inherits the override.
        legacy = legacy_store_config(sdk, self.claude_session_id)
        if legacy is not None:
            opts["store"] = legacy
        if isinstance(sources, list):
            opts["setting_sources"] = [str(s) for s in sources if isinstance(s, str)]
        if spec["sandbox"]:
            opts["sandbox_options"] = sdk.SandboxOptions(enabled=True)
        if self._approval_handler_on():
            opts["on_tool_approval"] = self._on_tool_approval
        return opts

    def _approval_handler_on(self) -> bool:
        return bool(self._mode_spec()["ask"]) and sdk_supports_tool_approval()

    def _effective_spec(self) -> dict[str, Any]:
        """The mode's spec, degraded on an SDK without the approval handler:
        `ask` then behaves as `agent` (reviewer on, nothing asks and hangs) and
        says so once."""
        spec = self._mode_spec()
        if spec["ask"] and not sdk_supports_tool_approval():
            if self.permission_mode == "ask" and not self._approval_notice_sent:
                self._approval_notice_sent = True
                self._emit("provider_notice", provider="cursor", kind="approval",
                           summary="This box's cursor-sdk is older than 1.6.1 and cannot ask for "
                                   "approval; the session runs in agent mode until it updates")
            if self.permission_mode == "ask":
                return MODES["agent"]
        return spec

    def _construction_signature(self) -> str:
        """Construction-only inputs for the live agent.

        Mode-derived sandbox and auto-review stay here so changing either
        rebuilds before the next prompt. Explicit config overrides still win.
        """
        spec = self._effective_spec()
        cfg = self.session_config
        return repr((
            bool(spec["sandbox"]),
            self._approval_handler_on(),
            cfg.get("autoReview") if isinstance(cfg.get("autoReview"), bool) else spec["auto_review"],
            cfg.get("settingSources") if isinstance(cfg.get("settingSources"), list) else None,
            sorted(self._tool_lists().items()),
        ))

    def _mcp_servers(self) -> dict[str, Any] | None:
        """Charon's peer bus, passed INLINE.

        Inline rather than written into `~/.cursor/mcp.json`: that file belongs
        to the box's human (and its project twin is often committed to their
        repo), and a hub must not edit either to wire its own transport. The
        SDK takes the server per agent, which is exactly the scope we want.
        """
        if not self._peer_mcp:
            return None
        sdk = require_sdk()
        command = self._peer_mcp.get("command")
        args = self._peer_mcp.get("args") or []
        if not command:
            return None
        return {
            "charon_peer": sdk.StdioMcpServerConfig(
                command=str(command), args=[str(a) for a in args],
            ),
        }

    def _agent_options(self) -> Any:
        sdk = require_sdk()
        opts: dict[str, Any] = {
            "local": sdk.LocalAgentOptions(**self._local_options()),
            "mode": self._mode_spec()["sdk_mode"],
            # Required for a local agent, so never left to chance.
            "model": parse_model(self.model, self.effort),
            **self._tool_lists(),
        }
        key = effective_api_key(self.session_config.get("accountProfile"))
        if key:
            opts["api_key"] = key
        if self.name:
            opts["name"] = self.name
        mcp = self._mcp_servers()
        if mcp:
            opts["mcp_servers"] = mcp
        return sdk.AgentOptions(**opts)

    # ── lifecycle ───────────────────────────────────────────────────────────

    async def start(self) -> None:
        if self._main_task is not None:
            return
        if not CURSOR_AVAILABLE:
            self.status = "error"
            self._error_msg = f"cursor-sdk not importable: {CURSOR_IMPORT_ERROR}"
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
            await self._save_state()
            return
        self._main_task = asyncio.create_task(self._run_loop(), name=f"cursor-{self.session_id}")

    async def _run_loop(self) -> None:
        sdk = require_sdk()
        try:
            self._client = await sdk.AsyncClient.launch_bridge(
                workspace=self.cwd,
                state_root=str(state_root()),
                timeout=60,
            )
        except Exception as e:
            await self._fail(f"could not start the Cursor runtime: {e}")
            return

        if not effective_api_key(self.session_config.get("accountProfile")):
            # Say the useful thing before the SDK says the confusing one
            # (`ConfigurationError: missing_api_key`, which reads as a
            # misconfiguration rather than "click Sign in").
            await self._fail(
                "not signed in to Cursor on this VPS — use the Cursor sign-in link",
                auth=True,
            )
            return
        try:
            options = self._agent_options()
            if self.claude_session_id:
                # Resume preserves the provider conversation across restarts.
                self._agent = await sdk.AsyncAgent.resume(
                    self.claude_session_id, options, client=self._client,
                )
            else:
                self._agent = await sdk.AsyncAgent.create(options, client=self._client)
                agent_id = getattr(self._agent, "agent_id", None)
                if isinstance(agent_id, str) and agent_id:
                    self.claude_session_id = agent_id
                    if not self._session_id_emitted:
                        self._emit("session_id", claude_session_id=agent_id)
                        self._session_id_emitted = True
            self._agent_signature = self._construction_signature()
        except Exception as e:
            # An unauthenticated box reports a typed AuthenticationError; the
            # hub turns that into a provider Sign-in card (§14.68) rather than
            # a mystery failure.
            await self._fail(f"{type(e).__name__}: {e}", auth=_is_auth_error(e))
            return

        # Announce the model BEFORE the first turn: the per-message chip and the
        # header both read `effective_model`, and Cursor has no init frame that
        # reliably carries it. Without this the bubble says "assistant" with no
        # attribution at all, which on a hub running three backends is the one
        # thing a transcript must never be vague about.
        resolved = self.model or DEFAULT_MODEL
        if resolved != self._effective_model:
            self._effective_model = resolved
            self._emit("effective_model", model=resolved)
        self._set_status("active")
        self._ready_evt.set()
        self._emit("ready")
        await self._save_state()

        while True:
            item = await self._stdin_queue.get()
            if item is None:
                break
            try:
                await self._do_turn(item)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self._emit("error", msg=f"{type(e).__name__}: {e}",
                           fatal=_is_auth_error(e))
                self._emit("stop", subtype="error", inputs=self._close_turn_inputs())
                if self.status not in ("sleeping", "killed"):
                    self._set_status("active")

    async def _fail(self, msg: str, *, auth: bool = False) -> None:
        # Release the gate first: a caller blocked on `_ready_evt` must learn
        # about the failure now, not after its own timeout.
        self._ready_evt.set()
        self.status = "error"
        self._error_msg = msg
        self._emit("error", msg=msg, fatal=True, **({"kind": "authentication"} if auth else {}))
        self._emit("status", status="error")
        await self._save_state()
        await self._close_client()

    async def _close_client(self) -> None:
        agent, client = self._agent, self._client
        self._agent = self._client = None
        for obj, meth in ((agent, "close"), (client, "aclose")):
            if obj is None:
                continue
            try:
                res = getattr(obj, meth)()
                if asyncio.iscoroutine(res):
                    await asyncio.wait_for(res, timeout=10.0)
            except Exception:
                pass

    async def stop(self, *, mark: str = "sleeping") -> None:
        self.status = mark
        self._emit("status", status=mark)
        self._stopped.set()
        self._cancel_gates()
        await self._stdin_queue.put(None)
        if self._main_task is not None:
            try:
                await asyncio.wait_for(self._main_task, timeout=20.0)
            except Exception:
                self._main_task.cancel()
        self._main_task = None
        await self._close_client()
        await self._save_state()

    async def force_stop(self) -> None:
        """Cancel without waiting for the SDK to unwind.

        The session becomes resumable immediately; the cancelled task may keep
        living until the bridge returns, so `_close_client` runs after the
        cancellation rather than inside it.
        """
        self.status = "sleeping"
        self._emit("status", status="sleeping")
        self._stopped.set()
        self._cancel_gates()
        run = self._run
        if run is not None:
            try:
                await asyncio.wait_for(run.cancel(), timeout=5.0)
            except Exception:
                pass
        if self._main_task is not None:
            self._main_task.cancel()
            self._main_task = None
        await self._close_client()
        await self._save_state()

    # ── turns ───────────────────────────────────────────────────────────────

    async def send_input(self, content: str, *, peer_request_id: str | None = None,
                         client_message_id: str | None = None) -> dict[str, Any]:
        """→ `tracked`: an `inputs_taken` names the input once the run has it
        (steered: see `_steered`; queued: the run it opens)."""
        if self.status not in ("active", "thinking", "starting"):
            raise RuntimeError(f"session {self.session_id} not running (status={self.status})")
        cmid = client_message_id if isinstance(client_message_id, str) and client_message_id else None
        if await self._try_steer(content, peer_request_id, cmid):
            return {"tracked": cmid is not None}
        await self._stdin_queue.put({"content": content, "peer_request_id": peer_request_id,
                                     "client_message_id": cmid})
        return {"tracked": cmid is not None}

    def _note_inputs_taken(self, cmids: list[str]) -> None:
        if cmids:
            self._turn_inputs.extend(cmids)
            self._emit("inputs_taken", client_message_ids=cmids)

    def _note_user_appended(self, message: Any) -> None:
        """The run appended a user message to its conversation: the steered
        input with that text is read (its own opening text is not a steer)."""
        text = _plain_text(message)
        if not text:
            return
        if self._turn_opening_text is not None and text == self._turn_opening_text:
            self._turn_opening_text = None
            return
        at = next((i for i, e in enumerate(self._steered) if e[1] == text), None)
        if at is None:
            at = next((i for i, e in enumerate(self._steered) if e[1] and e[1] in text), None)
        if at is None:
            return
        cmid, _, announced = self._steered.pop(at)
        self._append_echo = True
        if not announced:
            self._note_inputs_taken([cmid])

    def _close_turn_inputs(self) -> list[str]:
        """This run's `stop.inputs`: a steered input it never announced is
        read by now (the run had it)."""
        left = [e[0] for e in self._steered if not e[2]]
        self._steered.clear()
        self._note_inputs_taken(left)
        took, self._turn_inputs = self._turn_inputs, []
        return took

    async def _try_steer(self, content: str, peer_request_id: str | None,
                         cmid: str | None = None) -> bool:
        """A message sent while a run works joins THAT run (`run.steer`,
        cursor-sdk ≥ 1.4), like a Claude or Codex message mid-turn. False ⇒
        the caller queues it as the next turn, as before steering existed.

        Never steered: a compaction run, a message with others already queued
        (order), anything into a run a peer request owns (its reply must not
        answer someone else). A steer is
        never retried: an error of unknown outcome is raised, not queued, so
        the text cannot reach the agent twice."""
        run = self._run
        steer = getattr(run, "steer", None) if run is not None else None
        if (not callable(steer) or self._run_is_summary or self._steer_unavailable
                or not self._stdin_queue.empty() or self._active_peer_request_id):
            return False
        # Recorded BEFORE the await: the run may append it first.
        entry = [cmid, _plain_text(content), False] if cmid else None
        if entry:
            self._steered.append(entry)

        def drop() -> None:
            if entry in self._steered:
                self._steered.remove(entry)
        try:
            outcome = await steer(content)
        except Exception as e:
            drop()
            name = type(e).__name__
            if name == "FeatureUnavailableError":
                # The account has no steering: nothing was delivered.
                self._steer_unavailable = True
                return False
            if name == "RateLimitError":
                return False  # documented as not delivered
            raise RuntimeError(f"steer failed ({name}: {e}); delivery unknown, not resent")
        if outcome == "revert_to_followup":
            drop()
            return False
        if outcome == "complete_delivered" and peer_request_id and run is self._run:
            # The reply is this run's text from here on (§14.93).
            self._active_peer_request_id = peer_request_id
            self._peer_shared_turn = True
        # `complete_delivered`, or a cloud `SteerQueued` (already queued by the
        # provider: never send it again). Read at once unless this process
        # knows the run says when it appends a steer — or a queued follow-up.
        if entry and entry in self._steered and (outcome != "complete_delivered" or not self._append_echo):
            entry[2] = True
            if outcome != "complete_delivered":
                drop()
            self._note_inputs_taken([cmid])
        return True

    async def compact(self) -> dict[str, Any]:
        """Summarize the conversation (`agent.summarize()`, cursor-sdk ≥ 1.4),
        queued like a turn so it never meets a running one."""
        if self._agent is None:
            raise RuntimeError("Cursor agent is not running")
        if not callable(getattr(self._agent, "summarize", None)):
            raise RuntimeError("this cursor-sdk cannot summarize; update it")
        await self._stdin_queue.put({"compact": True})
        return {"ok": True}

    async def _do_compact(self) -> None:
        self._active_peer_request_id = None
        self._run_status_error = None
        self._set_status("thinking")
        self._emit("compacting", active=True)
        result: Any = None
        try:
            run = await self._agent.summarize()
            self._run, self._run_is_summary = run, True
            async for msg in run.stream():
                mtype = getattr(msg, "type", None)
                if mtype == "status" and str(getattr(msg, "status", "") or "").upper() == "ERROR":
                    text = getattr(msg, "message", None)
                    if isinstance(text, str) and text.strip():
                        self._run_status_error = text.strip()
            result = await run.wait()
            status = str(getattr(result, "status", "") or "")
            if status == "error":
                detail = _error_text(
                    self._json_safe(getattr(result, "result", None)) or self._run_status_error)
                self._emit("error", msg=f"compaction failed: {detail}", fatal=False)
                self._emit("stop", subtype="error")
            elif status == "cancelled":
                self._emit("stop", subtype="cancelled")
            else:
                self._emit("compaction", trigger="manual")
                self._emit("stop")
        finally:
            self._run, self._run_is_summary = None, False
            self._emit("compacting", active=False)
            if self.status == "thinking":
                self._set_status("active")
        if result is not None:
            await self._emit_final_usage(result)

    async def _rebuild_agent_if_stale(self) -> None:
        """Resume the same agent id when a construction option changes.

        Resume replaces the bridge's handle; closing the old Python handle would
        close the replacement too. A failure aborts the turn because the pending
        change may tighten tool access.
        """
        if self._agent is None or self._agent_signature == self._construction_signature():
            return
        if not self.claude_session_id or self._client is None:
            return
        sdk = require_sdk()
        options = self._agent_options()
        self._agent = await sdk.AsyncAgent.resume(
            self.claude_session_id, options, client=self._client,
        )
        self._agent_signature = self._construction_signature()

    def _send_options(self) -> dict[str, Any]:
        sdk = require_sdk()
        spec = self._mode_spec()
        options: dict[str, Any] = {
            "on_delta": self._on_delta,
            "mode": spec["sdk_mode"],
            # Clearing both fields must reset a previously explicit agent model.
            "model": parse_model(self.model, self.effort),
        }
        if spec["force"]:
            options["local"] = sdk.LocalSendOptions(force=True)
        return options

    async def _do_turn(self, item: dict[str, Any]) -> None:
        sdk = require_sdk()
        if self._agent is None:
            raise RuntimeError("session not running")
        if item.get("compact"):
            await self._do_compact()
            return
        self._active_peer_request_id = item.get("peer_request_id")
        self._peer_shared_turn = False
        self._saw_text_delta = False
        self._run_status_error = None
        self._set_status("thinking")
        # Read now: the run it opens answers it (or fails for it).
        self._turn_inputs = []
        self._turn_opening_text = _plain_text(item["content"])
        cmid = item.get("client_message_id")
        if isinstance(cmid, str) and cmid:
            self._note_inputs_taken([cmid])
        await self._rebuild_agent_if_stale()

        run = await self._agent.send(item["content"], sdk.SendOptions(**self._send_options()))
        self._run = run
        result: Any = None
        try:
            async for msg in run.stream():
                self._on_message(msg)
            result = await run.wait()
            self._on_result(result)
        finally:
            self._cancel_gates()
            self._run = None
            self._active_peer_request_id = None
            self._peer_shared_turn = False
            if self.status == "thinking":
                self._set_status("active")
        # Billing lookup follows stop so it cannot delay turn completion.
        if result is not None:
            await self._emit_final_usage(result)

    def _on_delta(self, update: Any) -> None:
        """Live deltas. Sync by contract — the SDK calls it inline."""
        try:
            kind = getattr(update, "type", None) or (
                update.get("type") if isinstance(update, dict) else None)
            if kind == "text-delta":
                text = getattr(update, "text", None) or ""
                if text:
                    self._saw_text_delta = True
                    self._emit("assistant_text", delta=text)
            elif kind == "thinking-delta":
                text = getattr(update, "text", None) or ""
                if text:
                    self._emit("thinking", text=text)
            elif kind == "user-message-appended":
                self._note_user_appended(getattr(update, "user_message", None) or (
                    update.get("userMessage") if isinstance(update, dict) else None))
            elif kind == "shell-tool-call-delta":
                # A running command's output (cursor-sdk 1.5): `call_id` is the
                # `tool_call` message's own id, so it lands in that card live,
                # as Codex's `outputDelta` does.
                call_id = getattr(update, "call_id", None) or ""
                content = getattr(update, "content", None) or ""
                if call_id and content:
                    self._emit("tool_progress", tool_use_id=str(call_id), delta=str(content))
        except Exception:
            traceback.print_exc()

    def _on_message(self, msg: Any) -> None:
        try:
            mtype = getattr(msg, "type", None) or (
                msg.get("type") if isinstance(msg, dict) else None)
            if mtype == "assistant":
                # The deltas already streamed this text; re-emitting it would
                # double the bubble. Only speak when no delta arrived (a
                # transport that skipped the callback).
                if self._saw_text_delta:
                    return
                content = getattr(msg, "message", None)
                text = _assistant_text(content)
                if text:
                    self._emit("assistant_text", delta=text)
            elif mtype == "tool_call":
                self._on_tool(msg)
            elif mtype == "user":
                # Never a bubble (the hub wrote the input); a steer's echo.
                self._note_user_appended(getattr(msg, "message", None))
            elif mtype == "usage":
                usage = self._json_safe(getattr(msg, "usage", None)) or {}
                # SDKUsageMessage is per turn; run.usage has already accumulated
                # it before yielding the message. Use the run total for speed.
                run = getattr(self, "_run", None)
                cumulative = self._json_safe(getattr(run, "usage", None)) if run is not None else None
                if isinstance(cumulative, dict):
                    usage["_sdk_output_tokens"] = cumulative.get("output_tokens")
                self._emit_usage(usage, final=False)
            elif mtype == "status":
                if str(getattr(msg, "status", "") or "").upper() == "ERROR":
                    text = getattr(msg, "message", None)
                    if isinstance(text, str) and text.strip():
                        self._run_status_error = text.strip()
            elif mtype == "system":
                model = getattr(msg, "model", None)
                model_id = getattr(model, "id", None) if model is not None else None
                if isinstance(model_id, str) and model_id and model_id != self._effective_model:
                    self._effective_model = model_id
                    self._emit("effective_model", model=model_id)
        except Exception:
            traceback.print_exc()

    def _on_tool(self, msg: Any) -> None:
        call_id = str(getattr(msg, "call_id", "") or "")
        name = str(getattr(msg, "name", "") or "tool")
        status = str(getattr(msg, "status", "") or "")
        if not call_id:
            return
        if status == "running":
            self._emit("tool_use", id=call_id, name=name,
                       input=self._json_safe(getattr(msg, "args", None)))
            return
        result = self._json_safe(getattr(msg, "result", None))
        if not isinstance(result, str):
            try:
                import json as _json
                result = _json.dumps(result, ensure_ascii=False)[:64_000]
            except Exception:
                result = str(result)[:64_000]
        self._emit("tool_result", tool_use_id=call_id, content=result,
                   is_error=status == "error")

    def _emit_usage(self, usage: dict[str, Any], *, final: bool, duration_ms: int | None = None,
                    cost_usd: float | None = None) -> None:
        payload: dict[str, Any] = {
            "output_tokens": int(usage.get("output_tokens") or 0),
            "input_tokens": int(usage.get("input_tokens") or 0),
            "cache_read_tokens": int(usage.get("cache_read_tokens") or 0),
            "cache_write_tokens": int(usage.get("cache_write_tokens") or 0),
        }
        if "_sdk_output_tokens" in usage:
            payload["_sdk_output_tokens"] = usage["_sdk_output_tokens"]
        if final:
            payload["final"] = True
        if duration_ms is not None:
            payload["duration_ms"] = duration_ms
        if cost_usd is not None:
            payload["cost_usd"] = cost_usd
        self._emit("usage", **payload)

    async def _turn_cost_usd(self) -> float | None:
        """Best-effort cost of the latest run, queried after turn completion.

        Use the last run's raw cost, then charged cost. The top-level total is
        cumulative and must not be persisted as another per-turn amount.
        """
        agent = self._agent
        if agent is None:
            return None
        try:
            usage = await asyncio.wait_for(agent.get_usage(), timeout=10.0)
        except Exception:
            return None
        runs = getattr(usage, "runs", None) or []
        cost = getattr(runs[-1], "cost", None) if runs else None
        if cost is None:
            # No per-run breakdown: report nothing rather than the cumulative
            # total, which the hub would add to every previous turn.
            return None
        for field in ("raw_cost_cents", "charged_cents"):
            cents = getattr(cost, field, None)
            if isinstance(cents, (int, float)) and cents > 0:
                return round(float(cents) / 100.0, 6)
        # A genuine zero (fully cached, or a free model) is still an answer.
        return 0.0

    async def _emit_final_usage(self, result: Any) -> None:
        """The one `final:true` usage frame, with its dollar figure attached.

        Exactly one per turn: the hub persists `final:true` as a single
        `turn_usage` row (§6), so a second frame would double the accounting.
        """
        try:
            usage = self._json_safe(getattr(result, "usage", None)) or {}
            if not usage:
                return
            self._emit_usage(usage, final=True,
                             duration_ms=getattr(result, "duration_ms", None),
                             cost_usd=await self._turn_cost_usd())
        except Exception:
            traceback.print_exc()

    def _on_result(self, result: Any) -> None:
        status = str(getattr(result, "status", "") or "")
        # The run reports which model actually answered — with `default` (or the
        # router) the configured id is a request, not the outcome. Emitting on
        # CHANGE only keeps the flush ordering rule of §6: earlier text is never
        # relabelled by a later switch.
        model = getattr(result, "model", None)
        model_id = getattr(model, "id", None) if model is not None else None
        if isinstance(model_id, str) and model_id and model_id != self._effective_model:
            self._effective_model = model_id
            self._emit("effective_model", model=model_id)
        if status == "error":
            # A failed TURN is not a broken SESSION (§14.68): report it as an
            # error stop and stay connected so the next prompt can recover.
            # RunResult exposes failed-run detail in `result`; cursor-sdk 1.x
            # has no `error` field on that type. A refused run leaves it empty
            # and says why in its ERROR status message instead.
            detail = _error_text(
                self._json_safe(getattr(result, "result", None)) or self._run_status_error
                or getattr(result, "error_message", None))
            if "invalid parameters" in detail.lower():
                sent = _sent_parameters(self.model, self.effort)
                if sent:
                    detail += f" — sent {sent}; choose the effort again for this model"
            # A non-fatal `error` carries the human half: the hub reads it as
            # `pendingAgentError` and puts it in the durable blocking-error row,
            # instead of the generic "the turn ended with an API error".
            self._emit("error", msg=detail, fatal=False)
            # ⚠ `kind`, not `error`: the hub's contract is a typed kind string
            # (`types.ts § turn_error`), and it tests it with /auth/i to flag a
            # lapsed credential. Emitted under any other name, an expired Cursor
            # key never flipped `cursorLoggedIn=0` and no Sign-in card appeared.
            self._emit("turn_error", kind=_turn_error_kind(detail, getattr(result, "error_code", None)))
            self._emit("stop", subtype="error", inputs=self._close_turn_inputs())
        elif status == "cancelled":
            self._emit("stop", subtype="cancelled", inputs=self._close_turn_inputs())
        else:
            self._emit("stop", inputs=self._close_turn_inputs())

    async def interrupt(self) -> None:
        run = self._run
        if run is None:
            return
        self._cancel_gates()
        try:
            await run.cancel()
            self._emit("interrupted")
        except Exception as e:
            self._emit("error", msg=f"interrupt: {e}")

    # ── settings ────────────────────────────────────────────────────────────

    async def set_permission_mode(self, mode: str) -> None:
        if mode not in MODES:
            mode = DEFAULT_MODE
        self.permission_mode = mode
        # Applies to the NEXT turn, and that is a promise the turn loop keeps:
        # `mode` and `force` ride every send, while the SANDBOX is a
        # construction option — so `_rebuild_agent_if_stale` re-creates the
        # agent on the same id before the next prompt (§14.103). Announcing a
        # deferred change instead would be honest but useless: nothing in the
        # UI applies a pending MODE.
        self._emit("mode_changed", mode=mode, applied_at_next_start=False)
        await self._save_state()

    async def set_model(self, model: str | None, fallback_model: str | None = None) -> None:
        self.model = model or None
        # Sent with every turn, so a change lands on the next one — no restart,
        # unlike Claude's effort (§14.35).
        self._emit("model_changed", model=self.model, fallback_model=None,
                   applied_at_next_start=False)
        await self._save_state()

    async def set_effort(self, effort: str | None) -> None:
        self.effort = effort or None
        # Sent with every turn like the model, so a change lands on the next one
        # — no restart, unlike Claude's effort (§14.35).
        self._emit("effort_changed", effort=self.effort, applied_at_next_start=False)
        await self._save_state()

    async def apply_session_config(self, config: dict[str, Any] | None) -> dict[str, Any]:
        self.session_config = dict(config or {})
        await self._save_state()
        # Same mechanism as the mode: the next turn rebuilds the agent when a
        # construction option moved, so nothing waits for a restart.
        return {"ok": True, "applied_at_next_start": False}

    # ── interactions (none: see the module docstring) ───────────────────────

    def respond_permission(self, perm_id: str, allow: bool, always: bool = False,
                           message: str | None = None) -> bool:
        # No "always": the SDK cannot persist a grant, so the card never offers it.
        # `message` = a refusal's reason for the model (the hub's, §14.119).
        fut = self._gates.pop(perm_id, None)
        if fut is None or fut.done():
            return False
        fut.set_result({"allow": bool(allow), **({"message": message} if message else {})})
        return True

    def _cancel_gates(self) -> None:
        """Resolve every open card as cancelled BEFORE interrupt/close: the SDK
        blocks a bridge thread on each one, and a pending one would stall the
        cancel (or the shutdown) until its timeout."""
        for gate_id, fut in list(self._gates.items()):
            self._emit("interaction_resolved", id=gate_id, kind="permission", outcome="cancelled")
            if not fut.done():
                fut.set_result(None)
        self._gates.clear()

    @staticmethod
    def _approval_card(req: Any) -> tuple[str, dict[str, Any], Optional[str]] | None:
        """SDK approval request → (tool, input, reason) in the vocabulary the
        card already renders (Bash/Write/Read…); None = a kind we do not know."""
        kind = getattr(req, "kind", None)
        reason = getattr(req, "reason", None)
        if kind == "shell":
            return "Bash", {"command": req.command, "cwd": req.working_directory}, reason
        if kind == "write":
            inp: dict[str, Any] = {"file_path": req.path}
            if req.is_new_file:
                inp["new_file"] = True
            inp["diff"] = (req.diff or "")[:6000]
            return "Write", inp, reason
        if kind == "delete":
            return "Delete", {"file_path": req.path}, None
        if kind == "read":
            return "Read", {"file_path": req.path}, reason
        if kind == "mcp":
            return (f"mcp__{req.server_name}__{req.tool_name}",
                    CursorSession._json_safe(dict(req.args or {})), reason)
        return None

    async def _on_tool_approval(self, req: Any) -> Any:
        """The SDK's approval callback, run on THIS loop (the client was
        launched here, so the SDK bridges its thread to us). Always returns a
        decision; every exit path resolves the card."""
        sdk = require_sdk()
        card = self._approval_card(req)
        if card is None or self._stopped.is_set():
            return sdk.ToolRejected("Charon cannot ask the user about this kind of request, so it was not run.")
        tool, inp, reason = card
        gate_id = f"perm-{uuid.uuid4().hex[:16]}"
        fut = asyncio.get_running_loop().create_future()
        self._gates[gate_id] = fut
        self._emit("permission_request", id=gate_id, tool=tool, input=inp,
                   expires_at=int(time.time() + GATE_TIMEOUT_S) + 1,
                   **({"reason": reason.strip()[:2000]} if isinstance(reason, str) and reason.strip() else {}))
        try:
            answer = await asyncio.wait_for(fut, timeout=GATE_TIMEOUT_S)
        except asyncio.TimeoutError:
            self._emit("interaction_resolved", id=gate_id, kind="permission", outcome="expired")
            return sdk.ToolRejected("Nobody answered the approval request in time, so it was not run.")
        except asyncio.CancelledError:
            self._emit("interaction_resolved", id=gate_id, kind="permission", outcome="cancelled")
            raise
        finally:
            self._gates.pop(gate_id, None)
        if answer is None:
            return sdk.ToolRejected("The request was cancelled, so it was not run.")
        if answer.get("allow"):
            return sdk.ToolApproved()
        reason = answer.get("message")
        return sdk.ToolRejected(reason if isinstance(reason, str) and reason.strip() else DENY_TEXT)

    def respond_question(self, q_id: str, answers: Any) -> bool:
        return False

    def respond_exit_plan(self, plan_id: str, approve: bool, mode: str | None = None) -> bool:
        return False

    # ── insight ─────────────────────────────────────────────────────────────

    def identity(self) -> dict[str, Any]:
        return {
            "ok": True,
            "name": self.name,
            "handle": self.handle,
            "cli_title": self.name,
            "native_id": self.claude_session_id,
        }

    # Archive/unarchive are NOT here: `cursor_archive_agent` is a box-level RPC
    # (the import tab archives conversations no session owns), so it lives in
    # `cursor_catalog` and runs on a short-lived bridge. A second copy on this
    # class would be a path nothing calls — and therefore nothing tests.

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
            "sdk_version": CURSOR_SDK_VERSION,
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
            # ⚠ `provider_config` is the key `server.py` READS BACK at boot
            # (`_restore_existing` / `_register_sleeping`); written under any
            # other name the whole construction config — auto-review, the
            # settings scope, the deny list — silently reverted to defaults on
            # every daemon restart.
            "provider_config": self.session_config or None,
        }


def _assistant_text(content: Any) -> str:
    """Pull plain text out of an assistant message, whatever shape it takes."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    blocks = getattr(content, "content", None)
    if blocks is None and isinstance(content, dict):
        blocks = content.get("content")
    if isinstance(blocks, str):
        return blocks
    out: list[str] = []
    for block in blocks or []:
        text = getattr(block, "text", None)
        if text is None and isinstance(block, dict):
            text = block.get("text")
        if isinstance(text, str) and text:
            out.append(text)
    return "".join(out)


def _plain_text(message: Any, _depth: int = 0) -> str:
    """Every `text` (or bare string) in a user message, whatever its shape
    (str, mapping, blocks, SDK objects), whitespace-normalized: how a steered
    input and the message the run appends for it are matched."""
    parts: list[str] = []

    def walk(v: Any, depth: int) -> None:
        if depth > 6 or v is None:
            return
        if isinstance(v, str):
            parts.append(v)
        elif isinstance(v, dict):
            for key in ("text", "content", "message", "blocks", "parts"):
                if key in v:
                    walk(v[key], depth + 1)
        elif isinstance(v, (list, tuple)):
            for x in v:
                walk(x, depth + 1)
        else:
            for key in ("text", "content", "message"):
                x = getattr(v, key, None)
                if x is not None:
                    walk(x, depth + 1)
                    break
    walk(message, _depth)
    return " ".join(" ".join(parts).split())


def _error_text(detail: Any) -> str:
    """One human sentence out of whatever shape the run reported."""
    if isinstance(detail, str) and detail.strip():
        return detail.strip()[:2000]
    if isinstance(detail, dict):
        for key in ("message", "error", "detail", "description"):
            value = detail.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:2000]
        try:
            return json.dumps(detail, ensure_ascii=False)[:2000]
        except Exception:
            pass
    if detail:
        return str(detail)[:2000]
    return "the run failed"


def _sent_parameters(spec: str | None, effort: str | None) -> str:
    """The parameter set `parse_model` sends, as the hub stores it."""
    params = _decode_params((spec or "").partition("?")[2])
    params.update(_decode_params(effort))
    return "&".join(f"{k}={v}" for k, v in sorted(params.items()))


_AUTH_CODES = {"unauthorized", "unauthenticated", "api_key_not_found"}
_LIMIT_CODES = {"rate_limit_exceeded", "usage_limit_exceeded", "resource_exhausted", "rate_limited"}


def _turn_error_kind(text: str, code: Any = None) -> str:
    """The typed `kind` the hub classifies a failed turn on (§14.68).

    The run's own `error_code` (cursor-sdk RunResult) outranks the prose.
    Anything matching /auth/i makes the hub clear `cursorLoggedIn` and offer
    Sign in; `rate_limit` makes it a limit card instead of "Continue".
    """
    if isinstance(code, str) and code:
        normalized = code.removeprefix("SDK_ERROR_CODE_").lower()
        if normalized in _AUTH_CODES:
            return "authentication_failed"
        if normalized in _LIMIT_CODES:
            return "rate_limit"
        if re.fullmatch(r"[a-z0-9_]{1,64}", normalized):
            return normalized
    return "authentication_failed" if _is_auth_text(text) else "turn_failed"


def _is_auth_text(text: str) -> bool:
    lowered = text.lower()
    return any(s in lowered for s in (
        "unauthenticated", "unauthorized", "api key is required", "missing_api_key",
        "requires api_key", "invalid api key", "authenticationerror", "expired",
    ))


def _is_auth_error(exc: Exception) -> bool:
    """Is this the box not being signed in?

    Matched on the SDK's own typed class first; the message check is the
    fallback for an error raised before the typed layer (bridge startup).
    """
    if type(exc).__name__ == "AuthenticationError":
        return True
    text = str(exc).lower()
    # `missing_api_key` is the Python client refusing BEFORE the bridge: on this
    # path it means the box was never signed in, which is an auth problem the
    # user can fix, not a configuration bug they cannot.
    return any(s in text for s in (
        "unauthenticated", "api key is required", "missing_api_key", "requires api_key",
    ))
