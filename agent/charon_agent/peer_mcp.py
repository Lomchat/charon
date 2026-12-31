"""Tiny stdio MCP server exposing Charon's provider-neutral peer bus.

The Claude and Codex SDKs both know how to launch stdio MCP servers.  This
process deliberately contains no provider code: it calls the already-running
Charon daemon over its Unix socket, which owns the live session registry and
therefore is the only place that can route a handle safely.
"""
from __future__ import annotations

import json
import socket
import sys
import time
from typing import Any

# How long a tool call waits for a restarting daemon's socket.
DAEMON_RESTART_WAIT_S = 20.0


PEER_MODEL_INSTRUCTIONS = (
    "This is the authoritative channel for Charon @handles on this VPS. When "
    "the user mentions an @handle or asks you to contact another Charon session, "
    "you MUST call list_sessions and then send_message; do not use provider-native "
    "collaboration tools and never claim a handle is unavailable without listing. "
    "send_message confirms acceptance, not a reply; pass expects_reply false when "
    "no answer is wanted (information, coordination). Use get_message_status, "
    "get_conversation or list_inbox when asked whether a peer answered. Charon "
    "automatically returns the target turn's final answer, so an incoming peer "
    "request should be answered normally; do not send a redundant acknowledgement. "
    "Only contact the peer again for a genuine follow-up and avoid autonomous loops. "
    "start_sub_session opens a NEW Charon session under this one, visible in the "
    "user's Charon sidebar: use it only when the user asks for a Charon session or "
    "sub-session, for work they can open and follow in Charon, or for another "
    "provider than yours (Claude, Codex, Antigravity, Grok Build). A bare \"agent\", \"subagent\" or "
    "\"in parallel\" means your native subagent tool; ordinary coding tasks need "
    "neither. Its final answer arrives later as a <charon-peer-reply>, once its "
    "background work and its own sub-sessions are done (a failure arrives the same "
    "way): end your turn, never poll. "
    "REMINDERS: when the user wants something later or regularly (\"in an hour\", "
    "\"tomorrow at 9\", \"every Monday\"), use schedule_create: at that time Charon "
    "sends your prompt back into THIS conversation, even asleep or with no browser "
    "open. Prefer it to a native scheduler (CronCreate, ScheduleWakeup, which only "
    "run while this process does), and never build one with cron, systemd or a "
    "script. Then tell the user the exact date it returned. Intervals under a day "
    "are not available: say so, never imitate them with chained reminders."
)


def sub_session_instructions(parent_handle: Any) -> str | None:
    """System-prompt paragraph for a session spawned by another one."""
    if not isinstance(parent_handle, str) or not parent_handle:
        return None
    return (
        f"You are a Charon sub-session spawned by @{parent_handle}. Its tasks arrive "
        "as <charon-peer-message>; your final answer is returned to it automatically, "
        "once nothing you started is still running: stop what you no longer need "
        "(servers, watchers) before you finish. You cannot message it while answering "
        "its request, so put questions and blockers in your final answer. Do the work "
        "yourself: start no sub-session unless your task asks for one."
    )
_INSTRUCTIONS = PEER_MODEL_INSTRUCTIONS


def tag_peer_event(msg: dict[str, Any], session: Any) -> None:
    """Stamp a provider event with its peer correlation (consumed by server.py
    § _emit before persistence). `_peer_shared`: the request was folded into a
    turn someone else opened, so that turn's stop stays theirs. Pending: sent,
    not yet read by the provider — none of this turn's events are its reply."""
    active = getattr(session, "_active_peer_request_id", None)
    if active:
        msg["_peer_request_id"] = active
        if getattr(session, "_peer_shared_turn", False) and msg.get("event") == "stop":
            msg["_peer_shared"] = True
        return
    pending = getattr(session, "_peer_pending_id", None)
    if pending:
        msg["_peer_request_pending"] = pending

