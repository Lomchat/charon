"""Wrapper around ClaudeSDKClient — one instance per session.

Events do not go to stdout : they are passed to an ``emit`` callback supplied
by the server, which tags them with the session_id and broadcasts to every
subscribed client.

Lifecycle :
  s = AgentSession(session_id, cwd, ..., emit_callback)
  await s.start()              # connect to the SDK
  await s.send_input("hello")  # push a query
  await s.stop()               # graceful shutdown
"""
from __future__ import annotations

from .account_profiles import profile_id, profile_env, status as account_status, sdk_call, config_dir, cached_account_key

from .endpoint_credentials import public_config
from .endpoint_proxy import EndpointProxy
from .endpoint_runtime import endpoint_of, claude_env, redact
from .endpoint_parameters import selected_params

import asyncio
import json
import os
import re
import sys
import time
import traceback
import uuid as _uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any, Awaitable, Callable

from .peer_mcp import PEER_MODEL_INSTRUCTIONS, sub_session_instructions, tag_peer_event
from .crons import scheduled_tasks, local_tz
from . import prompt_cache
from .goal_watch import GoalReader, claude_transcript

# Sentinel: no goal emitted yet this process (None is a real value: no goal).
_UNSENT = object()


class _QuestionDeclined:
    """A question nobody will answer, with the reason the model reads."""

    def __init__(self, message: str) -> None:
        self.message = message

# A CLI-opened turn's own prompt, when a stream message carries one.
UNPROMPTED_PROMPT_MAX = 8000
# One side question (`/btw`): a single model call over the whole context.
SIDE_QUESTION_TIMEOUT_S = 240

try:
    from claude_agent_sdk import (
        ClaudeAgentOptions,
        ClaudeSDKClient,
        HookMatcher,
    )
    SDK_AVAILABLE = True
    SDK_IMPORT_ERROR: str | None = None
    # Installed SDK version, reported via `hello` so the hub can flag outdated
    # fleets (compared against the PyPI latest). Best-effort: never fatal.
    try:
        import claude_agent_sdk as _sdk_mod
        SDK_VERSION: str | None = getattr(_sdk_mod, "__version__", None)
        if not SDK_VERSION:
            from importlib.metadata import version as _pkg_version
            SDK_VERSION = _pkg_version("claude-agent-sdk")
    except Exception:  # pragma: no cover
        SDK_VERSION = None
    # THE terminal-task-status oracle, straight from the SDK. The hub used to
    # keep two hand-written word lists (app/bgTasks.ts and bgTaskState.ts) which
    # drifted in OPPOSITE directions (§14.91). Read it once here and stamp the
    # answer on the wire so nothing downstream has to guess.
    try:
        from claude_agent_sdk import TERMINAL_TASK_STATUSES as _TERMINAL  # type: ignore
        TERMINAL_TASK_STATUSES: frozenset[str] | None = frozenset(
            str(s).lower() for s in _TERMINAL
        )
    except Exception:  # pragma: no cover - SDK too old to export it
        TERMINAL_TASK_STATUSES = None
except ImportError as e:  # pragma: no cover - depends on the remote env
    ClaudeAgentOptions = None  # type: ignore
    ClaudeSDKClient = None  # type: ignore
    HookMatcher = None  # type: ignore
    SDK_AVAILABLE = False
    SDK_IMPORT_ERROR = str(e)
    SDK_VERSION = None
    TERMINAL_TASK_STATUSES = None


def _bundled_claude_path() -> str | None:
    """The CLI binary the SDK bundles — the same one that runs our sessions.
    Resolved from the installed package rather than $PATH: the standalone
    `claude` may be absent or a different version (§14.53)."""
    # `os` imported locally: this module does not import it at top level, and
    # the surrounding except would have swallowed the NameError into a silent
    # "CLI not found" — which is exactly how this shipped once.
    import os
    try:
        import claude_agent_sdk as _m
        p = os.path.join(os.path.dirname(_m.__file__), "_bundled", "claude")
        return p if os.path.isfile(p) else None
    except Exception:
        return None


EmitCallback = Callable[[dict[str, Any]], None]
StateSaveCallback = Callable[[], Awaitable[None] | None]


# Tools auto-allowed universally (all modes).
# TodoWrite is off by default since CLI 2.1.142 and was superseded by the Task*
# family (TaskCreate/TaskUpdate/TaskGet/TaskList). Both spellings stay listed:
# the pyz runs against whatever CLI the SDK bundles, and an old bundle still
# emits TodoWrite. These are bookkeeping tools with no side effect outside the
# transcript — gating them behind a permission card is pure noise.
AUTO_ALLOW_TOOLS = {
    "TodoWrite", "ExitPlanMode",
    "TaskCreate", "TaskUpdate", "TaskGet", "TaskList",
    # Charon's own same-VPS peer bus. The daemon validates the target, live
    # state, size and rate limit; asking again at the provider layer makes
    # ordinary @session communication unusably noisy.
    "mcp__charon_peer__list_sessions", "mcp__charon_peer__send_message",
    "mcp__charon_peer__get_message_status", "mcp__charon_peer__get_conversation",
    "mcp__charon_peer__list_inbox", "mcp__charon_peer__usage_limits",
    # The session's own reminders, kept by the hub: they bring back its own
    # words, under the same permissions as any turn (§14.142).
    "mcp__charon_peer__schedule_create", "mcp__charon_peer__schedule_list",
    "mcp__charon_peer__schedule_update", "mcp__charon_peer__schedule_delete",
}

# Charon's Claude permission modes. The first three ARE the CLI's own modes —
# the hook stays silent and the CLI's engine decides, as in a terminal:
#   normal      SDK `default`: reads pass, the rest asks (`_can_use_tool`)
#   acceptEdits SDK `acceptEdits`: edits and file commands in the workspace
#               pass too
#   auto        SDK `auto`: the CLI's classifier approves or refuses each
#               call; risky shapes (an rm on a computed path) are refused
#   bypass      SDK `default` + an allowing hook; `_can_use_tool` also allows
#               the CLI's bypass-immune safety checks
# `plan` was retired: a stored one loads as `normal`.
CLAUDE_MODES = ("normal", "acceptEdits", "auto", "bypass")
DEFAULT_CLAUDE_MODE = "normal"
_SDK_MODE_OF = {"acceptEdits": "acceptEdits", "auto": "auto"}
# A "switch mode" suggestion the user accepted, back in Charon's words.
_CHARON_MODE_OF_CLI = {"default": "normal", "acceptEdits": "acceptEdits", "auto": "auto"}


def _charon_mode_of_sdk(effective: str, asked: str) -> str:
    """The CLI's mode in effect, in Charon's words; one Charon has no word
    for (plan…) keeps the mode asked for."""
    return _CHARON_MODE_OF_CLI.get(effective, asked)
# Remembered allow rules per session (`allowedTools`), newest kept.
MAX_ALLOWED_TOOLS = 256
# What a PushNotification result gets added (`_post_tool_use`).
_PUSH_RELAYED_NOTE = (
    "Charon relays this message to the user itself (a Charon notification and "
    "Telegram, per their notification settings): the \"not sent\" above concerns "
    "only the Claude mobile app.")


def _sdk_permission_mode(mode: str) -> str:
    return _SDK_MODE_OF.get(mode, "default")


def _rule_string(rule: Any) -> str:
    """A CLI permission rule in its settings/`--allowedTools` spelling:
    `Bash(npm test:*)`, or a bare tool name for the whole tool."""
    tool = getattr(rule, "tool_name", None)
    if tool is None and isinstance(rule, dict):
        tool = rule.get("toolName")
    content = getattr(rule, "rule_content", None)
    if content is None and isinstance(rule, dict):
        content = rule.get("ruleContent")
    if not isinstance(tool, str) or not tool.strip():
        return ""
    return f"{tool.strip()}({content})" if isinstance(content, str) and content else tool.strip()

# Snapshot tools before/after edit (the UI client displays a diff)
SNAPSHOT_TOOLS = {"Edit", "Write", "MultiEdit"}
SNAPSHOT_MAX = 256 * 1024  # 256KB per snapshot


def _subagent_content_text(content: Any) -> str:
    """Bound visible prose/tool names before serialization, never split JSON."""
    if isinstance(content, str):
        return content[:8000]
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and isinstance(block.get("text"), str):
            parts.append(block["text"])
        elif block.get("type") == "tool_use" and isinstance(block.get("name"), str):
            parts.append("› " + block["name"])
    return "\n\n".join(parts)[:8000]


def _field(obj: Any, *names: str) -> Any:
    """Read the first present field from a dict OR a dataclass, trying each
    name in order. SDK payloads arrive as either, and switched between snake
    and camel spellings across versions — so never bind to one shape."""
    for n in names:
        if isinstance(obj, dict):
            if n in obj:
                return obj[n]
        else:
            v = getattr(obj, n, None)
            if v is not None:
                return v
    return None


def _num(v: Any) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0.0


# Started tasks still waiting for their launcher's tool_result (§14.91).
_BG_OUTPUT_WATCH_MAX = 64
# The CLI's own words when it stops a background command at its `timeout`
# ("Background command \"…\" was stopped after reaching its background time limit").
_BG_TIME_LIMIT_RE = re.compile(r"stopped after reaching its background time limit", re.I)


def _task_output_path(text: Any, task_id: str) -> str | None:
    """The live output file a background launch names in its tool_result.

    TaskStartedMessage carries no path (only the final notification does), so
    a running command would show nothing. Anchored on THIS task's
    `<task_id>.output` rather than on the CLI's English sentence."""
    if not isinstance(text, str) or not task_id:
        return None
    m = re.search(r"(?<!\S)(/\S*?/" + re.escape(task_id) + r"\.output)(?=[.;,)]?(?:\s|$))", text)
    return m.group(1) if m else None


# The block being generated (`generation_progress.block`, hub live activity):
# the reasoning tail kept, and how much of a tool call's JSON is searched for
# its first readable argument.
_GEN_TAIL_KEEP = 240
_GEN_JSON_KEEP = 8192
_GEN_DETAIL_MAX = 160
# Live text preview (`assistant_preview`): the main thread's text block as it
# streams, at most one frame per interval. A preview is never the answer: the
# block's AssistantMessage still emits the one durable `assistant_text`, which
# replaces it in the browser, so a retried, retracted or interrupted block
# can never leave its text written twice.
_PREVIEW_EMIT_S = 0.1
_PARTIAL_DETAIL_RE = re.compile(
    r'"(file_path|notebook_path|command|pattern|url|query|description|path)"\s*:\s*"((?:[^"\\]|\\.)*)"')


def _generation_block(cb: Any, index: Any) -> dict[str, Any] | None:
    """`content_block_start.content_block` → {kind, index, tool?} (None: a
    block kind the live activity does not describe)."""
    if not isinstance(cb, dict):
        return None
    ctype = cb.get("type")
    if ctype in ("thinking", "redacted_thinking"):
        kind = "thinking"
    elif ctype == "text":
        kind = "text"
    elif ctype in ("tool_use", "server_tool_use", "mcp_tool_use"):
        kind = "tool_use"
    else:
        return None
    block: dict[str, Any] = {"kind": kind, "index": index if isinstance(index, int) else None}
    name = cb.get("name")
    if kind == "tool_use" and isinstance(name, str) and name:
        block["tool"] = name[:120]
    return block


def _partial_tool_detail(partial_json: str) -> str | None:
    """The first COMPLETE readable argument of a tool call still being
    streamed (`{"file_path": "app/x.ts", "content": "…` → `app/x.ts`)."""
    m = _PARTIAL_DETAIL_RE.search(partial_json)
    if not m:
        return None
    try:
        value = json.loads('"' + m.group(2) + '"')
    except ValueError:
        return None
    value = " ".join(str(value).split())
    return value[:_GEN_DETAIL_MAX] or None


_TURN_OPENERS = ("AssistantMessage", "StreamEvent", "UserMessage")
_LOCAL_COMMAND_ECHO = re.compile(r"\s*<local-command-(?:stdout|stderr)>")
INTERRUPT_TIMEOUT_SECONDS = 5.0


def _starts_turn(ev: Any) -> bool:
    """Whether a message read while idle means the CLI began a turn by itself.

    A TaskNotificationMessage only reports a background task's terminal state;
    it may be the last message, especially after stop_task(). The following
    User/Assistant/Stream message, if any, is the actual turn opener.

    ⚠ A live `set_model` on an idle conversation makes the CLI replay a
    `<local-command-stdout>Set model to …` UserMessage (its model-switch
    breadcrumb, `isReplay`, which the SDK drops). No model call and no
    ResultMessage follow, so treating it as a turn start pinned the session on
    'thinking' with nothing for interrupt to stop. (SystemMessage never opens
    one either: the init frame at connect must not fake a turn start.)
    """
    if type(ev).__name__ not in _TURN_OPENERS:
        return False
    content = getattr(ev, "content", None)
    return not (isinstance(content, str) and _LOCAL_COMMAND_ECHO.match(content))


def _usage_drivers(r: dict[str, Any]) -> dict[str, Any]:
    """What fills the context and what re-sending it costs, off the CLI's
    `get_context_usage` answer (§14.119): the messages' make-up with the
    heaviest tools, the fixed load re-sent every turn (memory files, MCP
    tools, skills, agents), and the 5-hour-limit price of a cold resume
    (`coldResumeQuota`, subscription accounts only)."""
    def n(v: Any) -> int | None:
        return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    def total(rows: Any) -> int | None:
        if not isinstance(rows, list):
            return None
        return sum(n(row.get("tokens")) or 0 for row in rows if isinstance(row, dict))

    out: dict[str, Any] = {}
    mb = r.get("messageBreakdown")
    if isinstance(mb, dict):
        tools = []
        for t in mb.get("toolCallsByType") or []:
            if isinstance(t, dict) and isinstance(t.get("name"), str):
                call, result = n(t.get("callTokens")) or 0, n(t.get("resultTokens")) or 0
                tools.append({"name": t["name"][:80], "call": call, "result": result})
        tools.sort(key=lambda t: t["call"] + t["result"], reverse=True)
        out["breakdown"] = {
            "tool_calls": n(mb.get("toolCallTokens")), "tool_results": n(mb.get("toolResultTokens")),
            "attachments": n(mb.get("attachmentTokens")), "assistant": n(mb.get("assistantMessageTokens")),
            "user": n(mb.get("userMessageTokens")), "tools": tools[:8],
        }
    skills = r.get("skills")
    out["fixed"] = {
        "memory_files": total(r.get("memoryFiles")), "mcp_tools": total(r.get("mcpTools")),
        "agents": total(r.get("agents")),
        "skills": n(skills.get("tokens")) if isinstance(skills, dict) else None,
    }
    quota = r.get("coldResumeQuota")
    if isinstance(quota, dict) and isinstance(quota.get("percentPerMillionTokens"), (int, float)):
        out["cold_resume_quota"] = {
            "percent_per_million": float(quota["percentPerMillionTokens"]),
            "min_percent": float(quota.get("minPercent") or 1),
        }
    return out


def _path_led(content: str) -> bool:
    """A message opening on an absolute path (`/srv/app/x.ts : look`): its
    first word starts with `/` and holds another `/`. Sent mid-turn, the CLI
    takes it for a `/command` and holds it for a turn of its own (probed on
    2.1.353); composed, it steers the running turn. `/review /path` stays a
    command: its first word has one slash."""
    first = content.lstrip().split(None, 1)[0] if content.strip() else ""
    return first.startswith("/") and "/" in first[1:]


async def _send_prompt(client: Any, content: str, *, composed: bool, uuid: str) -> None:
    """Write one user message. `composed` = text no human typed here (another
    session's message or reply, a sub-session's mission): the CLI must take it as
    written — no `/command` dispatch, no `@path` file expansion — or another
    agent could make this one run a slash command or read a file into its
    context. The flag rides on the message itself (`client_composed`, CLI
    2.1.248+; an older CLI ignores the key), so the human's own `/commands`
    in the same session keep working.

    `uuid` names the message: the CLI says which turn took it
    (`user_message_uuids`, see `_taken_uuids`). ⚠ ALWAYS a fresh one: the CLI
    silently drops a message whose uuid it has already seen — no turn, no
    result — so a reused uuid leaves the session `thinking` forever."""
    msg: dict[str, Any] = {
        "type": "user",
        "message": {"role": "user", "content": content},
        "parent_tool_use_id": None,
        "uuid": uuid,
    }
    if composed:
        msg["client_composed"] = True

    async def _one() -> Any:
        yield msg

    await client.query(_one())


def _taken_uuids(ev: Any) -> set[str]:
    """The uuids of our prompts the CLI says this turn has taken in so far
    (`user_message_uuid`/`user_message_uuids` on an Assistant/Stream/Result
    message). Empty = not stated: an older CLI, a message that does not carry
    it, or a turn that took none. A prompt that joins a RUNNING turn is named
    on the ResultMessage only; the one that opens a turn, on its first
    message too."""
    out: set[str] = set()
    one = getattr(ev, "user_message_uuid", None)
    if isinstance(one, str) and one:
        out.add(one)
    many = getattr(ev, "user_message_uuids", None)
    if isinstance(many, list):
        out.update(u for u in many if isinstance(u, str) and u)
    return out


def _is_request_start(ev: Any) -> bool:
    """The CLI's `status: requesting` frame: it is sending an API request, and
    has just drained the input queued since the previous one (§14.93)."""
    if type(ev).__name__ != "SystemMessage" or getattr(ev, "subtype", None) != "status":
        return False
    data = getattr(ev, "data", None)
    return isinstance(data, dict) and data.get("status") == "requesting"


# How long a peer request left unread by a finished turn may wait for the turn
# the CLI runs for it (measured: a few tens of ms) before it counts as dropped.
PEER_DEFER_GRACE_S = 30.0

_USAGE_WINDOWS = ("five_hour", "seven_day", "seven_day_overage_included")


def _unified_windows(info: Any) -> dict[str, dict[str, float]] | None:
    """Per-window subscription usage off a RateLimitEvent → {name: {utilization,
    resets_at}}, or None.

    The CLI reads it from the anthropic-ratelimit-unified-* headers of every
    API response and re-emits the event whenever a window's rounded percentage
    or reset moves (`rate_limit_info.unifiedWindows`, seen on CLI 2.1.280; the
    Python SDK only exposes it through `raw`). `utilization` is the CLI's
    FRACTION (0-1, may exceed 1), `resets_at` unix seconds. Absent on API-key
    accounts and older CLIs — the hub then keeps polling. §14.72.
    """
    windows = _field(info, "unifiedWindows", "unified_windows")
    if windows is None:
        raw = _field(info, "raw")
        if isinstance(raw, dict):
            windows = raw.get("unifiedWindows")
    if not isinstance(windows, dict):
        return None
    out: dict[str, dict[str, float]] = {}
    for name in _USAGE_WINDOWS:
        w = windows.get(name)
        if not isinstance(w, dict):
            continue
        util, reset = w.get("utilization"), w.get("resetsAt")
        if (isinstance(util, (int, float)) and not isinstance(util, bool) and util == util
                and isinstance(reset, (int, float)) and not isinstance(reset, bool)):
            out[name] = {"utilization": float(util), "resets_at": int(reset)}
    return out or None


def _nested_cache_creation(usage: dict[str, Any]) -> int:
    """Cache-write tokens when the API reports them ONLY under a nested
    `cache_creation` breakdown ({ephemeral_5m_input_tokens, …}) instead of the
    flat `cache_creation_input_tokens`."""
    nested = usage.get("cache_creation")
    if not isinstance(nested, dict):
        return 0
    return int(sum(_num(v) for v in nested.values()))


_CROSS_RE = re.compile(
    r"<cross-session-message\b([^>]*)>(.*?)</cross-session-message>", re.S)
_FROM_NAME_RE = re.compile(r'from-name="([^"]*)"')


def _parse_cross_session(text: str) -> dict[str, Any] | None:
    """Pull the sender and body out of a `<cross-session-message>` envelope.

    The CLI wraps a peer message in that envelope and surrounds it with several
    paragraphs of instructions to the model (permission-laundering warnings and
    the like). Only the envelope is a message anybody sent; forwarding the rest
    would put the CLI's boilerplate in the user's transcript.
    """
    m = _CROSS_RE.search(text or "")
    if not m:
        return None
    attrs, body = m.group(1), m.group(2)
    fm = _FROM_NAME_RE.search(attrs or "")
    return {"from": (fm.group(1) if fm else None) or None, "text": (body or "").strip()}