_TOOLS = [
    {
        "name": "list_sessions",
        "description": (
            "List Charon sessions on this VPS, including their stable @handle, "
            "provider and whether they can currently receive a message. "
            "parent_handle names the session that spawned a row; is_child marks "
            "your own sub-sessions. activity: working (a turn runs), background "
            "(background_tasks still run), waiting (on waiting_on sessions) or idle."
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "send_message",
        "description": (
            "Send a message to another live Charon session by stable handle. "
            "Pass the handle with or without @. The target sees who sent it. An idle "
            "sub-session of yours may be asleep: your message wakes it, with its context."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "handle": {"type": "string", "description": "Target session handle, e.g. api or @api"},
                "message": {"type": "string", "description": "Message or task for the target session"},
                "conversation_id": {
                    "type": "string",
                    "description": "Optional existing conversation id for an explicit follow-up",
                },
                "expects_reply": {
                    "type": "boolean",
                    "description": (
                        "Default true: the target's answer comes back to you. False = information "
                        "only: the target is told not to answer and nothing comes back. Use false "
                        "whenever you would write \"no need to reply\"."
                    ),
                },
            },
            "required": ["handle", "message"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "start_sub_session",
        "description": (
            "Open a NEW, separate Charon session under this one (same VPS, shown in the "
            "user's Charon sidebar; Claude, Codex, Antigravity or Grok Build) and send it `task`. Not your "
            "native subagent tool: use it only when the user asks for a Charon session or "
            "sub-session, something they can follow in Charon, or another provider. "
            "Returns its @handle at once; its final answer arrives later as a "
            "<charon-peer-reply>, once its background work and its own sub-sessions are "
            "done (a failure too), so end your turn instead of polling. Left idle it "
            "falls asleep (send_message wakes it), and is deleted about a day later. Never "
            "more permissions than this session. usage_warning in the result: its plan is "
            "nearly or fully used up, so it may stop before it finishes."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string", "description": "Full instructions for the sub-session"},
                "name": {"type": "string", "description": "Optional display name"},
                "provider": {"type": "string", "enum": ["claude", "codex", "antigravity", "grok"],
                             "description": "Default: same as this session"},
                "account": {"type": "string",
                            "description": "Which of the provider's accounts, by its number (\"2\") or its name, "
                                           "as usage_limits lists them. Default: this session's own account for "
                                           "its provider, else the provider's first"},
                "model": {"type": "string"},
                "effort": {"type": "string"},
                "mode": {"type": "string", "description": "Permission mode, capped at this session's"},
                "cwd": {"type": "string",
                        "description": "Absolute path: this session's cwd (default) or a folder inside it"},
                "unattended": {"type": "boolean",
                               "description": "True when nobody will watch it: its permission requests and "
                                              "questions are refused at once and it carries on without them"},
            },
            "required": ["task"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "usage_limits",
        "description": (
            "The user's accounts, for each provider, and what is left of each one's plan "
            "limits: percent left and reset time of each window. default marks the account "
            "a sub-session takes when you name none. Read it before you hand out long or "
            "parallel work, to pick the provider and the account."
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "interrupt_sub_session",
        "description": (
            "Stop the current turn of one of YOUR sub-sessions (soft interrupt). If its "
            "turn is over but its answer still waits on its background work, stop "
            "waiting: its latest answer comes back now."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"handle": {"type": "string", "description": "Sub-session handle, e.g. api or @api"}},
            "required": ["handle"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True},
    },
    {
        "name": "kill_sub_session",
        "description": (
            "Delete one of YOUR sub-sessions for good: stops it and removes it, its "
            "transcript and its own sub-sessions from Charon. Cannot be undone. Use it "
            "when the sub-session is no longer needed; to only stop a turn, use "
            "interrupt_sub_session."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"handle": {"type": "string", "description": "Sub-session handle, e.g. api or @api"}},
            "required": ["handle"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": False},
    },
    {
        "name": "read_sub_session",
        "description": (
            "Follow one of YOUR sub-sessions (or theirs) without disturbing it: its "
            "state, what it still runs, and its latest messages and tool calls, "
            "newest last. Use it to check on a long task instead of messaging it; "
            "its final answer still comes back on its own."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"handle": {"type": "string", "description": "Sub-session handle, e.g. api or @api"}},
            "required": ["handle"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "get_message_status",
        "description": (
            "Get the authoritative state of one sent or received peer message: "
            "accepted, processing, replied, delivered (read; no reply expected), "
            "failed or timed_out. held: the target's turn is over but `pending` "
            "work it started still runs; `draft` is its latest answer so far."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"message_id": {"type": "string"}},
            "required": ["message_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "get_conversation",
        "description": "Get the correlated messages and replies in one Charon peer conversation.",
        "inputSchema": {
            "type": "object",
            "properties": {"conversation_id": {"type": "string"}},
            "required": ["conversation_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "list_inbox",
        "description": (
            "List recent peer requests and replies involving this session. Use this "
            "instead of guessing whether another session has answered."
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    # The session's own reminders (§14.142), kept and sent by the hub. Nothing
    # here reaches beyond this conversation: no approval asked for them.
    {
        "name": "schedule_create",
        "description": (
            "Set a reminder: at the given time Charon sends `prompt` back into this "
            "conversation, with its whole context, and you answer it here. Survives "
            "sleep, restarts and closed browsers. Give exactly one of in_minutes, at, "
            "or repeat_time (with repeat_days). Returns the exact date: tell it to the "
            "user. If you are busy then, it waits for the end of your turn."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string",
                           "description": "What to do at that time, complete: what to check, where, and what "
                                          "to tell the user"},
                "title": {"type": "string", "description": "A few words the user will recognise it by"},
                "in_minutes": {"type": "integer", "minimum": 1, "description": "Once, this many minutes from now"},
                "at": {"type": "string", "description": "Once, at this local date and time: YYYY-MM-DDTHH:MM"},
                "repeat_time": {"type": "string", "description": "Again and again, at this local time: HH:MM, 24 h"},
                "repeat_days": {"type": "array",
                                "items": {"type": "string", "enum": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]},
                                "description": "With repeat_time: on these days (default: every day)"},
                "timezone": {"type": "string",
                             "description": "IANA zone of at / repeat_time, when the user names a place "
                                            "(\"French time\" = Europe/Paris). Default: the user's own zone"},
            },
            "required": ["prompt"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True,
                        "openWorldHint": False},
    },
    {
        "name": "schedule_list",
        "description": "This conversation's reminders, with their next date and state, and the current time.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True,
                        "openWorldHint": False},
    },
    {
        "name": "schedule_update",
        "description": (
            "Change one of this conversation's reminders: its prompt, title or time "
            "(same fields as schedule_create; a new time re-arms it), or hold it with "
            "paused."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "prompt": {"type": "string"},
                "title": {"type": "string"},
                "in_minutes": {"type": "integer", "minimum": 1},
                "at": {"type": "string", "description": "YYYY-MM-DDTHH:MM"},
                "repeat_time": {"type": "string", "description": "HH:MM, 24 h"},
                "repeat_days": {"type": "array",
                                "items": {"type": "string", "enum": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]}},
                "timezone": {"type": "string", "description": "IANA zone; default: the reminder's own"},
                "paused": {"type": "boolean"},
            },
            "required": ["id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True,
                        "openWorldHint": False},
    },
    {
        "name": "schedule_delete",
        "description": "Cancel one of this conversation's reminders for good.",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string"}},
            "required": ["id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True,
                        "openWorldHint": False},
    },
]


def _agent_call(socket_path: str, method: str, params: dict[str, Any],
                timeout: float = 30.0) -> Any:
    request = {"id": 1, "method": method, "params": params}
    raw = (json.dumps(request, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        # The daemon restarts under live sessions (an agent update, §14.117):
        # its socket is briefly absent. Wait for it rather than fail the tool.
        deadline = time.monotonic() + DAEMON_RESTART_WAIT_S
        while True:
            try:
                sock.connect(socket_path)
                break
            except (FileNotFoundError, ConnectionRefusedError):
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.25)
        sock.sendall(raw)
        chunks = bytearray()
        while b"\n" not in chunks:
            part = sock.recv(65536)
            if not part:
                raise RuntimeError("Charon daemon closed the peer connection")
            chunks.extend(part)
            if len(chunks) > 1_048_576:
                raise RuntimeError("Charon peer response is too large")
    response = json.loads(bytes(chunks).split(b"\n", 1)[0])
    error = response.get("error") if isinstance(response, dict) else None
    if isinstance(error, dict):
        raise RuntimeError(str(error.get("message") or "Charon peer request failed"))
    return response.get("result") if isinstance(response, dict) else None


def _result_text(value: Any, *, is_error: bool = False) -> dict[str, Any]:
    text = json.dumps(value, ensure_ascii=False, indent=2, default=str)
    result: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
    if is_error:
        result["isError"] = True
    return result


def _handle(request: dict[str, Any], source_session_id: str, socket_path: str) -> dict[str, Any] | None:
    request_id = request.get("id")
    method = request.get("method")
    # MCP notifications never receive a response.
    if request_id is None:
        return None
    if method == "initialize":
        params = request.get("params") if isinstance(request.get("params"), dict) else {}
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "protocolVersion": params.get("protocolVersion") or "2025-06-18",
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "charon-peer", "version": "1.0.0"},
                "instructions": _INSTRUCTIONS,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": request_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": request_id, "result": {"tools": _TOOLS}}
    if method == "tools/call":
        params = request.get("params") if isinstance(request.get("params"), dict) else {}
        name = params.get("name")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            if name == "list_sessions":
                value = _agent_call(socket_path, "peer_list", {"source_session_id": source_session_id})
            elif name == "send_message":
                value = _agent_call(socket_path, "peer_send", {
                    "source_session_id": source_session_id,
                    "handle": args.get("handle"),
                    "message": args.get("message"),
                    "conversation_id": args.get("conversation_id"),
                    "expects_reply": args.get("expects_reply") is not False,
                })
            elif name == "start_sub_session":
                spawn = {"source_session_id": source_session_id}
                for key in ("task", "name", "provider", "account", "model", "effort", "mode", "cwd", "unattended"):
                    if args.get(key) is not None:
                        spawn[key] = args[key]
                # A model may well write the number as a number.
                if type(spawn.get("account")) is int:
                    spawn["account"] = str(spawn["account"])
                # Hub answer (25 s) + child readiness (20 s) + slack.
                value = _agent_call(socket_path, "peer_spawn", spawn, timeout=75.0)
            elif name == "usage_limits":
                # Hub answer (25 s) + slack.
                value = _agent_call(socket_path, "peer_usage", {
                    "source_session_id": source_session_id,
                }, timeout=45.0)
            elif name == "interrupt_sub_session":
                value = _agent_call(socket_path, "peer_interrupt", {
                    "source_session_id": source_session_id,
                    "handle": args.get("handle"),
                })
            elif name == "kill_sub_session":
                # Hub answer (25 s) + slack.
                value = _agent_call(socket_path, "peer_kill", {
                    "source_session_id": source_session_id,
                    "handle": args.get("handle"),
                }, timeout=45.0)
            elif name == "read_sub_session":
                value = _agent_call(socket_path, "peer_read", {
                    "source_session_id": source_session_id,
                    "handle": args.get("handle"),
                })
            elif name == "get_message_status":
                value = _agent_call(socket_path, "peer_status", {
                    "source_session_id": source_session_id,
                    "message_id": args.get("message_id"),
                })
            elif name == "get_conversation":
                value = _agent_call(socket_path, "peer_conversation", {
                    "source_session_id": source_session_id,
                    "conversation_id": args.get("conversation_id"),
                })
            elif isinstance(name, str) and name.startswith("schedule_"):
                # Hub answer (25 s) + slack.
                value = _agent_call(socket_path, "peer_schedule", {
                    "source_session_id": source_session_id,
                    "op": name.removeprefix("schedule_"), "args": args,
                }, timeout=45.0)
            elif name == "list_inbox":
                value = _agent_call(socket_path, "peer_inbox", {
                    "source_session_id": source_session_id,
                })
            else:
                raise RuntimeError(f"unknown peer tool: {name}")
            result = _result_text(value)
        except Exception as exc:
            result = _result_text({"ok": False, "error": str(exc)}, is_error=True)
        return {"jsonrpc": "2.0", "id": request_id, "result": result}
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": -32601, "message": f"method not found: {method}"},
    }


def run(source_session_id: str, socket_path: str) -> int:
    """Serve MCP JSON-RPC on stdin/stdout until the provider closes it."""
    for line in sys.stdin:
        try:
            raw = json.loads(line)
            if not isinstance(raw, dict):
                raise ValueError("request must be an object")
            response = _handle(raw, source_session_id, socket_path)
        except Exception as exc:
            response = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"parse error: {exc}"},
            }
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
            sys.stdout.flush()
    return 0