def _extract_effort_support(sdata: dict[str, Any]) -> dict[str, list[str]] | None:
    """Pull per-model effort support out of the init frame.

    The CLI reports `supportedEffortLevels` per model (SDK >= 0.1.49) but has
    moved where it hangs it more than once, so search the plausible containers
    rather than binding to one path — a miss costs a feature, a wrong guess
    costs a crash. Charon otherwise hard-codes these levels in three separate
    places (§14.35) and offers `max` on models that 400 on it.
    """
    def levels_of(entry: Any) -> list[str] | None:
        v = _field(entry, "supportedEffortLevels", "supported_effort_levels")
        if isinstance(v, list):
            out = [x for x in v if isinstance(x, str) and x]
            return out or None
        # A model that supports effort but doesn't enumerate: report nothing
        # rather than inventing a list.
        return None

    for container_key in ("model_info", "modelInfo", "models", "model"):
        container = sdata.get(container_key)
        if isinstance(container, dict):
            # Either {modelId: {...}} or a single model's info dict.
            direct = levels_of(container)
            if direct:
                mid = _field(container, "id", "model", "name")
                return {mid if isinstance(mid, str) and mid else "*": direct}
            found: dict[str, list[str]] = {}
            for mid, entry in container.items():
                lv = levels_of(entry)
                if isinstance(mid, str) and lv:
                    found[mid] = lv
            if found:
                return found
        elif isinstance(container, list):
            found = {}
            for entry in container:
                lv = levels_of(entry)
                mid = _field(entry, "id", "model", "name")
                if isinstance(mid, str) and mid and lv:
                    found[mid] = lv
            if found:
                return found
    return None


def _sum_model_usage(mu: Any) -> dict[str, Any] | None:
    """Collapse ResultMessage.model_usage (dict keyed by model id) into one
    whole-tree total. Returns None when the SDK is too old to provide it, so
    the caller can fall back to the main-thread `usage`."""
    if not isinstance(mu, dict) or not mu:
        return None
    tot = {"input_tokens": 0, "output_tokens": 0,
           "cache_read_tokens": 0, "cache_write_tokens": 0}
    cost = 0.0
    models: list[str] = []
    for model_id, entry in mu.items():
        if isinstance(model_id, str) and model_id:
            models.append(model_id)
        tot["input_tokens"] += int(_num(_field(entry, "input_tokens", "inputTokens")))
        tot["output_tokens"] += int(_num(_field(entry, "output_tokens", "outputTokens")))
        tot["cache_read_tokens"] += int(_num(
            _field(entry, "cache_read_input_tokens", "cacheReadInputTokens")))
        tot["cache_write_tokens"] += int(_num(
            _field(entry, "cache_creation_input_tokens", "cacheCreationInputTokens")))
        cost += _num(_field(entry, "cost_usd", "costUSD", "costUsd"))
    if not any(tot.values()) and cost <= 0:
        return None
    tot["cost_usd"] = round(cost, 6) if cost > 0 else None
    tot["models"] = sorted(set(models))
    return tot

# Cap for a SINGLE NDJSON message the SDK frames off the CLI's stdout. The SDK
# default is 1 MiB (_DEFAULT_MAX_BUFFER_SIZE in the SDK's subprocess_cli.py); a
# single large tool_result (Read of a big file, a verbose Bash/grep/diff, a
# WebFetch, build logs…) is serialized as ONE line and blows past 1 MiB, making
# receive_messages() raise "JSON message exceeded maximum buffer size of
# 1048576 bytes" — which kills the stream reader mid-turn (§14.55). 32 MiB
# covers realistic tool output while still bounding memory (the buffer only
# grows to the current pending line's size). Rebuild the pyz to change it.
_MAX_BUFFER_SIZE = 32 * 1024 * 1024


class PromptSuggestion:
    """The CLI's `prompt_suggestion` (sent after a turn's result with
    `--prompt-suggestions`): the user's likely next message, which the
    composer shows in grey (§14.138). The SDK's parser drops the type."""

    __slots__ = ("text",)

    def __init__(self, text: str) -> None:
        self.text = text


async def _sdk_messages(client: Any, parse_message: Any = None) -> Any:
    """`client.receive_messages()`, plus the `prompt_suggestion` lines its
    parser drops, read off the raw stream it parses (same order, same
    errors). An SDK without that inner reader falls back to the plain one."""
    receive = getattr(getattr(client, "_query", None), "receive_messages", None)
    if parse_message is None:
        try:
            from claude_agent_sdk._internal.message_parser import parse_message
        except Exception:
            parse_message = None
    if not callable(receive) or parse_message is None:
        async for ev in client.receive_messages():
            yield ev
        return
    async for data in receive():
        if isinstance(data, dict) and data.get("type") == "prompt_suggestion":
            text = data.get("suggestion")
            if isinstance(text, str) and text.strip():
                yield PromptSuggestion(text.strip()[:500])
            continue
        message = parse_message(data)
        if message is not None:
            yield message


# What the CLI's `api_retry` names as the cause (SDKAssistantMessageError).
_RETRY_CAUSES = {
    "overloaded": "API overloaded",
    "rate_limit": "Rate limited",
    "server_error": "API server error",
    "authentication_failed": "Authentication failed",
    "billing_error": "Billing error",
    "invalid_request": "Invalid request",
    "max_output_tokens": "Output limit reached",
}


# `api_retry.usage_limit.rate_limit_type` (SDKRateLimitInfo values), in words.
_LIMIT_NAMES = {
    "five_hour": "5-hour", "seven_day": "weekly", "seven_day_opus": "weekly Opus",
    "seven_day_sonnet": "weekly Sonnet", "overage": "extra usage",
}


def _api_retry_limit(d: dict[str, Any]) -> tuple[str, int] | None:
    """`usage_limit` (CLI 2.1.353+): the retry waits for an account limit to
    reset ⇒ (its name, reset in unix s). The hub adds the time in the user's
    zone; the wait itself is no failure."""
    limit = d.get("usage_limit")
    if not isinstance(limit, dict):
        return None
    resets = limit.get("resets_at")
    if not isinstance(resets, (int, float)) or isinstance(resets, bool) or resets <= 0:
        return None
    kind = limit.get("rate_limit_type")
    name = _LIMIT_NAMES.get(kind, str(kind).replace("_", " ")) if isinstance(kind, str) and kind else ""
    return name, int(resets)


def _api_retry_text(d: dict[str, Any]) -> str:
    """`API overloaded (529) · retry 3/10 · in 20 s` — the retry banner."""
    limit = _api_retry_limit(d)
    if limit is not None:
        text = f"{limit[0]} usage limit reached" if limit[0] else "Usage limit reached"
        return f"{text[:1].upper()}{text[1:]} · waiting for its reset"
    if isinstance(d.get("no_response"), dict):
        cause = "No response from the API"
    else:
        cause = _RETRY_CAUSES.get(str(d.get("error") or ""), "API error")
        if isinstance(d.get("error_status"), int):
            cause += f" ({d['error_status']})"
    parts = [cause]
    attempt, total = d.get("attempt"), d.get("max_retries")
    if isinstance(attempt, int):
        parts.append(f"retry {attempt}/{total}" if isinstance(total, int) and total > 0 else f"retry {attempt}")
    delay = d.get("retry_delay_ms")
    if isinstance(delay, (int, float)) and delay >= 1000:
        parts.append(f"in {round(delay / 1000)} s")
    return " · ".join(parts)


def _short_model(model: Any) -> str:
    return str(model or "the model").removeprefix("claude-")[:80]


def _refusal_notice(sub: str, d: dict[str, Any]) -> dict[str, Any]:
    """A model that declined (`model_refusal_fallback|no_fallback`) ⇒ one
    `provider_notice` per refusal (`each`: never merged with an earlier one).
    `substitution`: the main thread's model is swapped for the rest of the
    session (`scope` session, or absent on older CLIs), not one answer's."""
    category = d.get("api_refusal_category")
    why = f" ({category})" if isinstance(category, str) and category.strip() else ""
    if sub == "model_refusal_fallback":
        summary = f"{_short_model(d.get('original_model'))} declined{why}; {_short_model(d.get('fallback_model'))} answered"
        if d.get("scope") == "local":
            summary += " (sub-agent)"
    else:
        summary = f"{_short_model(d.get('original_model'))} declined this request{why}; no fallback model"
    notice: dict[str, Any] = {"event": "provider_notice", "provider": "claude", "kind": "refusal",
                              "summary": summary[:300], "each": True}
    details = d.get("api_refusal_explanation") or d.get("content")
    if isinstance(details, str) and details.strip():
        notice["details"] = details.strip()[:2000]
    asked, got = d.get("original_model"), d.get("fallback_model")
    if sub == "model_refusal_no_fallback":
        notice["declined"] = {"model": str(asked or ""),
                              "why": f"safeguards: {category.strip()}" if why else "safeguards"}
    if (sub == "model_refusal_fallback" and d.get("scope") != "local"
            and isinstance(asked, str) and asked and isinstance(got, str) and got):
        notice["substitution"] = {"asked": asked, "got": got,
                                  "why": f"safeguards: {category.strip()}" if why else "safeguards"}
    return notice


# Free space under which a turn end warns that the CLI may stop saving its
# transcript (ENOSPC: the hub keeps the chat, a native resume would miss it).
_DISK_LOW_BYTES = 64 * 1024 * 1024
_DISK_NOTICE = "This machine's disk is almost full: Claude Code may not save this conversation"


def _writes_lost_notice(d: dict[str, Any]) -> dict[str, Any]:
    """`session_writes_lost` (the CLI's exit after ENOSPC/EDQUOT) ⇒ a notice:
    Charon's chat is whole, the CLI's transcript is not."""
    lost = [x for x in d.get("lost") or [] if isinstance(x, str)]
    code = d.get("error_code") if isinstance(d.get("error_code"), str) else "disk error"
    what = "part of this conversation" if "transcript" in lost else "its settings"
    return {"event": "provider_notice", "provider": "claude", "kind": "disk", "each": True,
            "summary": f"Disk full ({code}): Claude Code could not save {what}",
            "details": "A resume may miss what was not saved. Free some space on this machine."}


# `decision_reason_type` of an automatic denial, in the notice's words.
_DENIED_BY = {
    "classifier": "auto mode's classifier",
    "rule": "a deny rule",
    "mode": "the permission mode",
    "safetyCheck": "a safety check",
    "hook": "a hook",
    "workingDir": "the working-directory limit",
    "sandboxOverride": "the sandbox",
    "asyncAgent": "background-agent rules",
}


def _denied_notice(d: dict[str, Any]) -> dict[str, Any]:
    """A tool call the CLI refused without asking anyone (`permission_denied`:
    auto mode's classifier, a deny rule…) ⇒ one `provider_notice` saying who."""
    tool = str(d.get("tool_name") or "A tool")[:80]
    kind = d.get("decision_reason_type")
    by = _DENIED_BY.get(kind, kind) if isinstance(kind, str) and kind else None
    notice: dict[str, Any] = {"event": "provider_notice", "provider": "claude", "kind": "denied",
                              "summary": f"{tool} refused by {by}" if by else f"{tool} refused automatically",
                              "each": True}
    lines = [str(v).strip() for v in (d.get("decision_reason"), d.get("message"))
             if isinstance(v, str) and v.strip()]
    if lines:
        notice["details"] = "\n\n".join(lines)[:2000]
    return notice


# Keys that we'll drop one-by-one if the installed SDK doesn't know them.
# Order matters: drop the "newest"/least-important knobs first so we retain the
# most behavior when downgrading. effort is the newest (added in
# claude-agent-sdk ~0.2.80+), fallback_model is older, model is the oldest of
# the three. include_partial_messages drops FIRST (least important — only the
# live token counter, §14.50): an SDK too old to know it must still start the
# session. max_buffer_size (§14.55) is next: dropping it reverts to the SDK's
# 1 MiB stdout cap (the bug), but an SDK too old to accept the kwarg has no
# other choice.
_OPTIONAL_KEYS_FALLBACK_ORDER = (
    "include_partial_messages", "max_buffer_size", "mcp_servers",
    "skills", "output_format", "system_prompt", "env",
    "effort", "fallback_model", "model",
    # `settings` carries the ultracode flags (§14.56); an SDK too old to accept
    # the kwarg just starts without ultracode.
    "settings",
)


def _build_options_with_fallback(
    kwargs: dict[str, Any],
    emit: EmitCallback,
) -> Any:
    """Instantiate ClaudeAgentOptions, dropping optional keys if unsupported.

    Old SDKs raise TypeError("unexpected keyword argument 'effort'") on
    unknown kwargs. We catch and retry, removing the offending optional key.
    This lets a single .pyz support a range of SDK versions on different VPSes
    without forcing a coordinated SDK upgrade.
    """
    attempt_kwargs = dict(kwargs)
    dropped: list[str] = []
    while True:
        try:
            options = ClaudeAgentOptions(**attempt_kwargs)
            if dropped:
                # Side-emit so the dashboard surfaces the degraded mode.
                # We don't have a session_id at this point (the wrapper is
                # called before the session emits anything else), but the
                # caller's emit binds session_id automatically via _emit.
                try:
                    emit({
                        "event": "error",
                        "msg": (
                            f"SDK on this VPS doesn't support: {dropped} — "
                            f"falling back to defaults for those fields. "
                            f"Upgrade claude-agent-sdk on the VPS to use them."
                        ),
                    })
                except Exception:
                    pass
            return options
        except TypeError as e:
            msg = str(e)
            # Find which optional key the SDK rejected. We only catch the
            # known-optional keys; other TypeErrors bubble up so the session
            # ends in 'error' (correct behavior for a genuinely broken call).
            for key in _OPTIONAL_KEYS_FALLBACK_ORDER:
                if key in attempt_kwargs and (
                    f"'{key}'" in msg or f'"{key}"' in msg
                ):
                    if key in ('env', 'settings') and kwargs.get('env', {}).get('CLAUDE_CONFIG_DIR'):
                        raise TypeError('Upgrade the Claude SDK: this version cannot isolate account profiles') from e
                    attempt_kwargs.pop(key, None)
                    dropped.append(key)
                    break
            else:
                raise


class AgentSession:
    """A Claude session isolated within the agent. Lives independently of clients."""

    # Discriminator so the hub / server.py can tell Claude and Codex sessions
    # apart (Codex sessions are CodexSession, see codex_session.py).
    kind = "claude"

    # Valid effort levels (mirrors claude_agent_sdk.EffortLevel literal).
    # If the SDK installed on this VPS is older and doesn't know one of these,
    # _run will catch the TypeError on ClaudeAgentOptions(**kwargs) and retry
    # without the offending field — see EFFORT_OPTIONAL_KEYS below.
    # "ultracode" is the LEGACY pseudo-effort, read as xhigh + the ultracode
    # switch (§14.56): an older hub may still send it.
    VALID_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultracode")

    # Which on-disk settings files the CLI reads (§14.100). The SDK's own
    # default is "all of them"; Charon narrowed it to project-only from the
    # first commit, which is what loads CLAUDE.md but also silently ignored the
    # BOX's own ~/.claude/settings.json — permission deny lists, hooks and
    # user-level skills included. The value is now a per-session choice
    # resolved hub-side; this constant is only the fallback for a session that
    # predates the feature (session_config without the key), so upgrading an
    # agent changes nothing on its own.
    VALID_SETTING_SOURCES = ("user", "project", "local")
    DEFAULT_SETTING_SOURCES = ("project",)

    @staticmethod
    def _normalize_session_config(value: dict[str, Any] | None) -> dict[str, Any]:
        raw_cfg = value if isinstance(value, dict) else {}
        raw_skills = raw_cfg.get("skills")
        skills: str | list[str] | None = None
        if raw_skills == "all":
            skills = "all"
        elif isinstance(raw_skills, list):
            skills = [str(v).strip()[:256] for v in raw_skills[:128]
                      if isinstance(v, str) and v.strip()]
        # Tri-state, and the distinction is load-bearing: absent/None means
        # "this session never chose" (→ DEFAULT_SETTING_SOURCES), while an
        # empty LIST is the SDK's isolation mode — no settings file at all, no
        # CLAUDE.md. Collapsing the two would make isolation unreachable and
        # silently re-enable the repo's settings.
        raw_sources = raw_cfg.get("settingSources")
        setting_sources: list[str] | None = None
        if isinstance(raw_sources, list):
            picked = {v for v in raw_sources
                      if isinstance(v, str) and v in AgentSession.VALID_SETTING_SOURCES}
            setting_sources = [v for v in AgentSession.VALID_SETTING_SOURCES if v in picked]
        return {
            "customEndpoint": endpoint_of(raw_cfg),
            "accountProfile": profile_id(raw_cfg.get("accountProfile")),
            "baseInstructions": raw_cfg.get("baseInstructions")
            if isinstance(raw_cfg.get("baseInstructions"), str) else None,
            "developerInstructions": raw_cfg.get("developerInstructions")
            if isinstance(raw_cfg.get("developerInstructions"), str) else None,
            "outputSchema": raw_cfg.get("outputSchema")
            if isinstance(raw_cfg.get("outputSchema"), dict) else None,
            "skills": skills,
            "settingSources": setting_sources,
            "env": {str(k): str(v)[:8192] for k, v in (raw_cfg.get("env") or {}).items()
                    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", str(k))}
            if isinstance(raw_cfg.get("env"), dict) else {},
            # Allow rules the user accepted from the CLI's own suggestions
            # (`_remember_permission_update`); legacy whole-tool names too.
            "allowedTools": [str(v)[:1024] for v in raw_cfg.get("allowedTools")
                             if isinstance(v, str) and v.strip()][-MAX_ALLOWED_TOOLS:]
            if isinstance(raw_cfg.get("allowedTools"), list) else [],
            # Ultracode: standing dynamic-workflow orchestration, a switch
            # BESIDE effort since CLI 2.1.284 (§14.56). Read at construction.
            "ultracode": raw_cfg.get("ultracode") is True,
            # The CLI's fast mode, opted in through the same inline settings;
            # the CLI says at each init whether it can serve it.
            "fastMode": raw_cfg.get("fastMode") is True,
            # The hub's fleet auto-compact window (`claude.auto_compact_window`),
            # sent at every start: the CLI's `autoCompactWindow` setting, which
            # it caps at the model's own window. Read at construction.
            "autoCompactWindow": raw_cfg["autoCompactWindow"]
            if isinstance(raw_cfg.get("autoCompactWindow"), int)
            and not isinstance(raw_cfg.get("autoCompactWindow"), bool)
            and 100_000 <= raw_cfg["autoCompactWindow"] <= 10_000_000 else None,
            # Nobody watches it (routine, sub-session, §14.119): the hub says
            # so at each start/resume.
            "unattended": raw_cfg.get("unattended") is True,
            # The CLI's next-prompt suggestions (`claude.prompt_suggestions`,
            # §14.138), sent at every start like the window above.
            "promptSuggestions": raw_cfg.get("promptSuggestions") is True,
            # The CLI's `switchModelsOnFlag` (`claude.switch_on_flag`, §14.143):
            # False = a safeguards refusal ends the turn instead of handing the
            # session to another model. None = an older hub, the CLI decides.
            "switchModelsOnFlag": raw_cfg["switchModelsOnFlag"]
            if isinstance(raw_cfg.get("switchModelsOnFlag"), bool) else None,
        }

    def __init__(
        self,
        session_id: str,
        *,
        cwd: str,
        name: str | None,
        permission_mode: str,
        claude_session_id: str | None,
        emit: EmitCallback,
        on_state_change: StateSaveCallback,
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
        self.handle = handle or None
        self.peer_mcp = dict(peer_mcp) if isinstance(peer_mcp, dict) else None
        self.session_config = self._normalize_session_config(session_config)
        self.permission_mode = (
            permission_mode if permission_mode in CLAUDE_MODES else DEFAULT_CLAUDE_MODE
        )
        self.claude_session_id = claude_session_id
        # Model / effort settings (all optional — fall through to SDK defaults
        # if None). model is a free string (the SDK accepts model IDs like
        # "claude-opus-4-7-..." / "claude-opus-4-8-..."). fallback_model is
        # used by the SDK if the primary is rate-limited. effort must be one
        # of VALID_EFFORTS or it's silently dropped.
        self.model = model or None
        self.fallback_model = fallback_model or None
        if endpoint_of(self.session_config) and effort:
            selected_params(endpoint_of(self.session_config), "claude", self.model or "", effort)
            self.effort = effort
        else:
            self.effort = effort if effort in self.VALID_EFFORTS else None
        if self.effort == "ultracode":
            self.effort = "xhigh"
            self.session_config["ultracode"] = True
        self._endpoint_proxy = None
        self._emit_to_server = lambda event: emit(redact(event, endpoint_of(self.session_config)))
        self._on_state_change = on_state_change

        self.status: str = "starting"
        self._client: Any = None  # ClaudeSDKClient
        self._client_ctx: Any = None
        self._main_task: asyncio.Task | None = None
        self._stdin_queue: asyncio.Queue = asyncio.Queue()
        # The name we LAST mirrored into the CLI's transcript, or None.
        #
        # Deliberately the value and not a "done" boolean: a boolean latches on
        # the first success, so a later rename whose write failed (VPS blip,
        # transcript not yet on disk) was never retried and the two names
        # diverged silently — Charon showing one thing and `claude --resume`
        # another. Comparing values instead makes it
        # converge: any difference is re-asserted at the next turn end, and an
        # unchanged name writes nothing.
        self._cli_title_value: str | None = None
        self._cli_title_task: asyncio.Task | None = None
        # Claude's native peer name, mirrored from Charon's stable handle at
        # startup. Charon itself routes both providers through peer_mcp.
        self.cli_name: str | None = self.handle
        self._pending_perms: dict[str, asyncio.Future] = {}
        # A background task reported its end since the last turn: the next
        # turn the CLI opens by itself is that wake-up (_note_unprompted_turn).
        self._bg_notified = False
        # launcher tool_use_id → task_id of a started task with no output file.
        self._bg_output_watch: dict[str, str] = {}
        # The `/goal` as the transcript records it (goal_watch.py, §14.119);
        # `_goal_sent` is the last value emitted, to emit on change only.
        self._goal_reader = GoalReader()
        self._goal_sent: Any = _UNSENT
        self._goal_poll: asyncio.Task | None = None
        self._session_id_emitted = False
        # The CLI names a session at init but writes its transcript only with
        # the first turn: until then `--resume <id>` fails ("No conversation
        # found"). True from a fresh start till a turn begins; persisted
        # (`build_session` restores it), absent = False = resume (§14.74).
        self.native_empty = not claude_session_id
        # The (ultracode, fastMode) switches the running CLI was built with:
        # only effort applies live, a changed switch waits for a restart.
        self._started_switches: tuple[bool, bool] | None = None
        self._current_assistant = ""
        # The model Anthropic actually used on the last AssistantMessage.
        # Differs from self.model when:
        #   - self.model is None (we passed nothing, SDK picked a default)
        #   - self.model is an alias ('opus' → resolved to claude-opus-4-8)
        #   - self.fallback_model kicked in (primary rate-limited)
        # Emitted as `effective_model` event whenever it CHANGES so Charon can
        # display "configured: opus / effective: claude-opus-4-8" — kills the
        # confusion where users ask Claude "what model are you" and get a
        # hallucinated wrong version (LLMs don't reliably know their own
        # version). Source of truth is the API metadata, not Claude's text.
        self._effective_model: str | None = None
        # A refusal no model took over, until the CLI says whose turn it ends
        # (the main thread's, a sub-agent's); and whether this turn ran a tool:
        # without one the CLI withdraws the refused prompt from the context.
        self._refused: dict[str, Any] | None = None
        self._turn_used_tool = False
        # Live token-usage accounting for the CURRENT turn (CLAUDE.md §14.50).
        # Reset at each turn start; fed by the raw Anthropic stream events
        # (StreamEvent) when include_partial_messages is on.
        self._usage_in = 0              # input tokens (sum of message_start)
        self._usage_cache = 0           # cache-read input tokens
        self._usage_committed_out = 0   # output tokens of FINISHED messages this turn
        self._usage_cur_out = 0         # output tokens of the in-flight message
        self._usage_last_emit = 0.0     # monotonic ts of the last throttled live emit
        # Per-request prompt-cache counters of the turn (prompt_cache.py).
        self._turn_cache = prompt_cache.new_turn_cache()
        self._generation_characters = 0
        self._generation_last_emit = 0.0
        self._generation_last_sent = 0
        self._gen_reset(None)
        self._preview_reset()
        self._claude_stderr_lines: list[str] = []
        # A SystemMessage can veto a prompt before it ever reaches the model
        # (notably an SDK callback-hook timeout). Claude Code still follows
        # that warning with ResultMessage(subtype="success"), so carry the
        # blocking reason to the Result translator and make the stop honest.
        self._blocking_turn_error: str | None = None
        # The CLI is summarising the conversation (`system/status:compacting`
        # until `status:null`, `compact_boundary` or the turn's end). Read by
        # server.py's post-replay status frame: the `compacting` events that
        # toggle it are transient.
        self.compacting = False
        self._stopped = asyncio.Event()
        self._ready_evt = asyncio.Event()
        self._error_msg: str | None = None
        # Runtime-only correlation for a turn driven by peer_send. The server
        # consumes this private marker before persistence/broadcast and uses it
        # to return exactly this turn's final assistant answer to the sender.
        self._active_peer_request_id: str | None = None
        self._peer_turn_done = asyncio.Event()
        self._peer_turn_done.set()
        # A peer request sent mid-turn, until the CLI is seen reading it
        # (_peer_note_request_start), and whether it then shares a turn.
        self._peer_pending_id: str | None = None
        self._peer_shared_turn = False
        # Our prompts' uuids (`_send_prompt`) ⇒ {"cmid": the hub's
        # client_message_id, "peer": peer request id}, until a result names
        # them. Bounded; reset per client.
        self._prompt_uuids: OrderedDict[str, dict[str, Any]] = OrderedDict()
        # This CLI names the prompts a turn took (`_taken_uuids`): learned
        # from the first message that does. Until then, the heuristics alone.
        self._uuid_echo = False
        # `provider_notice`s already sent: every init repeats them.
        self._notices_sent: set[str] = set()
        # This CLI process sends next-prompt suggestions (`_run`, §14.138).
        self._suggestions = False
        # Hub inputs written while a turn ran, not yet read by the CLI:
        # uuid ⇒ client_message_id. `inputs_taken` tells the hub when they
        # are (their bubbles stop saying "waiting").
        self._waiting: OrderedDict[str, str] = OrderedDict()
        # Asked to be read at once before their write (`send_now` raced it).
        self._send_now_wanted: set[str] = set()
        # The CLI's init `capabilities[]` (this process): `send_now` needs
        # `interrupt_send_now_v1` (an older CLI takes it for a plain interrupt).
        self._cli_capabilities: set[str] = set()
        self._peer_defer_task: asyncio.Task | None = None
        # A fresh Event per turn lets interrupt wait for exactly the turn it
        # interrupted, even if a new prompt starts immediately after its result.
        self._turn_done = asyncio.Event()
        self._turn_done.set()

    # ── Public API ───────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Starts the session: launches a task that keeps the SDK open."""
        if self._main_task is not None:
            return
        if not SDK_AVAILABLE:
            self.status = "error"
            self._error_msg = f"claude_agent_sdk not importable: {SDK_IMPORT_ERROR}"
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
            await self._save_state()
            return
        self._main_task = asyncio.create_task(self._run(), name=f"session-{self.session_id}")

    async def stop(self, *, mark: str = "sleeping") -> None:
        if self._endpoint_proxy:
            self._endpoint_proxy.stop()
            self._endpoint_proxy = None
        """Cleanly stops the session (mark: 'sleeping' or 'killed')."""
        self.status = mark
        self.compacting = False
        self._turn_done.set()
        self._emit("status", status=mark)
        # Cancel in-flight promises so the main loop doesn't hang
        for fut in self._pending_perms.values():
            if not fut.done():
                fut.cancel()
        self._pending_perms.clear()
        await self._stdin_queue.put(None)  # EOF
        if self._main_task is not None:
            try:
                await asyncio.wait_for(self._main_task, timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self._main_task.cancel()
        self._main_task = None
        self._stopped.set()
        await self._save_state()

    async def force_stop(self) -> None:
        """Brutally cancels the session without waiting for the SDK.

        Use case: the SDK is blocked (tool that doesn't return, the soft
        `interrupt` has no visible effect). We cancel the main task
        fire-and-forget: the session goes to 'sleeping' immediately and
        the user can resume. The cancelled task may continue to live
        for some time in the background until the SDK returns — its
        `finally` is guarded so it doesn't overwrite the state of a session
        we may have restarted in the meantime.
        """
        self.status = "sleeping"
        self.compacting = False
        self._turn_done.set()
        self._emit("status", status="sleeping")
        self._emit("interrupted", forced=True)
        for fut in self._pending_perms.values():
            if not fut.done():
                fut.cancel()
        self._pending_perms.clear()
        old_task = self._main_task
        self._main_task = None
        self._client = None
        self._client_ctx = None
        self._stopped.set()
        if old_task is not None and not old_task.done():
            old_task.cancel()  # fire-and-forget: we don't wait
        await self._save_state()

    async def send_input(self, content: str, *, peer_request_id: str | None = None,
                         client_message_id: str | None = None, send_now: bool = False,
                         composed: bool = False) -> dict[str, Any]:
        """→ `tracked`: an `inputs_taken` will name this input when the CLI
        reads it (a mid-turn write waits for the next request; a prompt the
        CLI names, for the turn it opens). `send_now`: it can be pressed.
        `composed`: another session wrote it (a peer's reply), see
        `_send_prompt`; a peer request is composed by its id alone."""
        if self.status not in ("active", "thinking", "starting"):
            raise RuntimeError(f"session {self.session_id} not running (status={self.status})")
        if send_now and client_message_id and self._can_send_now():
            self._send_now_wanted.add(client_message_id)
            while len(self._send_now_wanted) > 64:
                self._send_now_wanted.pop()
        tracked = bool(client_message_id) and (self._uuid_echo or self.status == "thinking")
        await self._stdin_queue.put({
            "type": "user_message", "content": content,
            "peer_request_id": peer_request_id,
            "client_message_id": client_message_id,
            "composed": composed is True,
        })
        return {"tracked": tracked, "send_now": tracked and self._can_send_now(),
                "cancel": tracked}

    def _can_send_now(self) -> bool:
        return "interrupt_send_now_v1" in self._cli_capabilities

    async def send_now(self, client_message_id: str) -> dict[str, Any]:
        """Have the CLI read a waiting input NOW: the `interrupt` control
        request with `send_now` + its uuid stops the running step (command
        included) and opens a turn for it. Not written yet ⇒ pressed right
        after its write. → `outcome`: the CLI's `stopped` / `delivering` /
        `nothing_waiting`."""
        if not self._can_send_now():
            return {"ok": False, "error": "this CLI cannot send a waiting message now"}
        uuid_ = next((u for u, c in self._waiting.items() if c == client_message_id), None)
        if uuid_ is None:
            if any(w.get("cmid") == client_message_id and w.get("taken") for w in self._prompt_uuids.values()):
                return {"ok": True, "outcome": "nothing_waiting"}
            self._send_now_wanted.add(client_message_id)
            return {"ok": True, "pending": True}
        return await self._press(uuid_)

    async def _press(self, uuid_: str) -> dict[str, Any]:
        if not self._can_send_now():
            return {"ok": False, "error": "this CLI cannot send a waiting message now"}
        send = getattr(getattr(self._client, "_query", None), "_send_control_request", None)
        if send is None:
            return {"ok": False, "error": "session not running"}
        try:
            res = await asyncio.wait_for(
                send({"subtype": "interrupt", "send_now": True, "message_uuid": uuid_}), timeout=15.0)
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}
        outcome = res.get("send_now") if isinstance(res, dict) else None
        return {"ok": True, **({"outcome": outcome} if isinstance(outcome, str) else {})}

    async def cancel_input(self, client_message_id: str) -> dict[str, Any]:
        """Withdraw an input no turn has read yet (§14.125). Not written yet
        (the input loop waits, e.g. behind a peer turn) ⇒ dropped from our
        queue; written mid-turn ⇒ the CLI's `cancel_async_message` drops it
        from its command queue. → `cancelled`: True = no turn will read it;
        False + `reason: "read"` = too late, a turn has it."""
        # `asyncio.Queue` keeps its items in a deque; nothing joins this queue.
        pending = getattr(self._stdin_queue, "_queue", None)
        if pending is not None:
            for item in list(pending):
                if isinstance(item, dict) and item.get("type") == "user_message" \
                        and item.get("client_message_id") == client_message_id:
                    try:
                        pending.remove(item)
                    except ValueError:
                        break
                    self._send_now_wanted.discard(client_message_id)
                    return {"ok": True, "cancelled": True}
        uuid_ = next((u for u, c in self._waiting.items() if c == client_message_id), None)
        if uuid_ is None:
            return {"ok": True, "cancelled": False, "reason": "read"}
        send = getattr(getattr(self._client, "_query", None), "_send_control_request", None)
        if send is None:
            return {"ok": False, "error": "session not running"}
        try:
            res = await asyncio.wait_for(
                send({"subtype": "cancel_async_message", "message_uuid": uuid_}), timeout=15.0)
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}
        if not (isinstance(res, dict) and res.get("cancelled") is True):
            return {"ok": True, "cancelled": False, "reason": "read"}
        self._waiting.pop(uuid_, None)
        # No `inputs_taken` may ever name it.
        who = self._prompt_uuids.get(uuid_)
        if who is not None:
            who["taken"] = True
        return {"ok": True, "cancelled": True}

    def _inputs_taken(self, uuids: Any) -> None:
        """The CLI read these inputs: tell the hub, once each, by its ids
        (it marked them waiting if they reached a busy session)."""
        taken: list[str] = []
        for u in list(uuids):
            self._waiting.pop(u, None)
            who = self._prompt_uuids.get(u)
            if who and who.get("cmid") and not who.get("taken"):
                who["taken"] = True
                taken.append(who["cmid"])
        if taken:
            self._emit("inputs_taken", client_message_ids=taken)

    def _prompt_uuid(self, *, cmid: str | None, peer: str | None) -> str:
        """A FRESH uuid for one prompt write (see `_send_prompt`)."""
        u = str(_uuid.uuid4())
        self._prompt_uuids[u] = {"cmid": cmid, "peer": peer}
        while len(self._prompt_uuids) > 64:
            self._prompt_uuids.popitem(last=False)
        return u

    def _peer_uuid(self, peer_id: str | None) -> str | None:
        if not peer_id:
            return None
        for u, who in self._prompt_uuids.items():
            if who.get("peer") == peer_id:
                return u
        return None

    async def interrupt(self) -> None:
        client = self._client
        if client is None:
            if self.status == "thinking":
                await self.force_stop()
            return
        turn_done = self._turn_done if self.status == "thinking" else None
        try:
            await asyncio.wait_for(client.interrupt(), timeout=INTERRUPT_TIMEOUT_SECONDS)
            self._emit("interrupted")
        except Exception as e:
            self._emit("error", msg=f"interrupt: {e}")
            if turn_done is not None and self._turn_done is turn_done and self.status == "thinking":
                await self.force_stop()
            return
        if turn_done is not None:
            try:
                await asyncio.wait_for(turn_done.wait(), timeout=INTERRUPT_TIMEOUT_SECONDS)
            except asyncio.TimeoutError:
                if self._turn_done is turn_done and self.status == "thinking":
                    await self.force_stop()

    def _late_task_run(self, task_id: Any, data: Any) -> bool:
        """True for a frame of a background task's EARLIER run. A resumed
        sub-agent keeps its task_id and gets a new `run_id`; the SDK says one
        task's run ids sort, as strings, in the order the runs opened. A late
        "finished" would end the run at work. No run_id (older CLI) ⇒ False."""
        run = data.get("run_id") if isinstance(data, dict) else None
        if not isinstance(task_id, str) or not isinstance(run, str) or not run:
            return False
        runs = getattr(self, "_task_runs", None)
        if runs is None:
            runs = self._task_runs = {}
        newest = runs.get(task_id)
        if newest is not None and run < newest:
            return True
        runs.pop(task_id, None)
        runs[task_id] = run
        while len(runs) > 500:
            runs.pop(next(iter(runs)))
        return False

    async def stop_bg_task(self, task_id: str) -> None:
        """Stop ONE background task, leaving the session itself alone.

        This is the SDK's `stop_task` control request, NOT `interrupt`: it
        targets a single task_id and the turn/session keeps running. The whole
        point of the button it backs is "kill the sub-task, not the agent".

        The terminal state comes back through the NORMAL event stream, so the
        hub needs no special-casing: the CLI answers with a `task_updated`
        patch whose status is terminal (raw `killed`) and usually — but per the
        SDK docs NOT always — a `task_notification` (`stopped`). That is
        exactly why both hub-side reducers clear a task on a terminal status
        from EITHER message (`app/bgTasks.ts § isTerminalBgStatus`); a kill
        that only produced a `task_updated` would otherwise look like a
        no-op forever.
        """
        if self._client is None:
            raise RuntimeError("session is not running")
        stop = getattr(self._client, "stop_task", None)
        if stop is None:
            # Older claude-agent-sdk: the control request doesn't exist. Say so
            # rather than failing opaquely — the fix is a fleet SDK bump.
            raise RuntimeError("claude-agent-sdk too old: no stop_task support")
        await stop(task_id)

    async def set_permission_mode(self, mode: str) -> None:
        if mode not in CLAUDE_MODES:
            mode = DEFAULT_CLAUDE_MODE
        sdk_mode = _sdk_permission_mode(mode)
        if self._client is not None:
            try:
                applied = await self._client.set_permission_mode(sdk_mode)
            except Exception as e:
                # The CLI refused it: the mode in effect is still the old one.
                self._emit("error", msg=f"set_permission_mode SDK: {e}")
                self._emit("mode_changed", mode=self.permission_mode)
                return
            # SDK ≥0.2.19x answers the mode now in effect (CLI 2.1.319+ can
            # apply another one); None/older SDK ⇒ the one asked for.
            effective = applied.get("mode") if isinstance(applied, dict) else None
            if isinstance(effective, str) and effective != sdk_mode:
                mode = _charon_mode_of_sdk(effective, mode)
        self.permission_mode = mode
        self._emit("mode_changed", mode=mode)
        await self._save_state()

    async def set_model(self, model: str | None, fallback_model: str | None = None) -> None:
        """Update the model for this session.

        Applied LIVE when the SDK supports it (`client.set_model`, streaming
        mode — which is the only mode we run). §14.35 recorded this as
        impossible; it is not, and the deferred sleep+resume dance it described
        was working around a limitation that no longer exists.

        ⚠ The cost is real though: model and effort are part of the prompt-cache
        key, so the next turn re-reads the whole history uncached. That is a
        price to warn about, not a reason to refuse — the CLI itself just shows
        a confirmation dialog. `applied_at_next_start` stays true only when the
        live call is unavailable (no client yet, or an SDK too old).
        """
        self.model = model or None
        if fallback_model is not None:
            self.fallback_model = fallback_model or None
        # The next answer says its model again, even unchanged: the hub judges
        # it against this pick (a stand-in may now be the choice, or not).
        self._effective_model = None
        deferred = self._client is not None
        if self._client is not None:
            setter = getattr(self._client, "set_model", None)
            if callable(setter):
                try:
                    await setter(self.model)
                    deferred = False
                except Exception as e:
                    # Stay deferred rather than lie: the next start applies it.
                    self._emit("error", msg=f"set_model live: {e}")
        self._emit(
            "model_changed",
            model=self.model,
            fallback_model=self.fallback_model,
            applied_at_next_start=deferred,
        )
        await self._save_state()

    async def set_effort(self, effort: str | None, ultracode: bool | None = None,
                         fast_mode: bool | None = None) -> bool | None:
        """Update the effort level (and the ultracode / fast switches).

        Effort applies LIVE (§14.35): the CLI's `apply_flag_settings` sets the
        running session's level, as `/effort` does; a custom endpoint's relay
        reads `self.effort` per request. The ultracode / fast switches stay
        construction-time: one changed since the start keeps the change
        pending till the next start. → `applied_at_next_start` (None: invalid).
        """
        if endpoint_of(self.session_config):
            selected_params(endpoint_of(self.session_config), "claude", self.model or "", effort)
        elif effort is not None and effort not in self.VALID_EFFORTS:
            self._emit("error", msg=f"invalid effort {effort!r} (valid: {self.VALID_EFFORTS})")
            return None
        if effort == "ultracode":  # legacy pseudo-effort (§14.56)
            effort, ultracode = "xhigh", True
        self.effort = effort or None
        if ultracode is not None:
            self.session_config["ultracode"] = bool(ultracode)
        if fast_mode is not None:
            self.session_config["fastMode"] = bool(fast_mode)
        deferred = False
        if self._client is not None:
            started = self._started_switches
            live = endpoint_of(self.session_config) is not None or await self._apply_effort_live(started)
            deferred = not live or started != (bool(self.session_config.get("ultracode")),
                                               bool(self.session_config.get("fastMode")))
        self._emit(
            "effort_changed",
            effort=self.effort,
            ultracode=bool(self.session_config.get("ultracode")),
            fast_mode=bool(self.session_config.get("fastMode")),
            applied_at_next_start=deferred,
        )
        await self._save_state()
        return deferred

    async def set_switch_on_flag(self, on: bool) -> dict[str, Any]:
        """What a safeguards refusal does from now on (§14.143): applied to
        the running CLI, kept for the next start."""
        if self.session_config.get("switchModelsOnFlag") is on:
            return {"ok": True, "noop": True}
        self.session_config["switchModelsOnFlag"] = on
        await self._save_state()
        send = getattr(getattr(self._client, "_query", None), "_send_control_request", None)
        if send is None:
            return {"ok": True, "applied_at_next_start": True}
        try:
            await asyncio.wait_for(send({"subtype": "apply_flag_settings",
                                         "settings": {"switchModelsOnFlag": on}}), timeout=15.0)
        except Exception as e:
            return {"ok": True, "applied_at_next_start": True, "error": str(e)[:200]}
        return {"ok": True}

    @staticmethod
    def _refusal_of_a_part(notice: dict[str, Any]) -> dict[str, Any]:
        """A refusal that ended no turn of ours (a sub-agent's): a line."""
        return {k: v for k, v in notice.items() if k != "declined"}

    async def _apply_effort_live(self, started: tuple[bool, bool] | None) -> bool:
        """`apply_flag_settings {effortLevel}` on the running CLI. ⚠ An
        `effortLevel` sent WITHOUT `ultracode` turns ultracode off: the key
        always rides along, at the value this CLI started with. None = the
        model's default level."""
        send = getattr(getattr(self._client, "_query", None), "_send_control_request", None)
        if send is None or started is None:
            return False
        try:
            await asyncio.wait_for(send({"subtype": "apply_flag_settings", "settings": {
                "effortLevel": self.effort, "ultracode": started[0]}}), timeout=15.0)
            return True
        except Exception as e:
            # Stay deferred rather than lie: the next start applies it.
            self._emit("error", msg=f"effort live: {e}")
            return False

    async def apply_session_config(self, value: dict[str, Any] | None) -> None:
        """Replace construction-time options; the next SDK start applies them."""
        remembered = list(self.session_config.get("allowedTools") or [])
        self.session_config = self._normalize_session_config(value)
        # Remembered allow rules only grow: a hub that sends a config without
        # one it has not persisted yet must not make the next resume ask again.
        merged = list(self.session_config["allowedTools"])
        merged += [r for r in remembered if r not in merged]
        self.session_config["allowedTools"] = merged[-MAX_ALLOWED_TOOLS:]
        await self._save_state()

    def _effective_setting_sources(self) -> list[str]:
        """The settings files this session's CLI actually reads (§14.100)."""
        configured = self.session_config.get("settingSources")
        # `is None` on purpose: [] is a legitimate answer (isolation mode) and
        # a falsy test would turn it back into the default.
        if configured is None:
            return list(self.DEFAULT_SETTING_SOURCES)
        return list(configured)

    @staticmethod
    def _skill_frontmatter(path: Path) -> tuple[str, str | None]:
        name = path.parent.name
        description: str | None = None
        try:
            text = path.read_text(encoding="utf-8", errors="replace")[:65536]
            if text.startswith("---"):
                end = text.find("\n---", 3)
                if end >= 0:
                    for line in text[3:end].splitlines():
                        key, sep, value = line.partition(":")
                        if not sep:
                            continue
                        value = value.strip().strip("'\"")
                        if key.strip() == "name" and value:
                            name = value[:256]
                        elif key.strip() == "description" and value:
                            description = value[:1024]
        except OSError:
            pass
        return name, description

    def _discovered_skills(self) -> list[dict[str, Any]]:
        """Bounded project/user SKILL.md inventory, project definition wins."""
        found: dict[str, dict[str, Any]] = {}
        roots = [
            ((config_dir("claude", self.session_config.get("accountProfile")) / "skills"), "user"),
            (Path(self.cwd) / ".claude" / "skills", "project"),
        ]
        selected = self.session_config.get("skills")
        # A skill only exists for the CLI if the scope it lives in is loaded
        # (§14.100). Listing a user skill as "enabled" while `user` is off is
        # the exact lie this inventory used to tell: the panel offered it, the
        # session had never heard of it, and nothing said why.
        sources = self._effective_setting_sources()
        for root, source in roots:
            try:
                candidates = sorted(root.glob("*/SKILL.md"))[:256]
            except OSError:
                candidates = []
            available = source in sources
            for path in candidates:
                name, description = self._skill_frontmatter(path)
                enabled = available and (
                    selected == "all" or selected is None
                    or isinstance(selected, list) and name in selected)
                entry = {
                    "name": name, "path": str(path), "description": description,
                    "enabled": enabled, "source": source, "available": available,
                }
                if not available:
                    entry["unavailable_reason"] = (
                        f"'{source}' settings are not loaded for this session")
                # A project skill outranks a same-named user one, but only when
                # it is itself reachable — otherwise the reachable one wins.
                previous = found.get(name)
                if previous is None or available or not previous.get("available"):
                    found[name] = entry
        return sorted(found.values(), key=lambda item: str(item["name"]).lower())[:256]

    async def resources(self, force_reload: bool = False) -> dict[str, Any]:
        """Skills plus the live CLI command/plugin catalog for this session."""
        del force_reload  # filesystem reads are already fresh and bounded
        commands: list[dict[str, Any]] = []
        plugins: list[Any] = []
        info: Any = None
        if self._client is not None:
            try:
                info = await self._client.get_server_info()
            except Exception:
                info = None
        if isinstance(info, dict):
            raw_commands = info.get("commands") or info.get("slash_commands") or []
            for command in raw_commands[:200] if isinstance(raw_commands, list) else []:
                if isinstance(command, str):
                    commands.append({"name": command})
                elif isinstance(command, dict):
                    name = command.get("name") or command.get("command")
                    if isinstance(name, str) and name:
                        commands.append({
                            "name": name[:256],
                            "description": str(command.get("description") or "")[:1024] or None,
                            "argument_hint": str(command.get("argumentHint") or
                                                 command.get("argument_hint") or "")[:512] or None,
                        })
            raw_plugins = info.get("plugins")
            if isinstance(raw_plugins, list):
                plugins = raw_plugins[:100]
        return {
            "ok": True, "provider": "claude",
            "skills": self._discovered_skills(),
            "commands": commands, "plugins": plugins,
            # The CLI's own skill names (from its init message), so a caller
            # can tell skills from commands; absent before the first turn.
            **({"skill_names": self._init_skills} if getattr(self, "_init_skills", None) else {}),
            "running": self._client is not None,
            "configured_skills": self.session_config.get("skills"),
            # What the panel needs to explain a greyed-out skill without the
            # user having to guess which settings files this session reads.
            "setting_sources": self._effective_setting_sources(),
        }

    def respond_permission(
        self, perm_id: str, allow: bool, always: bool = False,
        suggestion: int | None = None, message: str | None = None,
    ) -> bool:
        # `always` is Codex's; Claude remembers through the CLI's own
        # suggestions, picked by index (`_can_use_tool`). `message` = the
        # refusal's reason as the model will read it.
        fut = self._pending_perms.pop(perm_id, None)
        if fut is not None and not fut.done():
            fut.set_result({"allow": bool(allow), "suggestion": suggestion, "message": message})
            return True
        return False

    def respond_question(self, q_id: str, answers: dict | None, decline: str | None = None) -> bool:
        fut = self._pending_perms.pop(q_id, None)
        if fut is not None and not fut.done():
            fut.set_result(_QuestionDeclined(decline) if decline else answers)
            return True
        return False

    def respond_exit_plan(self, q_id: str, decision: str, feedback: str = "") -> bool:
        fut = self._pending_perms.pop(q_id, None)
        if fut is not None and not fut.done():
            fut.set_result({"decision": decision, "feedback": feedback})
            return True
        return False

    async def side_question(self, question: str, history: list[dict[str, str]]) -> dict[str, Any]:
        """A question beside the conversation (`/btw`): the CLI's own
        `side_question` control request answers it on a cache-sharing fork
        with no tools, one turn, nothing written to the transcript — and it
        works while a turn runs. `history` = this session's earlier side
        exchanges, oldest first, so a follow-up has its context."""
        if self._client is None:
            return {"ok": False, "error": "session not running"}
        send = getattr(getattr(self._client, "_query", None), "_send_control_request", None)
        if not callable(send):
            return {"ok": False, "reason": "unsupported", "error": "SDK too old for side questions"}
        try:
            r = await send({"subtype": "side_question", "question": question, "history": history},
                           timeout=SIDE_QUESTION_TIMEOUT_S)
        except Exception as e:
            return {"ok": False, "error": str(e)[:500] or type(e).__name__}
        answer = r.get("response") if isinstance(r, dict) else None
        if not isinstance(answer, str) or not answer.strip():
            return {"ok": False, "error": "the side question got no answer"}
        return {"ok": True, "answer": answer, "synthetic": bool(r.get("synthetic"))}

    # ── /goal (§14.119) ──────────────────────────────────────────────────────
    # The CLI never streams its goal to an SDK host; its transcript records
    # every change (goal_watch.py). Read after each turn, and polled while a
    # goal is active: its evaluator's verdicts land mid-turn, its check-ins
    # open turns of their own.
    def _goal_transcript(self) -> Path | None:
        sid = self.claude_session_id
        if not sid:
            return None
        homes: list[Path] = []
        try:
            homes.append(config_dir("claude", self.session_config.get("accountProfile")))
        except Exception:
            pass
        homes.append(config_dir("claude", None))
        for home in homes:
            found = claude_transcript(home, sid)
            if found is not None:
                return found
        return None

    def _goal_active(self) -> bool:
        goal = self._goal_reader.goal
        return bool(goal) and goal.get("status") == "active"

    async def _refresh_goal(self) -> None:
        reader = self._goal_reader
        try:
            if reader.path is None or reader.path.stem != self.claude_session_id:
                path = await asyncio.to_thread(self._goal_transcript)
                if path is None:
                    return
                reader.reset(path)
            await asyncio.to_thread(reader.scan)
        except Exception as e:
            print(f"[goal] {self.session_id}: transcript read failed: {e}", file=sys.stderr)
            return
        goal = reader.goal
        if self._goal_sent is _UNSENT or goal != self._goal_sent:
            self._goal_sent = dict(goal) if goal else None
            self._emit("goal", goal=goal)
        if self._goal_active() and (self._goal_poll is None or self._goal_poll.done()):
            self._goal_poll = asyncio.create_task(self._poll_goal())

    async def _poll_goal(self) -> None:
        """Re-read while the goal is active and the CLI runs: fast in a turn
        (its verdicts), slow between turns (a check-in opens one)."""
        try:
            while self._client is not None and self._goal_active():
                await asyncio.sleep(5 if self.status == "thinking" else 30)
                reader = self._goal_reader
                before = reader.goal
                await asyncio.to_thread(reader.scan)
                if reader.goal != before:
                    self._goal_sent = dict(reader.goal) if reader.goal else None
                    self._emit("goal", goal=reader.goal)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"[goal] {self.session_id}: poll stopped: {e}", file=sys.stderr)

    async def context_usage(self) -> dict[str, Any]:
        """How full the context window is, right now.

        The hub had a live TOKEN counter (§14.50) but no notion of the window:
        "why did my session suddenly forget things" had no answer in the UI
        until the compaction marker, which arrives only after the fact. This
        answers it before.
        """
        if self._client is None:
            return {"ok": False, "error": "session not running"}
        fn = getattr(self._client, "get_context_usage", None)
        if not callable(fn):
            return {"ok": False, "error": "SDK too old for get_context_usage"}
        try:
            r = await fn()
        except Exception as e:
            return {"ok": False, "error": str(e)}
        if not isinstance(r, dict):
            r = {k: getattr(r, k, None) for k in
                 ("totalTokens", "maxTokens", "percentage", "model",
                  "autoCompactThreshold", "categories")}
        out: dict[str, Any] = {
            "ok": True,
            "provider": "claude",
            # Codex exposes a richer native ThreadStatus; Claude's SDK does
            # not, so report the daemon's authoritative lifecycle in the same
            # envelope rather than leaving the common inspector blank.
            "status": {"type": self.status},
        }
        for src, dst in (("totalTokens", "total_tokens"), ("maxTokens", "max_tokens"),
                         ("percentage", "percentage"), ("model", "model"),
                         ("autoCompactThreshold", "auto_compact_threshold"),
                         ("total_tokens", "total_tokens"), ("max_tokens", "max_tokens")):
            v = r.get(src)
            if isinstance(v, (int, float, str)):
                out[dst] = v
        cats = r.get("categories")
        if isinstance(cats, list):
            out["categories"] = [
                {"name": _field(c, "name", "category"), "tokens": _field(c, "tokens", "count")}
                for c in cats[:20]
            ]
        out.update(_usage_drivers(r))
        return out

    async def mcp_status(self) -> dict[str, Any]:
        """Per-server MCP health. Charon exposed no MCP surface at all, so a
        server that failed to connect was invisible — the tools simply were not
        there and nothing said why."""
        if self._client is None:
            return {"ok": False, "error": "session not running"}
        fn = getattr(self._client, "get_mcp_status", None)
        if not callable(fn):
            return {"ok": False, "error": "SDK too old for get_mcp_status"}
        try:
            r = await fn()
        except Exception as e:
            return {"ok": False, "error": str(e)}
        servers = r.get("servers") if isinstance(r, dict) else getattr(r, "servers", None)
        out = []
        for sv in (servers or [])[:50]:
            tools = _field(sv, "tools")
            if isinstance(tools, dict):
                tool_names = [str(name) for name in list(tools)[:100]]
            elif isinstance(tools, list):
                tool_names = [str(_field(item, "name") or item) for item in tools[:100]]
            else:
                tool_names = []
            out.append({
                "name": _field(sv, "name"),
                "status": _field(sv, "status", "state"),
                "tool_count": (_field(sv, "tool_count", "toolCount")
                               if _field(sv, "tool_count", "toolCount") is not None
                               else len(tool_names)),
                "tools": tool_names,
                "auth_status": _field(sv, "auth_status", "authStatus"),
                "error": _field(sv, "error", "message"),
            })
        return {"ok": True, "servers": out}

    async def mcp_toggle(self, name: str, enabled: bool) -> dict[str, Any]:
        if self._client is None:
            return {"ok": False, "error": "session not running"}
        fn = getattr(self._client, "toggle_mcp_server", None)
        if not callable(fn):
            return {"ok": False, "error": "SDK too old for toggle_mcp_server"}
        try:
            await fn(name, enabled)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    async def mcp_reconnect(self, name: str) -> dict[str, Any]:
        if self._client is None:
            return {"ok": False, "error": "session not running"}
        fn = getattr(self._client, "reconnect_mcp_server", None)
        if not callable(fn):
            return {"ok": False, "error": "SDK too old for reconnect_mcp_server"}
        try:
            await fn(name)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def subagents(self) -> dict[str, Any]:
        """Which sub-agents this session spawned, and their transcripts.

        A Workflow run showed as "Agent: … — 4m12s — done" and everything the
        sub-agent actually read, searched and concluded was thrown away. The
        transcripts have been sitting on the VPS the whole time
        (`.../subagents/agent-<id>.jsonl`, workflows/<runId>/ included).
        """
        if not self.claude_session_id:
            return {"ok": True, "agents": []}
        try:
            from claude_agent_sdk import list_subagents
        except Exception as e:
            return {"ok": False, "error": f"SDK too old: {e}"}
        try:
            ids = sdk_call(self.session_config.get("accountProfile"), "list_subagents", self.claude_session_id, directory=self.cwd)
        except Exception as e:
            return {"ok": False, "error": str(e)}
        return {"ok": True, "agents": [i for i in (ids or []) if isinstance(i, str)][:200]}

    def subagent_messages(self, agent_id: str, limit: int = 400) -> dict[str, Any]:
        if not self.claude_session_id:
            return {"ok": False, "error": "no transcript"}
        try:
            from claude_agent_sdk import get_subagent_messages
        except Exception as e:
            return {"ok": False, "error": f"SDK too old: {e}"}
        try:
            msgs = sdk_call(self.session_config.get("accountProfile"), "get_subagent_messages", self.claude_session_id, agent_id,
                                         directory=self.cwd)
        except Exception as e:
            return {"ok": False, "error": str(e)}
        out = []
        for m in (msgs or [])[-max(1, min(limit, 400)):]:
            message = _field(m, "message")
            content = _field(message, "content", "text") if message is not None else _field(m, "content", "text")
            content = _subagent_content_text(content)
            out.append({
                "role": _field(message, "role") or _field(m, "role", "type") or "assistant",
                # Bounded: this is a reader, not an export. A runaway sub-agent
                # must not be able to push megabytes through one RPC line.
                "content": content[:8000],
                "uuid": _field(m, "uuid"),
            })
        return {"ok": True, "messages": out}

    def identity(self) -> dict[str, Any]:
        """What Charon calls this session vs what the CLI calls it.

        The dashboard derives its handle from ITS OWN name, so it can display
        `@c8-arene` for a session every tool on the VPS knows as "Développer
        l'arène…". They converge on their own now (write_cli_title re-asserts
        on any difference), but "trust me, it converged" is not something a UI
        should ask of anyone — so report both and let the panel show the gap.
        """
        out: dict[str, Any] = {"ok": True, "name": self.name,
                               "handle": getattr(self, "handle", None),
                               "addressable": bool(getattr(self, "handle", None) and
                                                   getattr(self, "peer_mcp", None)),
                               "claude_session_id": self.claude_session_id}
        if not self.claude_session_id:
            return out
        try:
            from claude_agent_sdk import list_sessions
            for si in sdk_call(self.session_config.get("accountProfile"), "list_sessions", directory=self.cwd) or []:
                if _field(si, "session_id") == self.claude_session_id:
                    for attr in ("custom_title", "title", "summary"):
                        v = _field(si, attr)
                        if isinstance(v, str) and v:
                            out["cli_title"] = v
                            break
                    break
        except Exception as e:
            out["cli_error"] = str(e)
        return out

    def write_cli_title(self, name: str) -> bool:
        """Mirror Charon's session name into the CLI's OWN transcript.

        The CLI keeps its own notion of a session title (what `/rename` sets,
        what `--resume <name>` matches, and what the cross-session addressing
        surfaces as the session's name). Charon has always kept its name purely
        hub-side, so the two disagreed: a session called "frontend" in the
        dashboard was an unnamed uuid to everything running on the VPS.

        `rename_session` appends a custom-title entry, so repeated calls are
        safe — the last one wins. Returns False rather than raising when the
        SDK is too old to export it or the transcript does not exist yet (a
        session that has not produced its first message has no file to title).
        """
        if not self.claude_session_id:
            return False
        try:
            from claude_agent_sdk import rename_session  # type: ignore
        except Exception:
            return False
        try:
            sdk_call(self.session_config.get("accountProfile"), "rename_session", self.claude_session_id, name, directory=self.cwd)
            return True
        except Exception:
            # FileNotFoundError (no transcript yet), ValueError (bad title) —
            # all non-fatal: the hub remains the source of truth for the name.
            return False

    def _queue_cli_title(self, name: str) -> None:
        """`write_cli_title` OFF the event loop: `_translate` runs on the loop
        every session and shell shares, and an isolated account profile spawns
        an interpreter for it. One write in flight; a name that changed in the
        meantime converges at the next turn boundary like any failed write."""
        pending = self._cli_title_task
        if pending is not None and not pending.done():
            return

        async def write() -> None:
            if await asyncio.to_thread(self.write_cli_title, name):
                self._cli_title_value = name

        self._cli_title_task = asyncio.get_running_loop().create_task(write())

    def to_info(self) -> dict[str, Any]:
        return {
            "kind": "claude",
            "session_id": self.session_id,
            "claude_session_id": self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": getattr(self, "handle", None),
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode,
            "status": self.status,
            "model": self.model,
            "fallback_model": self.fallback_model,
            "effort": self.effort,
            "provider_config": public_config(self.session_config),
        }

    def to_persist(self) -> dict[str, Any]:
        # Persisted status: reflects the current state. At boot, _restore_existing
        # does NOT restore "killed" or "sleeping" sessions (explicit pause),
        # but does resume "active" / "thinking" / "starting" / "error".
        persist_status = self.status
        if persist_status in ("starting", "thinking"):
            persist_status = "active"
        return {
            "kind": "claude",
            "session_id": self.session_id,
            "claude_session_id": self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": getattr(self, "handle", None),
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            # Claude's native --name is a start-time flag; persist it so CLI
            # interoperability survives daemon restarts.
            "cli_name": self.cli_name,
            "permission_mode": self.permission_mode,
            "status": persist_status,
            "model": self.model,
            "fallback_model": self.fallback_model,
            "effort": self.effort,
            "provider_config": self.session_config,
            "native_empty": self.native_empty,
        }

    # ── Internals ────────────────────────────────────────────────────────────
    def _gen_reset(self, block: dict[str, Any] | None) -> None:
        """A new content block (None: a new request, nothing streamed yet)."""
        self._gen_block = block
        self._gen_block_chars = 0
        self._gen_tail = ""
        self._gen_json = ""
        self._gen_detail: str | None = None

    def _preview_reset(self) -> None:
        """No text block previewing (a new turn, or its text was resolved)."""
        self._pv_open = False
        self._pv_index: int | None = None
        self._pv_text = ""
        self._pv_sent = 0       # characters of `_pv_text` sent (a Python index)
        self._pv_sent_u16 = 0   # the same, in UTF-16 code units: the wire offset
        self._pv_last_emit = float("-inf")  # the first delta goes out at once

    def _preview_retract(self, out: list[dict[str, Any]]) -> None:
        """The previewed block will get no AssistantMessage (a retried or cut
        request): the browser drops what it showed of it."""
        if self._pv_sent:
            out.append({"event": "assistant_preview", "clear": True})
        self._preview_reset()

    def _preview_frame(self) -> dict[str, Any]:
        # `offset` is counted in UTF-16 code units, as the browser measures
        # the text it holds (JS `length`): an emoji outside the BMP is ONE
        # Python character but TWO units there, and a code-point offset made
        # every later frame of the block look like a gap (dropped).
        delta = self._pv_text[self._pv_sent:]
        ev = {"event": "assistant_preview", "offset": self._pv_sent_u16, "delta": delta}
        self._pv_sent = len(self._pv_text)
        self._pv_sent_u16 += len(delta.encode("utf-16-le")) // 2
        self._pv_last_emit = time.monotonic()
        return ev

    def _generation_event(self) -> dict[str, Any]:
        """`generation_progress`: the request's text/thinking characters (as
        before) + the main thread's block being generated (agent >= 0.136.0)."""
        ev: dict[str, Any] = {"event": "generation_progress", "characters": self._generation_characters}
        block = self._gen_block
        ev["block"] = block["kind"] if block else None
        if block:
            ev["index"] = block["index"]
            ev["block_chars"] = self._gen_block_chars
            if block.get("tool"):
                ev["tool"] = block["tool"]
            if self._gen_detail:
                ev["detail"] = self._gen_detail
            if block["kind"] == "thinking" and self._gen_tail:
                ev["tail"] = self._gen_tail
        return ev

    def _emit(self, event: str, **fields: Any) -> None:
        msg = {"event": event, "session_id": self.session_id}
        msg.update(fields)
        self._tag_account(msg)
        tag_peer_event(msg, self)
        try:
            self._emit_to_server(redact(msg, endpoint_of(self.session_config)))
        except Exception:
            traceback.print_exc(file=sys.stderr)

    def _tag_account(self, msg: dict[str, Any]) -> None:
        """Stamp account state with the profile that produced it. EVERY emit
        path owes this (`_emit` AND `_wire_event`): an untagged reading is
        filed by the hub under whatever profile it guesses (§14.58)."""
        if msg.get("event") != "rate_limit":
            return
        profile = self.session_config.get("accountProfile", "default")
        # A start-time probe that failed left no key; the last verified one
        # still beats null, which the hub would read as another account.
        if getattr(self, "_account_key", None) is None:
            self._account_key = cached_account_key("claude", profile)
        msg.update(account_profile=profile, account_key=self._account_key)

    def _wire_event(self, event: dict[str, Any]) -> dict[str, Any]:
        msg = {"session_id": self.session_id, **event}
        self._tag_account(msg)
        tag_peer_event(msg, self)
        return msg

    async def _save_state(self) -> None:
        try:
            res = self._on_state_change()
            if asyncio.iscoroutine(res):
                await res
        except Exception:
            traceback.print_exc(file=sys.stderr)

    def _on_claude_stderr(self, line: str) -> None:
        s = line.rstrip("\n")
        if not s:
            return
        self._claude_stderr_lines.append(s)
        if len(self._claude_stderr_lines) > 120:
            self._claude_stderr_lines = self._claude_stderr_lines[-120:]
        # Mirror to our stderr for local debugging
        print(f"[claude {self.session_id}] {s}", file=sys.stderr, flush=True)

    def _captured_stderr(self) -> str:
        return "\n".join(self._claude_stderr_lines).strip()

    def _format_err(self, label: str, e: Exception) -> str:
        parts = [f"{label}: {e}"]
        for attr in ("exit_code", "cmd"):
            v = getattr(e, attr, None)
            if v is not None:
                parts.append(f"{attr}={v}")
        captured = self._captured_stderr()
        if captured:
            parts.append("--- claude CLI stderr ---\n" + captured[-3000:])
        sdk_stderr = getattr(e, "stderr", None)
        if sdk_stderr and "Check stderr output for details" not in str(sdk_stderr):
            parts.append("--- SDK.e.stderr ---\n" + str(sdk_stderr)[:1000])
        parts.append("--- traceback ---\n" + traceback.format_exc())
        return "\n".join(parts)

    # ── Hooks ────────────────────────────────────────────────────────────────
    def _snapshot_file(self, file_path: str, phase: str, tool_use_id: str | None) -> None:
        try:
            # Never the whole file: an edit of a huge one would load it all in
            # the runtime (§14.117). A truncated snapshot's size is its bytes.
            with open(file_path, "r", errors="replace") as f:
                content = f.read(SNAPSHOT_MAX + 1)
            size = len(content)
            truncated = False
            if size > SNAPSHOT_MAX:
                content = content[:SNAPSHOT_MAX]
                truncated = True
                try:
                    size = os.path.getsize(file_path)
                except OSError:
                    pass
            self._emit(
                "edit_snapshot",
                phase=phase,
                tool_use_id=tool_use_id or "",
                file_path=file_path,
                content=content,
                size=size,
                truncated=truncated,
            )
        except FileNotFoundError:
            self._emit(
                "edit_snapshot",
                phase=phase,
                tool_use_id=tool_use_id or "",
                file_path=file_path,
                content=None,
                size=0,
                truncated=False,
            )
        except Exception as e:
            self._emit("error", msg=f"snapshot {phase}: {e}")

    async def _pre_tool_use(self, input_data, tool_use_id, context):
        tool_name = (input_data or {}).get("tool_name", "?")
        tool_input = (input_data or {}).get("tool_input", {}) or {}

        # AskUserQuestion → let can_use_tool handle it (dedicated UI)
        if tool_name == "AskUserQuestion":
            return {"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "ask",
                "permissionDecisionReason": "dashboard handles AskUserQuestion",
            }}

        # ExitPlanMode: only reachable when the model entered plan mode on its
        # own (Charon offers no plan mode). Allow it, then put the CLI back on
        # the session's mode rather than wherever plan mode left it.
        if tool_name == "ExitPlanMode":
            asyncio.create_task(self._restore_mode_after_exit_plan())
            return {"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
            }}

        # Snapshot the editing tools BEFORE anything decides: PostToolUse needs
        # the original content to build the diff, whichever path allows it.
        if tool_name in SNAPSHOT_TOOLS:
            fp = tool_input.get("file_path")
            if fp:
                self._snapshot_file(fp, "before", tool_use_id)

        # Charon's own bookkeeping and peer tools: never worth a card.
        if tool_name in AUTO_ALLOW_TOOLS:
            return {"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
            }}

        # Bypass: everything passes. The CLI may still escalate a call this
        # allow cannot cover (its bypass-immune checks); `_can_use_tool`
        # answers those too.
        if self.permission_mode == "bypass":
            return {"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
            }}

        # normal / acceptEdits / auto: the CLI's own permission engine decides
        # (its read-only allow-list, the settings rules, acceptEdits, the auto
        # classifier). Whatever still needs a person reaches `_can_use_tool`.
        return {}

    async def _ask_dashboard_permission(
        self,
        *,
        tool_name: str,
        tool_input: dict,
        perm_id: str,
        reason: str | None = None,
        suggestions: list[dict[str, Any]] | None = None,
        context: Any = None,
    ) -> dict[str, Any] | None:
        """Emits permission_request to the dashboard and awaits the response.

        Returns None on timeout/cancellation, else `{"allow": bool,
        "suggestion": int | None}` — the index of the CLI suggestion (one of
        `suggestions`, its "don't ask again" options) the answer picked.
        """
        loop = asyncio.get_event_loop()
        fut = loop.create_future()
        self._pending_perms[perm_id] = fut
        timeout_seconds = 600
        extra: dict[str, Any] = {}
        if isinstance(reason, str) and reason.strip():
            extra["reason"] = reason.strip()[:2000]
        if suggestions:
            extra["suggestions"] = suggestions
        # The CLI's own card text (`ToolPermissionContext`): its sentence, a
        # subtitle, the path that triggered it, the sub-agent asking.
        for attr, wire, cap in (("title", "title", 300), ("description", "description", 600),
                                ("blocked_path", "blocked_path", 1024), ("agent_id", "agent_id", 120)):
            v = getattr(context, attr, None)
            if isinstance(v, str) and v.strip():
                extra[wire] = v.strip()[:cap]
        self._emit(
            "permission_request", id=perm_id, tool=tool_name, input=tool_input,
            expires_at=int(time.time()) + timeout_seconds + 1, **extra,
        )
        try:
            answer = await asyncio.wait_for(fut, timeout=timeout_seconds)
        except asyncio.TimeoutError:
            self._pending_perms.pop(perm_id, None)
            self._emit(
                "interaction_resolved", id=perm_id, kind="permission",
                outcome="expired",
            )
            return None
        except asyncio.CancelledError:
            self._pending_perms.pop(perm_id, None)
            self._emit(
                "interaction_resolved", id=perm_id, kind="permission",
                outcome="cancelled",
            )
            return None
        if isinstance(answer, dict):
            return answer
        return {"allow": bool(answer), "suggestion": None}

    async def _can_use_tool(self, tool_name, tool_input, context):
        from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny  # type: ignore

        if tool_name == "AskUserQuestion":
            questions = (tool_input or {}).get("questions") or []
            qid = "q_" + str(getattr(context, "tool_use_id", None) or id(tool_input))
            loop = asyncio.get_event_loop()
            fut = loop.create_future()
            self._pending_perms[qid] = fut
            timeout_seconds = 1800
            self._emit(
                "user_question", id=qid, questions=questions,
                expires_at=int(time.time()) + timeout_seconds + 1,
            )
            try:
                answers = await asyncio.wait_for(fut, timeout=timeout_seconds)
            except asyncio.TimeoutError:
                self._pending_perms.pop(qid, None)
                self._emit(
                    "interaction_resolved", id=qid, kind="question",
                    outcome="expired",
                )
                return PermissionResultDeny(message="timeout (30min without response from the dashboard)")
            except asyncio.CancelledError:
                self._pending_perms.pop(qid, None)
                self._emit(
                    "interaction_resolved", id=qid, kind="question",
                    outcome="cancelled",
                )
                return PermissionResultDeny(message="session paused")
            if isinstance(answers, _QuestionDeclined):
                return PermissionResultDeny(message=answers.message)
            if not isinstance(answers, dict):
                return PermissionResultDeny(message="invalid response from the dashboard")
            return PermissionResultAllow(
                updated_input={"questions": questions, "answers": answers}
            )

        # The CLI asks here whenever its own engine wants a person: a call no
        # rule or mode covers, a bypass-immune safety check (an rm on a
        # computed path, a write under .claude/…), an escalated auto-mode call.
        # Bypass answers them all; every other mode puts a card up.
        reason = getattr(context, "decision_reason", None)
        if self.permission_mode == "bypass":
            print(f"bypass: allowed {tool_name}" + (f" ({reason})" if reason else ""),
                  file=sys.stderr)
            return PermissionResultAllow()
        # The CLI's own "don't ask again" options. Kept as objects to hand one
        # back verbatim, and serialized in the same order for the card.
        offered: list[tuple[Any, dict[str, Any]]] = []
        for update in getattr(context, "suggestions", None) or []:
            try:
                offered.append((update, update.to_dict()))
            except Exception:
                continue
        perm_id = "perm_" + str(getattr(context, "tool_use_id", None) or id(tool_input))
        answer = await self._ask_dashboard_permission(
            tool_name=tool_name,
            tool_input=tool_input or {},
            perm_id=perm_id,
            reason=reason,
            suggestions=[wire for _, wire in offered],
            context=context,
        )
        if answer is None:
            return PermissionResultDeny(message="timeout (10min without response from the dashboard)")
        if not answer.get("allow"):
            return PermissionResultDeny(message=answer.get("message") or "denied by the dashboard")
        index = answer.get("suggestion")
        if isinstance(index, int) and not isinstance(index, bool) and 0 <= index < len(offered):
            update = offered[index][0]
            await self._remember_permission_update(update)
            return PermissionResultAllow(updated_permissions=[update])
        return PermissionResultAllow()

    async def _remember_permission_update(self, update: Any) -> None:
        """Mirror an accepted CLI suggestion into Charon's own state.

        The CLI applies the update itself; this keeps Charon truthful about it.
        A mode switch becomes the session's mode (the composer shows it), and
        allow rules join `allowedTools`, which every later client construction
        passes back — so a resume does not ask again (the CLI keeps `session`
        rules in memory only, and Charon does not load `local` settings by
        default). Directory grants stay session-scoped, as in the CLI.
        """
        kind = getattr(update, "type", None)
        if kind == "setMode":
            mode = _CHARON_MODE_OF_CLI.get(getattr(update, "mode", None) or "")
            if mode and mode != self.permission_mode:
                self.permission_mode = mode
                self._emit("mode_changed", mode=mode)
                await self._save_state()
            return
        if kind != "addRules" or getattr(update, "behavior", None) != "allow":
            return
        rules = list(self.session_config.get("allowedTools") or [])
        for rule in getattr(update, "rules", None) or []:
            text = _rule_string(rule)
            if text and text not in rules:
                rules.append(text)
        if rules != list(self.session_config.get("allowedTools") or []):
            self.session_config["allowedTools"] = rules[-MAX_ALLOWED_TOOLS:]
            await self._save_state()

    async def _restore_mode_after_exit_plan(self) -> None:
        await asyncio.sleep(0.05)
        if self._client is None:
            return
        try:
            await self._client.set_permission_mode(_sdk_permission_mode(self.permission_mode))
        except Exception as e:
            print(f"set_permission_mode post-exit-plan: {e}", file=sys.stderr)

    async def _post_tool_use(self, input_data, tool_use_id, context):
        tool_name = (input_data or {}).get("tool_name", "?")
        tool_input = (input_data or {}).get("tool_input", {}) or {}
        if tool_name in SNAPSHOT_TOOLS:
            fp = tool_input.get("file_path")
            if fp:
                self._snapshot_file(fp, "after", tool_use_id)
        if tool_name == "PushNotification":
            # The CLI pushes only to the Claude mobile app (Remote Control),
            # never on here, and answers "not sent". The hub relays the call
            # itself (`_relayPushNotification`): say so, or the model believes
            # the user was never told.
            return {"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": _PUSH_RELAYED_NOTE,
            }}
        return {}

    async def _emit_model_catalog(self, client) -> None:
        """Report the model catalog THIS ACCOUNT actually has, with per-model
        effort support.

        Replaces three hand-maintained sources of the same truth: `VALID_EFFORTS`
        here, `isKnownEffort` in TS, and the "ultracode only on xhigh-capable
        models" rule in knownModels.ts (§14.35/§14.56). Those lists lie whenever
        Anthropic moves the levels — offering `max` on a model that 400s on it.

        Also solves what §14.43 could not: a live catalog with NO api key. The
        OAuth token cannot call GET /v1/models, but the CLI already knows, and
        `resolvedModel` resolves aliases for us (`default` →
        `claude-opus-5[1m]`, hence the `[1m]` handling in isPlausibleModelId).

        Best-effort and out of band: a session must never fail to start because
        the catalog could not be read.
        """
        try:
            info = await client.get_server_info()
        except Exception:
            return
        if not isinstance(info, dict):
            return
        models = info.get("models")
        if not isinstance(models, list):
            return
        out = []
        for m in models[:60]:
            mid = _field(m, "value", "id", "model")
            if not isinstance(mid, str) or not mid:
                continue
            entry: dict[str, Any] = {"id": mid}
            for src, dst in (("resolvedModel", "resolved"),
                             ("displayName", "label"),
                             ("description", "hint")):
                v = _field(m, src)
                if isinstance(v, str) and v:
                    entry[dst] = v
            lv = _field(m, "supportedEffortLevels", "supported_effort_levels")
            if isinstance(lv, list):
                entry["efforts"] = [x for x in lv if isinstance(x, str)]
            for src, dst in (("supportsEffort", "supports_effort"),
                             ("supportsAdaptiveThinking", "supports_adaptive_thinking")):
                v = _field(m, src)
                if isinstance(v, bool):
                    entry[dst] = v
            out.append(entry)
        if out:
            try:
                self._emit("session_info", models=out)
            except Exception:
                pass

    async def _on_stop_hook(self, input_data, tool_use_id, context):
        """The turn ended — report what is STILL RUNNING, authoritatively.

        §14.91 exists because "the turn ended" and "the session is done" are
        different facts, and the hub could only tell them apart by rebuilding a
        registry from persisted `bg_task` rows: burial rows when the CLI dies,
        three triggers, a 24h age cap, and two terminal-word lists that drifted.

        The Stop hook (CLI >= 2.1.145) simply hands us `background_tasks` — what
        is alive at this instant, from the process that owns them. Emitted as
        its own durable event rather than folded into `stop`, because hook and
        ResultMessage ordering is not guaranteed: the hub applies whichever
        arrives, and a late `turn_end` corrects the status a beat later instead
        of racing it.
        """
        d = input_data if isinstance(input_data, dict) else {}
        payload: dict[str, Any] = {"event": "turn_end"}
        bg = d.get("background_tasks")
        if isinstance(bg, list):
            # Ids only: the hub already holds the descriptions, and a hook
            # payload is not a place to re-ship them.
            ids = []
            for t in bg:
                tid = _field(t, "task_id", "taskId", "id")
                if isinstance(tid, str) and tid:
                    ids.append(tid)
            payload["background_tasks"] = ids
        # What will wake this session later (CronCreate / ScheduleWakeup /
        # /loop), from the process that owns it: authoritative at each turn
        # end, like `background_tasks`. Absent ⇒ an older CLI, not "none".
        crons = scheduled_tasks(d.get("session_crons"))
        if crons is not None:
            payload["scheduled_tasks"] = crons
            payload["schedule_tz"] = local_tz()
        last = d.get("last_assistant_message")
        if isinstance(last, str) and last:
            # Bounded: this is a classification signal (§14.68), not content —
            # the real text already arrived as assistant_text.
            payload["last_assistant_message"] = last[:2000]
        try:
            self._emit(payload.pop("event"), **payload)
        except Exception:
            pass
        return {}

    def _note_unprompted_turn(self, ev: Any) -> None:
        """The CLI opened a turn nobody sent (status was idle). Either a
        background task's wake-up — whose Task* messages came first — or a
        scheduled task firing, whose prompt no stream message carries: say so,
        durably, and the hub names the task that was due (lib/scheduledTasks.ts).
        A relayed peer message is its own turn opener and says itself."""
        notified, self._bg_notified = self._bg_notified, False
        if notified:
            return
        fields: dict[str, Any] = {}
        if type(ev).__name__ == "UserMessage":
            if getattr(getattr(ev, "origin", None), "kind", None) in ("peer", "task-notification"):
                return
            content = getattr(ev, "content", None)
            if isinstance(content, str) and content:
                fields["prompt"] = content[:UNPROMPTED_PROMPT_MAX]
        # An active /goal re-opens the session by itself ("Goal check-in"):
        # the hub names that rather than a scheduled task (§14.119).
        if self._goal_active():
            fields["goal_active"] = True
        try:
            self._emit("unprompted_turn", **fields)
        except Exception:
            pass

    # ── Translate SDK events → our protocol ──────────────────────────────────
    def _translate(self, ev) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        try:
            # Session id (often in SystemMessage data['session_id'])
            try:
                data = getattr(ev, "data", None)
                if isinstance(data, dict):
                    sid = data.get("session_id")
                    if sid and not self._session_id_emitted:
                        self.claude_session_id = sid
                        out.append({"event": "session_id", "claude_session_id": sid})
                        self._session_id_emitted = True
                        if self.name and self.name != self._cli_title_value:
                            self._queue_cli_title(self.name)
                        # Save async — fire and forget
                        asyncio.create_task(self._save_state())
            except Exception:
                pass
            session_attr = getattr(ev, "session_id", None)
            if session_attr and not self._session_id_emitted:
                self.claude_session_id = session_attr
                out.append({"event": "session_id", "claude_session_id": session_attr})
                self._session_id_emitted = True
                asyncio.create_task(self._save_state())

            ev_type = type(ev).__name__
            if ev_type == "AssistantMessage":
                # Extract the API-confirmed model for this turn. AssistantMessage
                # has `.model: str` (per SDK >= 0.2.82 dataclass). When it
                # changes from what we last reported, emit `effective_model`
                # so Charon can display the truth alongside the configured
                # model. Old SDKs without `.model` → getattr returns None and
                # we just skip.
                # Main thread only: a sub-agent (Task tool) runs its own model,
                # and the CLI's `<synthetic>` notices are no model at all —
                # either would read as a switch (strict sessions stop on one).
                msg_model = getattr(ev, "model", None)
                # Whose text this is, said on each block: the CLI's own notices
                # (API errors, limits) are `<synthetic>`. The hub classifies a
                # failed turn from a bubble's text ONLY then — a model's real
                # reply opening with "Rate limit…" is no error. Unknown model
                # (old SDK) = not said: the hub keeps reading the text alone.
                synthetic = (msg_model == "<synthetic>") if isinstance(msg_model, str) and msg_model else None
                if getattr(ev, "parent_tool_use_id", None) or msg_model == "<synthetic>":
                    msg_model = None
                refused, self._refused = self._refused, None
                if refused is not None:
                    if synthetic and getattr(ev, "stop_reason", None) == "refusal" \
                            and not getattr(ev, "parent_tool_use_id", None):
                        # The turn ends here: the hub writes ONE card from this,
                        # in place of the CLI's own "API Error" bubble.
                        refused["declined"]["withdrawn"] = not self._turn_used_tool
                        out.append(refused)
                        return out
                    out.append(self._refusal_of_a_part(refused))
                if isinstance(msg_model, str) and msg_model and msg_model != self._effective_model:
                    self._effective_model = msg_model
                    out.append({"event": "effective_model", "model": msg_model})
                # Typed failure (SDK >= 0.2.126): authentication_failed,
                # billing_error, … The hub has been inferring exactly this by
                # regexing the assistant's prose for "API Error: 401" (§14.65),
                # with a documented pile of anti-false-positive guards. This is
                # the same fact, stated. It LAYERS over the regex rather than
                # replacing it: an older CLI still only says it in prose.
                # A plain string on the current SDK, an object on older ones.
                # Main thread only: a sub-agent's failure ends no turn of ours.
                err = getattr(ev, "error", None)
                err_kind = err if isinstance(err, str) else _field(err, "type", "kind", "code")
                if isinstance(err_kind, str) and err_kind and not getattr(ev, "parent_tool_use_id", None):
                    said = "\n".join(t for b in getattr(ev, "content", []) or []
                                     if type(b).__name__ == "TextBlock"
                                     and isinstance(t := getattr(b, "text", None), str) and t) if synthetic else ""
                    out.append({"event": "turn_error", "kind": err_kind,
                                **({"message": said[:16_000]} if said else {})})
                    if said:
                        # The CLI's words about its failure, no one's answer:
                        # the hub shows them as the turn's error, once.
                        self._preview_reset()
                        return out
                # The transcript's own uuid for THIS message. Forking branches
                # at a transcript entry and the SDK identifies it by this id, so
                # without it the only possible fork is "the whole conversation".
                msg_uuid = getattr(ev, "uuid", None)
                msg_uuid = msg_uuid if isinstance(msg_uuid, str) and msg_uuid else None
                # The main thread's text, complete: its `assistant_text` below
                # replaces the preview in the browser (no clear needed).
                if not getattr(ev, "parent_tool_use_id", None) and any(
                        type(b).__name__ == "TextBlock" for b in getattr(ev, "content", []) or []):
                    self._preview_reset()
                for block in getattr(ev, "content", []) or []:
                    bt = type(block).__name__
                    if bt == "TextBlock":
                        text = getattr(block, "text", "")
                        if text:
                            ev_txt: dict[str, Any] = {"event": "assistant_text", "delta": text}
                            if msg_uuid:
                                ev_txt["uuid"] = msg_uuid
                            if synthetic is not None:
                                ev_txt["synthetic"] = synthetic
                            out.append(ev_txt)
                    elif bt == "ThinkingBlock":
                        thinking = getattr(block, "thinking", "")
                        if thinking:
                            out.append({"event": "thinking", "text": thinking})
                    elif bt == "ToolUseBlock":
                        if not getattr(ev, "parent_tool_use_id", None):
                            self._turn_used_tool = True
                        tname = getattr(block, "name", "")
                        tinput = getattr(block, "input", {}) or {}
                        out.append({
                            "event": "tool_use",
                            "id": getattr(block, "id", ""),
                            "name": tname,
                            "input": tinput,
                        })
            elif ev_type in ("TaskStartedMessage", "TaskUpdatedMessage", "TaskNotificationMessage"):
                # First-class background-task lifecycle messages (SDK ≥ 0.2.11x):
                # started (Bash run_in_background / background subagent / a
                # Workflow-tool run — task_type 'local_workflow'), updated
                # (status change; a workflow completes HERE as status
                # 'completed' with NO accompanying notification), notification
                # (finished — the CLI may re-invoke the model afterward; the
                # continuous reader streams that turn if it exists). Forward a
                # normalized `bg_task` event keyed by task_id; the hub persists
                # it and the UI keeps a per-session registry (BgTasks bar).
                kind = {
                    "TaskStartedMessage": "started",
                    "TaskUpdatedMessage": "updated",
                    "TaskNotificationMessage": "finished",
                }[ev_type]
                _data = getattr(ev, "data", None)
                if self._late_task_run(getattr(ev, "task_id", None), _data):
                    return out
                # A sub-agent that ended a PASS, not its run (CLI ≥ 2.1.333): it
                # waits for agents it started, or for its own background work.
                # Its summary is no result, and its next started/notification
                # (or an `updated` killed) ends the wait. So: still running.
                waiting = kind == "finished" and isinstance(_data, dict) and (
                    _data.get("waiting_on_agents") is True
                    or _data.get("summary_ends_in_waiting_note") is True)
                if waiting:
                    kind = "updated"
                payload: dict[str, Any] = {"kind": kind}
                for key in ("task_id", "description", "tool_use_id",
                            "task_type", "status", "output_file", "summary"):
                    v = getattr(ev, key, None)
                    if v is not None:
                        payload[key] = v
                if waiting:
                    payload["status"] = "running"
                    payload["waiting"] = True
                    payload.pop("summary", None)
                # workflow_name lives only in the raw SystemMessage `data` (not a
                # typed field) — surface it so the UI can badge a Workflow run
                # distinctly from a plain background bash task.
                if isinstance(_data, dict) and _data.get("workflow_name"):
                    payload["workflow_name"] = _data["workflow_name"]
                # A command a SUB-AGENT runs in its own foreground (§14.91): the
                # Stop hook's `background_tasks` never lists it, so the hub must
                # not read its absence there as "finished". Raw `data` only.
                if isinstance(_data, dict) and _data.get("owned_by_subagent") is True:
                    payload["owned_by_subagent"] = True
                # The CLI stops an unattended session's background command at
                # its `timeout` (30 min by default, 2 h at most) and says so
                # only in prose; no structured field carries the cause.
                summary = payload.get("summary")
                if isinstance(summary, str) and _BG_TIME_LIMIT_RE.search(summary):
                    payload["stop_cause"] = "time_limit"
                elif kind == "finished" and isinstance(_data, dict):
                    # How a sub-agent's run ended, when the CLI says (≥ 2.1.333).
                    if isinstance(_data.get("turn_limit"), dict):
                        payload["stop_cause"] = "turn_limit"
                    elif isinstance(_data.get("failure"), dict):
                        payload["stop_cause"] = "api_error"
                    elif isinstance(_data.get("no_report_note"), str) and _data["no_report_note"]:
                        payload["stop_cause"] = "no_report"
                if payload.get("task_id"):
                    # Stamp the SDK's own verdict on terminal-ness. A kill emits
                    # BOTH vocabularies (updated:killed AND finished:stopped),
                    # so the WORD is what matters, not which message carried it
                    # — and the word list belongs to the SDK, not to us. Absent
                    # on an SDK too old to export it, in which case the hub
                    # falls back to its own normaliser.
                    st = payload.get("status")
                    if TERMINAL_TASK_STATUSES is not None and isinstance(st, str):
                        payload["terminal"] = st.lower() in TERMINAL_TASK_STATUSES
                    elif kind == "finished" and not isinstance(st, str):
                        payload["terminal"] = True
                    # The launcher's tool_result names the live output file
                    # (Bash `run_in_background`); watch for it.
                    watch = getattr(self, "_bg_output_watch", None)
                    launcher = payload.get("tool_use_id")
                    if isinstance(watch, dict) and isinstance(launcher, str) and launcher:
                        if kind == "started" and not payload.get("output_file"):
                            watch.pop(launcher, None)
                            watch[launcher] = payload["task_id"]
                            while len(watch) > _BG_OUTPUT_WATCH_MAX:
                                watch.pop(next(iter(watch)))
                        elif kind == "finished":
                            watch.pop(launcher, None)
                    out.append({"event": "bg_task", **payload})
            elif ev_type == "TaskProgressMessage" or (
                ev_type == "SystemMessage"
                and getattr(ev, "subtype", None) == "task_progress"
            ):
                # High-frequency progress for a running background task (§14.54).
                # For a Workflow run the raw `data.workflow_progress[]` carries
                # the per-AGENT fan-out (label/state/model/tokens/resultPreview)
                # — the richest live view. Emitted as a TRANSIENT
                # `bg_task_progress` (server.py transient set: no seq, not
                # logged, not replayed — like `usage`) so it never bloats the
                # durable history; the live UI patches the per-task registry in
                # place. (SystemMessage fallback: an SDK that doesn't parse the
                # typed TaskProgressMessage still delivers subtype=task_progress.)
                _data = getattr(ev, "data", None)
                _data = _data if isinstance(_data, dict) else {}
                tid = getattr(ev, "task_id", None) or _data.get("task_id")
                if tid and not self._late_task_run(tid, _data):
                    prog: dict[str, Any] = {"event": "bg_task_progress", "task_id": tid}
                    desc = getattr(ev, "description", None) or _data.get("description")
                    if desc:
                        prog["description"] = desc
                    ltn = getattr(ev, "last_tool_name", None) or _data.get("last_tool_name")
                    if ltn:
                        prog["last_tool_name"] = ltn
                    u = getattr(ev, "usage", None)
                    if not isinstance(u, dict):
                        u = _data.get("usage")
                    if isinstance(u, dict):
                        prog["usage"] = {
                            "tokens": u.get("total_tokens"),
                            "tool_uses": u.get("tool_uses"),
                            "duration_ms": u.get("duration_ms"),
                        }
                    if _data.get("workflow_name"):
                        prog["workflow_name"] = _data["workflow_name"]
                    wf = _data.get("workflow_progress")
                    if isinstance(wf, list):
                        agents, phases = [], []
                        for item in wf:
                            if not isinstance(item, dict):
                                continue
                            it = item.get("type")
                            if it == "workflow_agent":
                                rp = item.get("resultPreview")
                                agents.append({
                                    "index": item.get("index"),
                                    "label": item.get("label"),
                                    "state": item.get("state"),
                                    "model": item.get("model"),
                                    "phaseTitle": item.get("phaseTitle"),
                                    "tokens": item.get("tokens"),
                                    "toolCalls": item.get("toolCalls"),
                                    "durationMs": item.get("durationMs"),
                                    "resultPreview": rp[:600] if isinstance(rp, str) else None,
                                })
                            elif it == "workflow_phase":
                                phases.append({"index": item.get("index"),
                                               "title": item.get("title")})
                        if agents:
                            prog["agents"] = agents
                        if phases:
                            prog["phases"] = phases
                    out.append(prog)
            elif ev_type == "UserMessage":
                content_attr = getattr(ev, "content", None)
                # Where this user turn came from (SDK >= 0.2.137). Anything other
                # than a human typing is invisible otherwise: a message relayed
                # from ANOTHER session (`peer`) arrives as plain-string content,
                # which the branch below drops on the floor, so the session
                # appears to act on nothing. Only the agent-to-agent kinds are
                # surfaced — `task-notification` is already modelled as bg_task
                # (§14.54) and the rest are CLI bookkeeping.
                # A message relayed from ANOTHER session.
                #
                # ⚠ It does NOT carry `origin` — measured on the fleet. The CLI
                # wraps it in a `<cross-session-message>` envelope inside plain
                # STRING content, which the tool-result branch below drops, so
                # the session visibly acted on nothing. `from-name` is the
                # sender's addressable name, which is the whole point: "who
                # asked me this" is the first question the transcript has to
                # answer. The `origin` check stays as a second path in case a
                # future CLI does set it.
                raw = content_attr if isinstance(content_attr, str) else "".join(
                    getattr(b, "text", "") for b in (content_attr or [])
                    if type(b).__name__ == "TextBlock"
                )
                peer = _parse_cross_session(raw) if raw else None
                if peer is None:
                    origin_kind = _field(getattr(ev, "origin", None), "kind", "type")
                    if isinstance(origin_kind, str) and origin_kind in ("peer", "coordinator") \
                            and raw.strip():
                        peer = {"from": None, "text": raw}
                if peer and peer["text"].strip():
                    out.append({
                        "event": "external_message",
                        "origin": "peer",
                        "text": peer["text"],
                        **({"from": peer["from"]} if peer["from"] else {}),
                    })
                if isinstance(content_attr, str):
                    # Plain-string user content (synthetic CLI injections,
                    # system reminders) — nothing to forward; iterating a str
                    # would yield characters, so normalize to an empty list.
                    content_attr = []
                for block in content_attr or []:
                    bt = type(block).__name__
                    if bt == "ToolResultBlock":
                        content = getattr(block, "content", "")
                        if isinstance(content, list):
                            parts = []
                            for b in content:
                                if isinstance(b, dict):
                                    parts.append(b.get("text", json.dumps(b)))
                                else:
                                    parts.append(getattr(b, "text", str(b)))
                            content = "".join(parts)
                        tool_use_id = getattr(block, "tool_use_id", "")
                        out.append({
                            "event": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content if isinstance(content, str) else json.dumps(content),
                            "is_error": bool(getattr(block, "is_error", False)),
                        })
                        watch = getattr(self, "_bg_output_watch", None)
                        task_id = watch.pop(tool_use_id, None) if isinstance(watch, dict) and tool_use_id else None
                        output_file = _task_output_path(content, task_id) if task_id else None
                        if output_file:
                            out.append({
                                "event": "bg_task", "kind": "updated", "task_id": task_id,
                                "tool_use_id": tool_use_id, "output_file": output_file,
                            })
            elif ev_type == "StreamEvent":
                # Raw Anthropic stream events (include_partial_messages=True) carry
                # the LIVE token counter: message_start → input tokens; message_delta
                # → the running output_tokens of the in-flight message. We sum across
                # the turn's messages and emit a THROTTLED, TRANSIENT `usage` event so
                # the UI can show "thinking… 3m48s · ↑14.2k tokens" (§14.50). Text is
                # still emitted from the full AssistantMessage. Partial text and
                # thinking feed character telemetry, never duplicate chat rows.
                raw = getattr(ev, "event", None)
                if isinstance(raw, dict):
                    rtype = raw.get("type")
                    main_thread = not getattr(ev, "parent_tool_use_id", None)
                    if rtype == "message_start":
                        if main_thread:
                            # A new request (a retry included): a block still
                            # previewing never got its AssistantMessage.
                            self._preview_retract(out)
                            self._generation_characters = self._generation_last_sent = 0
                            self._generation_last_emit = 0.0
                            self._gen_reset(None)
                            out.append(self._generation_event())
                        mo = raw.get("message")
                        u = mo.get("usage") if isinstance(mo, dict) else None
                        u = u if isinstance(u, dict) else {}
                        # input_tokens is the FULL context of THIS API call and grows
                        # across a multi-message (tool-using) turn → take the LATEST,
                        # never sum (summing N-counts the same context).
                        self._usage_in = int(u.get("input_tokens") or 0)
                        self._usage_cache = int(u.get("cache_read_input_tokens") or 0)
                        # One API request of the main thread: its cache read,
                        # write and TTL (a subagent caches its own prefix).
                        turn_cache = getattr(self, "_turn_cache", None)
                        if turn_cache is not None and not getattr(ev, "parent_tool_use_id", None):
                            prompt_cache.count_request(
                                turn_cache,
                                read=u.get("cache_read_input_tokens"),
                                write=prompt_cache.anthropic_write_tokens(u),
                                uncached=u.get("input_tokens"),
                                ttl_s=prompt_cache.anthropic_ttl_s(u),
                            )
                    elif rtype == "content_block_start":
                        # The block now being generated: the hub's live
                        # activity says "thinking", "writing" or "preparing
                        # Write app/x.ts" instead of one opaque "thinking".
                        if main_thread:
                            cb = raw.get("content_block")
                            if isinstance(cb, dict) and cb.get("type") == "text" and not self.compacting:
                                # Offset 0: the browser's preview restarts here.
                                self._preview_reset()
                                self._pv_open = True
                                idx = raw.get("index")
                                self._pv_index = idx if isinstance(idx, int) else None
                            self._gen_reset(_generation_block(raw.get("content_block"), raw.get("index")))
                            if self._gen_block is not None:
                                self._generation_last_emit = time.monotonic()
                                self._generation_last_sent = self._generation_characters
                                out.append(self._generation_event())
                    elif rtype == "content_block_delta":
                        delta = raw.get("delta")
                        delta = delta if isinstance(delta, dict) else {}
                        dtype = delta.get("type")
                        text = delta.get("text") if dtype == "text_delta" else (
                            delta.get("thinking") if dtype == "thinking_delta" else None)
                        part = delta.get("partial_json") if dtype == "input_json_delta" else None
                        moved = found = False
                        if isinstance(text, str) and text and main_thread:
                            self._generation_characters += len(text)
                            self._gen_block_chars += len(text)
                            if dtype == "thinking_delta":
                                self._gen_tail = (self._gen_tail + text)[-_GEN_TAIL_KEEP:]
                            elif self._pv_open:
                                self._pv_text += text
                                if time.monotonic() - self._pv_last_emit >= _PREVIEW_EMIT_S:
                                    out.append(self._preview_frame())
                            moved = True
                        elif isinstance(part, str) and part and main_thread and self._gen_block is not None:
                            self._gen_block_chars += len(part)
                            if self._gen_detail is None and len(self._gen_json) < _GEN_JSON_KEEP:
                                self._gen_json += part
                                self._gen_detail = _partial_tool_detail(self._gen_json)
                                found = self._gen_detail is not None
                            moved = True
                        if moved:
                            now = time.monotonic()
                            if found or now - self._generation_last_emit >= 0.3:
                                self._generation_last_emit = now
                                self._generation_last_sent = self._generation_characters
                                out.append(self._generation_event())
                    elif rtype == "content_block_stop":
                        # The block's last characters (held by the throttle)
                        # go out now: a pause before its AssistantMessage
                        # must not leave the preview behind.
                        if main_thread and self._pv_open and self._pv_index == raw.get("index") \
                                and len(self._pv_text) > self._pv_sent:
                            out.append(self._preview_frame())
                    elif rtype == "message_delta":
                        u = raw.get("usage")
                        u = u if isinstance(u, dict) else {}
                        self._usage_cur_out = int(u.get("output_tokens") or self._usage_cur_out)
                        now = time.monotonic()
                        if now - self._usage_last_emit >= 0.6:
                            self._usage_last_emit = now
                            out.append({"event": "usage",
                                        "output_tokens": self._usage_committed_out + self._usage_cur_out,
                                        "input_tokens": self._usage_in})
                    elif rtype == "message_stop":
                        # The CLI stopped reading the response (stream failure,
                        # interrupt, refusal fallback): blocks from this index
                        # on will never get an AssistantMessage.
                        cut = raw.get("from_block_index")
                        if main_thread and isinstance(cut, int) and not isinstance(cut, bool) and self._pv_open \
                                and (self._pv_index is None or self._pv_index >= cut):
                            self._preview_retract(out)
                        if main_thread and self._generation_characters != self._generation_last_sent:
                            self._generation_last_sent = self._generation_characters
                            out.append(self._generation_event())
                        self._usage_committed_out += self._usage_cur_out
                        self._usage_cur_out = 0
                        out.append({"event": "usage",
                                    "output_tokens": self._usage_committed_out,
                                    "input_tokens": self._usage_in})
            elif ev_type == "ResultMessage":
                # The turn's `stop` clears the browser's preview.
                self._preview_reset()
                subtype = getattr(ev, "subtype", "")
                ru = getattr(ev, "usage", None)
                ru = ru if isinstance(ru, dict) else {}
                # Explicit None checks (not `or`): a genuine 0 (e.g. cache_read=0)
                # must NOT fall back to the partial-stream estimate.
                def _u(key: str, fallback: int) -> int:
                    v = ru.get(key)
                    return int(v) if isinstance(v, (int, float)) else fallback
                # `usage` counts the MAIN thread only. `model_usage` (SDK >=
                # 0.2.126) is the whole-tree total, subagents included — which is
                # every ultracode/Workflow session (§14.56). Reporting `usage`
                # there under-counts by however much the fan-out spent; the CLI
                # had the identical bug in its own /stats until 2.1.89. Prefer the
                # tree total, fall back to the main-thread one on older SDKs.
                tree = _sum_model_usage(getattr(ev, "model_usage", None))
                usage_ev: dict[str, Any] = {
                    "event": "usage", "final": True,
                    "output_tokens": _u("output_tokens", self._usage_committed_out + self._usage_cur_out),
                    "input_tokens": _u("input_tokens", self._usage_in),
                    "cache_read_tokens": _u("cache_read_input_tokens", self._usage_cache),
                    # Cache WRITES: the API may report them only under a nested
                    # `cache_creation` breakdown (CLI 2.1.152 fixed the same
                    # zero-reporting bug), so read the flat key then the nested one.
                    "cache_write_tokens": _u("cache_creation_input_tokens",
                                             _nested_cache_creation(ru)),
                    "duration_ms": int(getattr(ev, "duration_ms", 0) or 0),
                    "cost_usd": getattr(ev, "total_cost_usd", None),
                }
                api_ms = getattr(ev, "duration_api_ms", None)
                if isinstance(api_ms, (int, float)):
                    usage_ev["duration_api_ms"] = int(api_ms)
                turn_cache = prompt_cache.payload(getattr(self, "_turn_cache", None) or {})
                if turn_cache:
                    usage_ev["turn_cache"] = turn_cache
                if tree:
                    usage_ev["tree"] = tree
                if getattr(self, "_endpoint_proxy", None) is not None:
                    usage_ev["endpoint_accounted"] = True
                out.append(usage_ev)
                structured = getattr(ev, "structured_output", None)
                if structured is not None:
                    try:
                        encoded = json.dumps(structured, ensure_ascii=False, default=str)
                        truncated = len(encoded.encode("utf-8")) > 512 * 1024
                        value = ({"preview": encoded[:512 * 1024], "truncated": True}
                                 if truncated else json.loads(encoded))
                        out.append({"event": "structured_output", "value": value,
                                    "truncated": truncated})
                    except Exception as e:
                        out.append({"event": "error", "msg": f"structured output: {e}"})
                # Typed turn outcome (SDK >= 0.2.126). `terminal_reason` says WHY
                # the turn ended (completed | max_turns | aborted_streaming |
                # aborted_tools) and `api_error_status` carries the HTTP status
                # when the API is what failed. The hub layers these ABOVE the
                # assistant-text regexes of §14.65/68 — it does not replace them,
                # because an older CLI still reports failures only as prose.
                # A brand-new session has no transcript file yet, so the
                # title write attempted at session_id time fails. Retry here:
                # by the end of a turn the file exists. Deliberately NOT in the
                # Stop hook — that hook does not fire on a turn that ended in
                # error, and was observed silent on some VPSes entirely, so a
                # session would keep its uuid as a title forever.
                # Re-assert on any DIFFERENCE, not once: this is what makes a
                # rename converge even if its RPC never reached the agent, and
                # what back-fills every session that predates 0.38.0 on the
                # first turn after an agent update. A matching name writes
                # nothing, so the transcript does not grow per turn.
                if self.name and self.name != self._cli_title_value:
                    self._queue_cli_title(self.name)

                disk = self._disk_notice()
                if disk is not None:
                    out.append(disk)

                if self._refused is not None:
                    out.append(self._refusal_of_a_part(self._refused))
                    self._refused = None
                self._turn_used_tool = False
                blocking_turn_error = self._blocking_turn_error
                stop_ev: dict[str, Any] = {
                    "event": "stop",
                    # Claude Code reports a hook-vetoed prompt as success even
                    # though preventContinuation means the model never ran.
                    "subtype": "error" if blocking_turn_error else (subtype or ""),
                }
                for key, wire in (
                    ("terminal_reason", "terminal_reason"),
                    ("stop_reason", "stop_reason"),
                    ("api_error_status", "api_error_status"),
                ):
                    v = getattr(ev, key, None)
                    if isinstance(v, (str, int)):
                        stop_ev[wire] = v
                if getattr(ev, "is_error", None) is True:
                    stop_ev["is_error"] = True
                if self._uuid_echo:
                    # The hub's inputs this turn took (§14.125): one the
                    # list lacks gets a turn of its own next.
                    stop_ev["inputs"] = [
                        who["cmid"] for u in _taken_uuids(ev)
                        if (who := self._prompt_uuids.get(u)) and who.get("cmid")
                    ]
                if blocking_turn_error:
                    stop_ev["is_error"] = True
                    stop_ev["terminal_reason"] = "hook_blocked"
                    self._blocking_turn_error = None
                out.append(stop_ev)
            elif ev_type == "RateLimitEvent":
                # Rate-limit state, free and out-of-band-free.
                #
                # ⚠ The top-level `utilization` is None on a subscription
                # account (measured). The per-window percentages ride
                # `unifiedWindows` instead → `windows`, which the hub folds into
                # the 5h/7d gauges live; the /api/oauth/usage poll remains for
                # per-model caps (§14.72). Never forwarded from a custom
                # endpoint: those headers would not describe this account.
                info = getattr(ev, "rate_limit_info", None) or ev
                payload: dict[str, Any] = {"event": "rate_limit"}
                for attr, wire in (
                    ("status", "status"),
                    ("rate_limit_type", "window"),
                    ("resets_at", "resets_at"),
                    ("utilization", "utilization"),
                    ("overage_status", "overage_status"),
                ):
                    v = _field(info, attr)
                    if isinstance(v, (str, int, float)):
                        payload[wire] = v
                windows = _unified_windows(info)
                if windows and not endpoint_of(getattr(self, "session_config", None) or {}):
                    payload["windows"] = windows
                if len(payload) > 1:
                    out.append(payload)
            elif ev_type == "SystemMessage":
                # Everything the CLI tells us about itself arrives here and used
                # to be discarded wholesale.
                sub = getattr(ev, "subtype", None)
                sdata = getattr(ev, "data", None)
                sdata = sdata if isinstance(sdata, dict) else {}
                if sub == "informational":
                    content = sdata.get("content")
                    prevented = (
                        sdata.get("preventContinuation") is True
                        or sdata.get("prevent_continuation") is True
                    )
                    # The CLI currently sets both fields, but key the fallback
                    # on its stable human-readable verdict too so a casing/
                    # parser change cannot turn the same blocked prompt silent.
                    hook_blocked = (
                        isinstance(content, str)
                        and "operation blocked by hook" in content.lower()
                    )
                    if prevented or hook_blocked:
                        reason = content.strip() if isinstance(content, str) and content.strip() else (
                            "Claude Code reported preventContinuation without a reason."
                        )
                        msg = (
                            "Claude blocked the prompt before it reached the model: "
                            + reason
                        )[:2000]
                        self._blocking_turn_error = msg
                        out.append({"event": "error", "msg": msg})
                elif sub == "status":
                    # `compacting` while the CLI summarises (re-sent as a
                    # keepalive), `requesting` around model calls (no change),
                    # null once it is back to normal.
                    st = sdata.get("status")
                    if st == "compacting":
                        self._set_compacting(True, out)
                    elif st != "requesting":
                        self._set_compacting(False, out)
                elif sub == "api_retry":
                    # The CLI retries a failed API call: progress, not the
                    # turn's error. `retrying` = the hub's retry banner and
                    # the thinking bar's "Retrying", retired by the next
                    # streamed frame. Idle (a background agent's call) says
                    # nothing: no frame would come to retire it.
                    if self.status == "thinking":
                        retry: dict[str, Any] = {"event": "error", "msg": _api_retry_text(sdata),
                                                 "fatal": False, "retrying": True}
                        limit = _api_retry_limit(sdata)
                        if limit is not None:
                            retry["resets_at"] = limit[1]
                        out.append(retry)
                elif sub == "model_refusal_fallback":
                    out.append(_refusal_notice(sub, sdata))
                elif sub == "model_refusal_no_fallback":
                    if self._refused is not None:
                        out.append(self._refusal_of_a_part(self._refused))
                    self._refused = _refusal_notice(sub, sdata)
                    self._refused["declined"]["by_setting"] = \
                        self.session_config.get("switchModelsOnFlag") is False
                elif sub == "permission_denied":
                    out.append(_denied_notice(sdata))
                elif sub == "session_writes_lost":
                    out.append(_writes_lost_notice(sdata))
                elif sub == "compact_boundary":
                    self._set_compacting(False, out)
                    # The CLI just replaced the conversation with a summary. Our
                    # OWN transcript keeps every message (it lives in the hub's
                    # SQLite, not in the CLI's), so nothing is lost — but from
                    # here on the model no longer remembers what is above. That
                    # is invisible without a marker, and reads as "the session
                    # went stupid". Durable on purpose: it must survive a
                    # refetch and sit at the right place in history.
                    ev_out: dict[str, Any] = {"event": "compaction"}
                    trig = sdata.get("trigger") or sdata.get("compact_trigger")
                    if isinstance(trig, str) and trig:
                        ev_out["trigger"] = trig
                    for k in ("pre_tokens", "post_tokens"):
                        v = sdata.get(k)
                        if isinstance(v, (int, float)):
                            ev_out[k] = int(v)
                    out.append(ev_out)
                elif sub == "init":
                    # Feature detection, the sanctioned way (CLI >= 2.1.205):
                    # `capabilities[]` instead of comparing version strings.
                    # Also carries the real tool list (native builds swap
                    # Glob/Grep for embedded bfs/ugrep) and the per-model effort
                    # support, which we otherwise hard-code in three places
                    # (§14.35) and get wrong whenever Anthropic moves the levels.
                    info: dict[str, Any] = {}
                    for key, wire in (
                        ("capabilities", "capabilities"),
                        ("slash_commands", "slash_commands"),
                        ("tools", "tools"),
                        ("plugins", "plugins"),
                    ):
                        v = sdata.get(key)
                        if isinstance(v, list):
                            info[wire] = [x for x in v if isinstance(x, (str, int))]
                    if "capabilities" in info:
                        self._cli_capabilities = {x for x in info["capabilities"] if isinstance(x, str)}
                    efforts = _extract_effort_support(sdata)
                    if efforts:
                        info["model_efforts"] = efforts
                    # The CLI's fast-mode verdict for THIS process and model:
                    # `sdk_opt_in_required` = available, not asked for.
                    fstate = sdata.get("fast_mode_state")
                    if isinstance(fstate, str):
                        freason = sdata.get("fast_mode_disabled_reason")
                        info["fast_mode"] = {
                            "state": fstate,
                            "reason": freason if isinstance(freason, str) else None,
                        }
                    # Which commands are SKILLS: get_server_info() lists both
                    # without telling them apart (the composer's `/` menu).
                    skills = sdata.get("skills")
                    if isinstance(skills, list):
                        self._init_skills = [x for x in skills if isinstance(x, str)][:500]
                    if info:
                        out.append({"event": "session_info", **info})
                    # What did NOT load says nothing else: the tools are just
                    # missing (`charon_peer` included).
                    out.extend(self._init_notices(sdata))
        except Exception as e:
            out.append({"event": "error", "msg": f"translate: {e}"})
        return out

    def _init_notices(self, sdata: dict[str, Any]) -> list[dict[str, Any]]:
        """The init's skipped MCP entries and failed plugins (`{name|plugin,
        type, message}`) ⇒ one `provider_notice` each, once per session object
        (the hub keeps one row per summary)."""
        out: list[dict[str, Any]] = []
        for key, label, kind in (("mcp_server_errors", "MCP server", "mcp"),
                                 ("plugin_errors", "Plugin", "plugin")):
            items = sdata.get(key)
            for item in items[:20] if isinstance(items, list) else []:
                if not isinstance(item, dict):
                    continue
                name = str(item.get("name") or item.get("plugin") or "?")[:120]
                why = str(item.get("type") or "error")[:80]
                summary = f"{label} {name} not loaded ({why})"
                if summary in self._notices_sent:
                    continue
                self._notices_sent.add(summary)
                notice: dict[str, Any] = {
                    "event": "provider_notice", "provider": "claude", "kind": kind, "summary": summary,
                }
                message = item.get("message")
                if isinstance(message, str) and message.strip():
                    notice["details"] = message.strip()[:2000]
                out.append(notice)
        return out

    def _begin_turn(self) -> None:
        """Mark the start of a turn — from USER INPUT or a SPONTANEOUS CLI
        re-invoke (a background task completed and the harness woke the model
        with a <task-notification>). Resets the per-turn usage counters
        (§14.50) and flips to 'thinking'. Idempotent while already thinking:
        steering input sent mid-turn must not reset the counters or re-emit."""
        if self.native_empty:
            # A turn writes the transcript: from now on a start resumes it.
            self.native_empty = False
            asyncio.create_task(self._save_state())
        if self.status == "thinking":
            return
        self._turn_done = asyncio.Event()
        self._usage_in = self._usage_cache = 0
        self._usage_committed_out = self._usage_cur_out = 0
        self._usage_last_emit = 0.0
        self._turn_cache = prompt_cache.new_turn_cache()
        self._generation_characters = self._generation_last_sent = 0
        self._generation_last_emit = 0.0
        self._gen_reset(None)
        self._preview_reset()
        self._blocking_turn_error = None
        self.status = "thinking"
        self._emit("status", status="thinking")

    def _disk_notice(self) -> dict[str, Any] | None:
        """At a turn end: the transcripts' disk nearly full ⇒ ONE notice per
        episode (space back above twice the threshold re-arms it). The CLI
        reports lost writes only as it exits, after Charon stopped reading."""
        path = Path.home() / ".claude" / "projects"
        try:
            st = os.statvfs(path if path.exists() else Path.home())
        except OSError:
            return None
        free = st.f_bavail * st.f_frsize
        if free >= 2 * _DISK_LOW_BYTES:
            self._disk_low = False
        if free >= _DISK_LOW_BYTES or getattr(self, "_disk_low", False):
            return None
        self._disk_low = True
        return {"event": "provider_notice", "provider": "claude", "kind": "disk", "each": True,
                "summary": _DISK_NOTICE,
                "details": f"{free // (1024 * 1024)} MB free. A resume may miss what is not saved. "
                           "Free some space on this machine."}

    def _set_compacting(self, on: bool, out: list[dict[str, Any]] | None = None) -> None:
        """Toggle `compacting`, emitting the transient event on a CHANGE only
        (into `out` from the translator, directly otherwise)."""
        if self.compacting == on:
            return
        self.compacting = on
        ev = {"event": "compacting", "active": on}
        if out is not None:
            out.append(ev)
        else:
            self._emit("compacting", active=on)

    def _end_turn(self) -> None:
        """Turn finished (ResultMessage seen). Back to idle 'active'."""
        # A compaction never outlives its turn (an interrupted one sends no
        # closing status).
        self._set_compacting(False)
        if self.status != "thinking":
            return
        self.status = "active"
        self._bg_notified = False
        self._turn_done.set()
        self._emit("status", status="active")

    # ── A peer request arriving mid-turn (§14.93) ───────────────────────────
    # Sent at once, like a human message. The CLI drains queued input before
    # each API request, so the message either joins the running turn (a tool
    # was running: the next request carries it) or, sent during the turn's
    # last answer, gets a turn of its own right after. Until one is seen it is
    # PENDING: untagged, so the turn's earlier text is never its reply.
    def _peer_note_request_start(self) -> None:
        pending = self._peer_pending_id
        if not pending:
            return
        # Thinking: folded into a turn someone else opened. Idle: the turn
        # the CLI opens for it.
        self._peer_shared_turn = self.status == "thinking"
        self._active_peer_request_id = pending
        self._peer_pending_id = None
        self._cancel_peer_defer_watch()

    def _peer_note_taken(self, taken: set[str]) -> None:
        """A turn's first message names the pending request's prompt: the
        turn the CLI opened for it — read now, exactly."""
        if self._peer_pending_id and self._peer_uuid(self._peer_pending_id) in taken:
            self._peer_note_request_start()

    def _peer_check_result(self, taken: set[str]) -> None:
        """Before the result's stop goes out: does the turn the request was
        marked read in really list its prompt? `requesting` says the CLI
        drained its input, not that ours was in it — a message written just
        after the drain is taken by the NEXT turn. Then this turn is not its
        reply: untag it, and the request waits for its own turn."""
        if not self._uuid_echo:
            return
        active = self._active_peer_request_id
        if active:
            u = self._peer_uuid(active)
            if u is None or u in taken:
                return
            try:
                # Ledger-only (server.py): the text gathered so far is not its reply.
                self._emit("peer_untake")
            except Exception:
                pass
            self._active_peer_request_id = None
            self._peer_shared_turn = False
            self._peer_pending_id = active
            self._peer_turn_done.clear()
            return
        pending = self._peer_pending_id
        if pending and self._peer_uuid(pending) in taken:
            # Taken without a read we saw: this turn answered it.
            self._peer_note_request_start()

    def _forget_prompts(self, taken: set[str]) -> None:
        for u in taken:
            self._prompt_uuids.pop(u, None)

    def _peer_note_result(self) -> None:
        """A turn ended (its stop already emitted with the current tags)."""
        self._active_peer_request_id = None
        self._peer_shared_turn = False
        pending = self._peer_pending_id
        if not pending:
            self._peer_turn_done.set()
            return
        self._cancel_peer_defer_watch()

        async def watch() -> None:
            await asyncio.sleep(PEER_DEFER_GRACE_S)
            if self._peer_pending_id == pending:
                self._drop_pending_peer("the target never processed the message")

        self._peer_defer_task = asyncio.create_task(
            watch(), name=f"peer-defer-{self.session_id[:8]}")

    def _drop_pending_peer(self, reason: str) -> None:
        pending = self._peer_pending_id
        self._cancel_peer_defer_watch()
        if not pending:
            return
        self._peer_pending_id = None
        self._active_peer_request_id = pending
        try:
            # Internal: fails the request in the ledger, never persisted.
            self._emit("peer_dropped", msg=reason)
        finally:
            self._active_peer_request_id = None
            self._peer_turn_done.set()

    def _cancel_peer_defer_watch(self) -> None:
        task, self._peer_defer_task = self._peer_defer_task, None
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()

    def _advanced_option_kwargs(self) -> dict[str, Any]:
        """Map the common persisted config to ClaudeAgentOptions kwargs."""
        out: dict[str, Any] = {}
        appended: list[str] = []
        base = self.session_config.get("baseInstructions")
        developer = self.session_config.get("developerInstructions")
        if isinstance(base, str) and base.strip():
            appended.append("Session instructions:\n" + base.strip())
        if isinstance(developer, str) and developer.strip():
            appended.append("Developer instructions:\n" + developer.strip())
        if self.peer_mcp:
            appended.append("Charon peer communication rules:\n" + PEER_MODEL_INSTRUCTIONS)
            sub_note = sub_session_instructions(getattr(self, "parent_handle", None))
            if sub_note:
                appended.append(sub_note)
        if appended:
            # Claude exposes one append channel rather than separate base and
            # developer slots. Preserve the Claude Code preset (tools, project
            # context, safety) and label both sections explicitly.
            out["system_prompt"] = {
                "type": "preset", "preset": "claude_code",
                "append": "\n\n".join(appended),
            }
        schema = self.session_config.get("outputSchema")
        if isinstance(schema, dict):
            out["output_format"] = {"type": "json_schema", "schema": schema}
        skills = self.session_config.get("skills")
        if skills == "all" or isinstance(skills, list):
            # ⚠ The SDK defaults setting_sources to ["user","project"] when
            # `skills` is set AND setting_sources is None, so that it can
            # discover them. We always pass an explicit list (§14.100), so OUR
            # value wins and a skill living in a scope we don't load stays
            # invisible — which is why _discovered_skills reports availability.
            out["skills"] = skills
        env = self.session_config.get("env")
        if isinstance(env, dict) and env:
            out["env"] = env
        out["env"] = {**out.get("env", {}), **profile_env("claude", self.session_config.get("accountProfile"))}
        # Charon moves a session between logins and endpoints on purpose
        # (§14.115): the CLI must not refuse to continue it on another account.
        out["env"]["CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"] = "1"
        if self.session_config.get("unattended"):
            # Nobody can press Continue: the CLI waits out 429/529 and usage
            # limits itself instead of failing the turn (no cap on the wait).
            out["env"]["CLAUDE_CODE_RETRY_WATCHDOG"] = "1"
        return out

    # ── Main loop ────────────────────────────────────────────────────────────
    async def _run(self) -> None:
        sdk_mode = _sdk_permission_mode(self.permission_mode)

        try:
            auth = await account_status("claude", self.session_config.get("accountProfile"))
            self._account_key = auth.get("account_key")
            options_kwargs: dict[str, Any] = dict(
                cwd=self.cwd,
                # Which settings files the CLI loads (§14.100). THE single
                # place that decides it — `_advanced_option_kwargs` below
                # deliberately does not touch this key, so there is one answer
                # and `resources()` can report it truthfully. Note the SDK's
                # own default is None = every source; ["project"] is Charon's
                # historical narrowing, kept as the fallback for a session that
                # never expressed a choice.
                setting_sources=self._effective_setting_sources(),
                permission_mode=sdk_mode,
                hooks={
                    "PreToolUse": [HookMatcher(hooks=[self._pre_tool_use])],
                    "PostToolUse": [HookMatcher(hooks=[self._post_tool_use])],
                    # Stop carries the answer the hub used to REBUILD: which
                    # background tasks are still alive at the moment the turn
                    # ends (§14.91), plus the final assistant text. Native
                    # Python event — no mcp_tool indirection needed.
                    "Stop": [HookMatcher(hooks=[self._on_stop_hook])],
                },
                stderr=self._on_claude_stderr,
                can_use_tool=self._can_use_tool,
            )
            if self.claude_session_id:
                # Never had a turn ⇒ no transcript to resume: start fresh
                # UNDER THE SAME id (§14.74). The file check stays the backstop:
                # `--session-id` refuses an id whose transcript exists.
                if self.native_empty and "session_id" in getattr(ClaudeAgentOptions, "__dataclass_fields__", {}) \
                        and await asyncio.to_thread(self._goal_transcript) is None:
                    options_kwargs["session_id"] = self.claude_session_id
                else:
                    options_kwargs["resume"] = self.claude_session_id
            # "Don't ask again" rules accepted on earlier cards (the CLI's
            # `--allowedTools` spelling): a resume must not ask again.
            if self.session_config.get("allowedTools"):
                options_kwargs["allowed_tools"] = list(self.session_config["allowedTools"])
            # Optional model/effort fields. Added with try/except so an old
            # claude-agent-sdk that doesn't know one of these (TypeError:
            # unexpected keyword argument) doesn't crash the session — we drop
            # the unknown field and retry. The dropped field is reported via
            # stderr so the user knows their SDK is too old for that knob.
            if self.model:
                options_kwargs["model"] = self.model
            if self.fallback_model:
                options_kwargs["fallback_model"] = self.fallback_model
            if self.effort == "ultracode":  # legacy pseudo-effort (§14.56)
                self.effort = "xhigh"
                self.session_config["ultracode"] = True
            inline_settings: dict[str, Any] = {}
            if self.session_config.get("ultracode"):
                # Ultracode = STANDING dynamic-workflow orchestration (the
                # Workflow tool on by default), enabled by the CLI `ultracode`
                # settings key as inline --settings JSON (merged on top of
                # project settings). Since CLI 2.1.284 it is a switch BESIDE
                # effort and no longer pins xhigh, so the effort below is sent
                # as well. Needs the Workflows feature on the account; without
                # it the CLI just runs without. §14.35 / §14.56.
                inline_settings.update({"enableWorkflows": True, "ultracode": True})
            if self.session_config.get("fastMode"):
                # The SDK must opt in (`sdk_opt_in_required` otherwise); the
                # CLI still refuses per model/account and says so at init.
                inline_settings["fastMode"] = True
            if self.session_config.get("switchModelsOnFlag") is not None:
                inline_settings["switchModelsOnFlag"] = self.session_config["switchModelsOnFlag"]
            if self.session_config.get("autoCompactWindow"):
                # Pinned by the hub: the CLI's own "auto" window moves with
                # its rollouts (toward 400K on 1M models).
                inline_settings["autoCompactWindow"] = self.session_config["autoCompactWindow"]
            if inline_settings:
                options_kwargs["settings"] = json.dumps(inline_settings)
            if self.effort:
                options_kwargs["effort"] = self.effort
            options_kwargs.update(self._advanced_option_kwargs())
            if self.session_config.get('accountProfile', 'default') != 'default':
                # A project's API key/helper must not replace this profile's
                # login. Keep project instructions/hooks, pin only auth routing.
                inline = json.loads(options_kwargs.get('settings') or '{}')
                inline['env'] = profile_env('claude', self.session_config['accountProfile'])
                inline['apiKeyHelper'] = ''
                options_kwargs['settings'] = json.dumps(inline)
            endpoint = endpoint_of(self.session_config)
            if endpoint:
                if self._endpoint_proxy is None:
                    self._endpoint_proxy = EndpointProxy(lambda: endpoint_of(self.session_config) or {}, "claude",
                        lambda usage: self._emit("endpoint_usage", **usage), session_id=self.session_id, effort=lambda: self.effort)
                routed_env = claude_env(self._endpoint_proxy.connection(), self.model or endpoint["model"], self.effort)
                options_kwargs["env"] = {**options_kwargs.get("env", {}), **routed_env}
                inline = json.loads(options_kwargs.get("settings") or "{}")
                inline.update({"env": routed_env, "apiKeyHelper": "", "enableAllProjectMcpServers": False})
                options_kwargs["settings"] = json.dumps(inline)
                options_kwargs.pop("fallback_model", None)
                options_kwargs.pop("effort", None)
            # Live token usage (§14.50): receive the raw Anthropic stream events
            # (StreamEvent) so we can surface a growing token counter. Dropped by
            # _build_options_with_fallback on an SDK too old to know the kwarg →
            # graceful degradation (no live counter, final ResultMessage usage
            # still works).
            # --name: the addressable identity. A start-time flag, so it only
            # changes on a session restart — a rename applies at the next
            # sleep+resume, never mid-flight.
            if self.cli_name:
                options_kwargs["extra_args"] = {
                    **(options_kwargs.get("extra_args") or {}),
                    "name": self.cli_name,
                }
            # The CLI's next-prompt guess after each turn (§14.138): asked by
            # the hub per start (`promptSuggestions`), never for a session
            # nobody watches nor on a custom endpoint (a paid extra request).
            self._suggestions = bool(self.session_config.get("promptSuggestions")) \
                and not self.session_config.get("unattended") \
                and not endpoint_of(self.session_config)
            if self._suggestions:
                options_kwargs["extra_args"] = {
                    **(options_kwargs.get("extra_args") or {}),
                    "prompt-suggestions": "true",
                }
            if self.peer_mcp:
                options_kwargs["mcp_servers"] = {
                    "charon_peer": {
                        "type": "stdio",
                        "command": str(self.peer_mcp.get("command") or ""),
                        "args": [str(v) for v in (self.peer_mcp.get("args") or [])],
                    },
                }
            options_kwargs["include_partial_messages"] = True
            # Raise the CLI-stdout NDJSON framing cap well above the SDK's 1 MiB
            # default so a single big tool_result doesn't overflow the buffer and
            # kill the stream reader mid-turn (§14.55). Dropped by
            # _build_options_with_fallback on an SDK too old to accept the kwarg.
            options_kwargs["max_buffer_size"] = _MAX_BUFFER_SIZE
            options = _build_options_with_fallback(
                options_kwargs,
                lambda fields: self._emit(fields.pop("event"), **fields),
            )
        except TypeError as e:
            self.status = "error"
            self._error_msg = f"ClaudeAgentOptions: {e}"
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
            return

        self._started_switches = (bool(self.session_config.get("ultracode")),
                                  bool(self.session_config.get("fastMode")))
        try:
            async with ClaudeSDKClient(options=options) as client:
                self._client = client
                self._peer_pending_id = None
                self._peer_shared_turn = False
                self._prompt_uuids.clear()
                self._uuid_echo = False
                # A new CLI process: what waited in the old one is gone.
                self._waiting.clear()
                self._cancel_peer_defer_watch()
                self._peer_turn_done.set()
                self.status = "active"
                self._emit("ready")
                self._emit("mode_changed", mode=self.permission_mode)
                self._emit("status", status="active")
                self._ready_evt.set()
                asyncio.create_task(self._emit_model_catalog(client))
                # A resumed session's goal is in its transcript (§14.119).
                self._goal_reader.reset(None)
                self._goal_sent = _UNSENT
                if self.claude_session_id:
                    asyncio.create_task(self._refresh_goal())

                # ── Continuous stream reader ─────────────────────────────────
                # The CLI can start a turn WITHOUT user input: when a
                # background task (Bash run_in_background / subagent) finishes,
                # the harness may re-invoke the model with a <task-notification>.
                # The old loop only read the stream inside receive_response()
                # during a user query, so those spontaneous messages sat
                # UNREAD in the transport until the next user input flushed
                # them all at once ("send a message to see what the agent
                # wanted to tell you"). The reader below owns the stream 100%
                # of the time; query() only ever SENDS. Turn boundaries:
                #   - any Assistant/Stream/User message while 'active'
                #     → _begin_turn (spontaneous turn starts)
                #   - TaskNotificationMessage alone is only task bookkeeping;
                #     a stopped task may have no model turn after it
                #   - ResultMessage → _translate emits usage-final + stop,
                #     then _end_turn flips back to 'active'
                async def _read_stream() -> None:
                    try:
                        stream = _sdk_messages(client) if self._suggestions else client.receive_messages()
                        async for ev in stream:
                            if isinstance(ev, PromptSuggestion):
                                # After the result: no turn, no status.
                                self._emit("prompt_suggestion", text=ev.text)
                                continue
                            ev_type = type(ev).__name__
                            taken = _taken_uuids(ev)
                            if taken:
                                self._uuid_echo = True
                            if ev_type == "TaskNotificationMessage":
                                self._bg_notified = True
                            # Idle with a CLI that names prompts: the next
                            # turn's first message says whose turn it is
                            # (`_peer_note_taken`), `requesting` cannot.
                            if _is_request_start(ev):
                                if not (self._uuid_echo and self.status != "thinking"):
                                    self._peer_note_request_start()
                                # It drained what was written before this request.
                                if self.status == "thinking" and self._waiting:
                                    self._inputs_taken(list(self._waiting))
                            if taken:
                                self._peer_note_taken(taken)
                                self._inputs_taken(taken)
                            if ev_type == "ResultMessage":
                                self._peer_check_result(taken)
                            if _starts_turn(ev):
                                # Idle ⇒ the CLI opened this turn itself —
                                # unless it is the one a peer request awaited,
                                # or it names one of our prompts (one queued
                                # behind a turn the CLI opened by itself).
                                if self.status == "active" and not self._active_peer_request_id \
                                        and not any(u in self._prompt_uuids for u in taken):
                                    self._note_unprompted_turn(ev)
                                # The first actual turn message flips to
                                # thinking; task bookkeeping alone cannot.
                                self._begin_turn()
                            for out in self._translate(ev):
                                self._emit_to_server(self._wire_event(out))
                            if ev_type == "ResultMessage":
                                self._end_turn()
                                self._peer_note_result()
                                self._forget_prompts(taken)
                                asyncio.create_task(self._refresh_goal())
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        # The sole SDK reader is gone, so the session cannot
                        # produce another response until it is restarted. Mark
                        # this as blocking: the hub persists a durable error
                        # message instead of leaving only a transient banner.
                        self._emit("error", msg=self._format_err("stream", e), fatal=True)
                        if self._active_peer_request_id:
                            self._emit("stop", subtype="error", is_error=True)
                        self._drop_pending_peer(self._format_err("stream", e))
                        self._peer_turn_done.set()
                        # Unblock the stdin loop so the session winds down
                        # instead of sitting deaf forever.
                        await self._stdin_queue.put(None)

                # Very old SDKs (< receive_messages) fall back to the legacy
                # per-query consumption — background re-invokes stay deferred
                # there (upgrade the SDK, cf. CLAUDE.md §14.53).
                use_reader = hasattr(client, "receive_messages")
                reader_task = (
                    asyncio.create_task(
                        _read_stream(), name=f"reader-{self.session_id}"
                    ) if use_reader else None
                )

                try:
                    while True:
                        msg = await self._stdin_queue.get()
                        if msg is None:
                            # Stop requested (or the reader died)
                            break
                        if msg.get("type") != "user_message":
                            continue
                        content = msg.get("content") or ""
                        peer_id = msg.get("peer_request_id")
                        peer_id = peer_id if isinstance(peer_id, str) and peer_id else None
                        cmid = msg.get("client_message_id")
                        prompt_uuid = self._prompt_uuid(
                            cmid=cmid if isinstance(cmid, str) and cmid else None, peer=peer_id)
                        if peer_id and use_reader and self.status == "thinking":
                            # Mid-turn: pending until the CLI reads it (see
                            # _peer_note_request_start). Set BEFORE the write
                            # so the turn's result cannot slip between.
                            self._peer_turn_done.clear()
                            self._peer_pending_id = peer_id
                            try:
                                await _send_prompt(client, content, composed=True, uuid=prompt_uuid)
                            except Exception as e:
                                self._emit("error", msg=self._format_err("query", e))
                                self._drop_pending_peer(self._format_err("query", e))
                                continue
                            # Hold later input: it must not share this turn.
                            await self._peer_turn_done.wait()
                            continue
                        self._active_peer_request_id = peer_id
                        if self._active_peer_request_id:
                            self._peer_turn_done.clear()
                        # A turn already running takes it later: it waits
                        # (recorded BEFORE the write, so its read cannot slip by).
                        cmid_ = msg.get("client_message_id")
                        waits = self.status == "thinking" and isinstance(cmid_, str) and bool(cmid_) and not peer_id
                        if waits:
                            self._waiting[prompt_uuid] = cmid_
                            while len(self._waiting) > 64:
                                self._waiting.popitem(last=False)
                        self._begin_turn()
                        try:
                            try:
                                await _send_prompt(client, content, uuid=prompt_uuid,
                                                   composed=bool(peer_id) or msg.get("composed") is True
                                                   or (self.status == "thinking" and _path_led(content)))
                            except Exception:
                                self._waiting.pop(prompt_uuid, None)
                                raise
                            if isinstance(cmid_, str) and cmid_ in self._send_now_wanted:
                                self._send_now_wanted.discard(cmid_)
                                if waits:
                                    asyncio.create_task(self._press(prompt_uuid))
                            if use_reader and self._active_peer_request_id:
                                # query() only sends. Hold the input loop until
                                # the sole reader sees this correlated turn's
                                # ResultMessage, otherwise a queued human input
                                # could overwrite the request id mid-stream.
                                await self._peer_turn_done.wait()
                            if not use_reader:
                                async for ev in client.receive_response():
                                    for out in self._translate(ev):
                                        self._emit_to_server(self._wire_event(out))
                                self._end_turn()
                                self._active_peer_request_id = None
                        except Exception as e:
                            self._emit("error", msg=self._format_err("query", e))
                            # Match Codex's failed TurnCompleted notification:
                            # a failed send is a failed TURN (session remains
                            # connected), and the hub can offer Continue.
                            self._emit("stop", subtype="error")
                            # No turn will stream after a failed send — don't
                            # leave the pill stuck on 'thinking'.
                            self._end_turn()
                            self._active_peer_request_id = None
                            self._peer_turn_done.set()
                finally:
                    if reader_task is not None:
                        reader_task.cancel()
                        try:
                            await reader_task
                        except (asyncio.CancelledError, Exception):
                            pass
        except Exception as e:
            self.status = "error"
            self._error_msg = self._format_err("client", e)
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
        finally:
            # If force_stop replaced us (self._main_task points elsewhere
            # or is already None and a new task has taken over), we don't
            # touch anything — otherwise we'd overwrite the state of the
            # freshly restarted session.
            me = asyncio.current_task()
            if self._main_task is None or self._main_task is me:
                self._client = None
                self._client_ctx = None
                # The hub drops it with the status below.
                self.compacting = False
                if self.status not in ("error", "killed", "sleeping"):
                    self.status = "sleeping"
                    self._emit("status", status="sleeping")
                await self._save_state()
