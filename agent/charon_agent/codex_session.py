"""Wrapper around the OpenAI Codex SDK (openai_codex) — one instance per session.

This is the Codex sibling of ``session.py``'s :class:`AgentSession`. It exposes
the SAME public + private contract that ``server.py`` drives (start / stop /
force_stop / send_input / interrupt / set_permission_mode / set_model /
set_effort / respond_* / to_info / to_persist, plus the ``_stopped`` /
``_ready_evt`` / ``_session_id_emitted`` / ``_main_task`` / ``_client`` attrs
that ``resume_session`` and ``set_model``/``set_effort`` poke directly), and
translates the Codex **app-server** notification stream into the exact SAME
Charon event vocabulary the hub already understands (status, assistant_text,
thinking, tool_use, tool_result, edit_snapshot, usage, stop,
error, interrupted, session_id, ready, mode_changed, model_changed,
effort_changed, effective_model, bg_task).

Transport model (differs from Claude, cf. CLAUDE.md §14.59):
  * The Python SDK (``openai_codex``) drives a local ``codex app-server`` over
    JSON-RPC. We use the ASYNC client (:class:`openai_codex.AsyncCodex`).
  * Codex is TURN-based: ``thread.turn(input)`` starts a turn and returns a
    handle; ``handle.stream()`` yields notifications until the turn completes
    (it breaks itself on ``TurnCompletedNotification``). We consume ONLY
    ``stream()`` — never ``.run()`` (which would open a second stream and
    deadlock). ``handle.interrupt()`` / ``handle.steer(input)`` control the
    live turn.
  * ``model`` / ``effort`` / ``sandbox`` / ``approval`` are per-turn overrides,
    so a mid-session change applies on the NEXT turn WITHOUT a sleep+resume
    (unlike Claude, whose model is bound at client construction — §14.35).

Permissions: the high-level SDK enum only exposes auto-review/deny-all, but the
SDK's typed client deliberately accepts an ``approval_handler`` and the modern
thread/turn params accept ``approvalsReviewer=user``.  We use those SDK
surfaces (not a second transport) and bridge the synchronous reader callback to
the agent's asyncio loop, so Codex shares Charon's durable permission/question
cards and session-scoped grants.
"""
from __future__ import annotations

from .account_profiles import profile_id, profile_env, status as account_status, cached_account_key
from . import global_accounts
from .stream_metrics import counter as _sdk_counter

from .endpoint_credentials import public_config
from .endpoint_proxy import EndpointProxy
from .endpoint_runtime import endpoint_of, codex_overrides, redact
from .endpoint_parameters import selected_params

import asyncio
import concurrent.futures
import json
import os
import re
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py
import subprocess
import sys
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Awaitable, Callable

from . import codex_compat
from . import codex_subagent_activity
from . import codex_subagent_inventory
from . import codex_subagent_lifecycle
from . import codex_thread_provider
from . import prompt_cache
from .codex_compat import ResumedThread
from .peer_mcp import PEER_MODEL_INSTRUCTIONS, sub_session_instructions, tag_peer_event

try:
    from openai_codex import (
        AsyncCodex,
        CodexConfig,
        Sandbox,
        ApprovalMode,
    )
    from openai_codex.api import AsyncTurnHandle
    from openai_codex.generated.v2_all import ReasoningEffort as _CodexEffort
    try:
        from openai_codex.errors import TransportClosedError, is_retryable_error
    except Exception:  # old SDK: keep Codex available, just disable typed retry
        TransportClosedError = ()  # type: ignore
        is_retryable_error = lambda _exc: False  # type: ignore
    CODEX_AVAILABLE = True
    CODEX_IMPORT_ERROR: str | None = None
    try:
        import openai_codex as _codex_mod
        CODEX_SDK_VERSION: str | None = getattr(_codex_mod, "__version__", None)
        if not CODEX_SDK_VERSION:
            from importlib.metadata import version as _pkg_version
            CODEX_SDK_VERSION = _pkg_version("openai-codex")
    except Exception:  # pragma: no cover
        CODEX_SDK_VERSION = None
except Exception as e:  # pragma: no cover - depends on the remote venv
    AsyncCodex = None  # type: ignore
    CodexConfig = None  # type: ignore
    Sandbox = None  # type: ignore
    ApprovalMode = None  # type: ignore
    AsyncTurnHandle = None  # type: ignore
    _CodexEffort = None  # type: ignore
    TransportClosedError = ()  # type: ignore
    is_retryable_error = lambda _exc: False  # type: ignore
    CODEX_AVAILABLE = False
    CODEX_IMPORT_ERROR = f"{type(e).__name__}: {e}"
    CODEX_SDK_VERSION = None

if CODEX_AVAILABLE:
    # The CLI runs ahead of the SDK by design (_external_codex_bin), so its
    # thread history can carry items these generated models cannot type. Left
    # strict, one such item anywhere in a transcript makes `thread/resume`
    # raise forever — see codex_compat's docstring.
    codex_compat.install()


EmitCallback = Callable[[dict[str, Any]], None]
StateSaveCallback = Callable[[], Awaitable[None] | None]


# ── Charon per-session "mode" → Codex sandbox + approval ─────────────────────
# The Codex CLI's own three `/approvals` presets, same sandbox + policy:
#   read-only       "Read Only": reads the workspace; asks to edit or go online
#                   (sandbox read-only, approvals on-request).
#   workspace-write "Default" (DEFAULT): edits the workspace and runs commands;
#                   asks for the internet or edits elsewhere (on-request).
#   accept-all      "Full Access": no sandbox AND no approval cards (DANGER).
# Who answers an on-request escalation is the separate reviewer setting
# (`approvals_reviewer`: the user's card, or Codex's auto-reviewer — the CLI's
# "Approve for me"). The old `full-access` rung (no sandbox, still asking) is
# not a CLI preset and was retired: a stored one loads as the default.
CODEX_MODES = ("read-only", "workspace-write", "accept-all")
DEFAULT_CODEX_MODE = "workspace-write"


def _mode_to_sandbox_approval(mode: str):
    """Return (Sandbox, ApprovalMode) for a Charon Codex mode string."""
    if mode == "read-only":
        return Sandbox.read_only, ApprovalMode.auto_review
    if mode == "accept-all":
        return Sandbox.full_access, ApprovalMode.auto_review
    # workspace-write (default) + anything unknown
    return Sandbox.workspace_write, ApprovalMode.auto_review


def _sandbox_mode_wire(mode: str) -> str:
    if mode == "read-only":
        return "read-only"
    if mode == "accept-all":
        return "danger-full-access"
    return "workspace-write"


def _sandbox_policy_wire(mode: str) -> dict[str, Any]:
    if mode == "read-only":
        return {"type": "readOnly"}
    if mode == "accept-all":
        return {"type": "dangerFullAccess"}
    return {"type": "workspaceWrite"}


def _approval_policy_wire(mode: str) -> str:
    """Modern app-server approval policy for one Charon mode.

    Accept-all must never pause for a permission card; the two sandboxed
    presets ask when they need to leave their sandbox, as the CLI's do.
    """
    return "never" if mode == "accept-all" else "on-request"


# These streams are unrelated to Charon's text chat and can be very large.
# Suppress them at initialize rather than receiving and discarding them.
CODEX_OPT_OUT_NOTIFICATIONS = (
    "externalAgentConfig/import/progress",
    "fuzzyFileSearch/sessionUpdated",
    "process/outputDelta",
    "remoteControl/status/changed",
    "thread/realtime/itemAdded",
    "thread/realtime/outputAudio/delta",
    "thread/realtime/sdp",
    "thread/realtime/transcript/delta",
)


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        return max(minimum, int(os.environ.get(name, "").strip() or default))
    except Exception:
        return default


# ── App-server startup: bounded concurrency + retry ──────────────────────────
# An agent restart (or a fleet update) wakes EVERY Codex session at once, and
# each one boots its own ``codex app-server`` child. They all initialize the
# same sqlite state runtime under the shared ``$CODEX_HOME``, which fails under
# contention ("failed to initialize sqlite state runtime under /root/.codex").
# That failure is fatal per-session: the session lands in ``error`` and waits
# for a human. It is also purely transient — so bound the herd AND retry.
# Startup is seconds; a small window costs latency on a mass resume, never a
# session.
CODEX_START_CONCURRENCY = _env_int("CHARON_CODEX_START_CONCURRENCY", 2)
CODEX_START_ATTEMPTS = _env_int("CHARON_CODEX_START_ATTEMPTS", 3)
_start_gate: asyncio.Semaphore | None = None


def _codex_start_gate() -> asyncio.Semaphore:
    """Lazily built on the running loop — the agent owns exactly one."""
    global _start_gate
    if _start_gate is None:
        _start_gate = asyncio.Semaphore(CODEX_START_CONCURRENCY)
    return _start_gate


async def _close_codex_client(client: Any) -> None:
    """Best-effort close of a client we are abandoning.

    Initialization can fail AFTER the app-server child was spawned. Dropping
    the reference without closing leaves that child holding the thread's native
    writer lock, so the next resume can never take it (§14.97).
    """
    if client is None:
        return
    try:
        res = client.close()
        if asyncio.iscoroutine(res):
            await asyncio.wait_for(res, timeout=5.0)
    except Exception:
        pass


# ── Next-prompt suggestion ───────────────────────────────────────────────────
# Asked on an ephemeral fork after a finished turn (`prompt_suggestion`); the
# answer fills the composer in grey, Tab writes it (§14.138).
PROMPT_SUGGESTION_PROMPT = (
    "Write the message the user will most likely send next in this conversation, "
    "exactly as they would type it: one short request or instruction (15 words at most) "
    "that moves their work forward, in the language the user writes in. Reply with that "
    "message only, without quotes or preamble. Reply with nothing only if the user has "
    "clearly ended the conversation."
)


# ── Thread writer lock ───────────────────────────────────────────────────────
# Codex lets ONE process write a thread: a flock under
# ``$CODEX_HOME/thread-writer-locks`` that lives exactly as long as the
# app-server holding it. The next owner (a resume, the new runtime of a hot
# update, §14.117) is refused with "already has an active writer" until that
# process has EXITED, so a stop answers only once it has, and a resume that
# still meets the lock (a predecessor still dying) waits it out, bounded.
CODEX_WRITER_WAIT_S = 20.0
CODEX_WRITER_RETRY_S = 1.0


def _held_by_another_writer(exc: BaseException) -> bool:
    return "already has an active writer" in str(exc)


# ── Instruction budget ───────────────────────────────────────────────────────
# Codex reads AGENTS.md files only up to `project_doc_max_bytes` (32 KiB by
# default, Charon's own developer instructions included) and silently drops
# the rest; Claude reads CLAUDE.md whole. Charon raises it for every session,
# to a ceiling that still keeps a runaway file from filling the context. A
# box's own config.toml value and a session's own override both win.
CODEX_PROJECT_DOC_MAX_BYTES = 256 * 1024
_TOP_LEVEL_DOC_BUDGET = re.compile(r"^\s*project_doc_max_bytes\s*=")


def _instruction_budget_overrides(codex_home: str) -> list[str]:
    try:
        with open(os.path.join(codex_home, "config.toml"), encoding="utf-8") as f:
            for line in f:
                if line.lstrip().startswith("["):
                    break           # tables begin: the key is top-level only
                if _TOP_LEVEL_DOC_BUDGET.match(line):
                    return []
    except OSError:
        pass
    return [f"project_doc_max_bytes={CODEX_PROJECT_DOC_MAX_BYTES}"]


def _app_server_process(client: Any) -> Any:
    """The ``codex app-server`` child behind an AsyncCodex, or None."""
    sync = getattr(getattr(client, "_client", None), "_sync", None)
    proc = getattr(sync, "_proc", None)
    return proc if callable(getattr(proc, "poll", None)) else None


async def _process_exited(proc: Any, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while proc.poll() is None:
        if time.monotonic() >= deadline:
            return False
        await asyncio.sleep(0.05)
    return True


async def _reap_app_server(proc: Any) -> None:
    """Return once a stopped session's app-server has exited (TERM, then KILL).

    The orderly close runs in a worker thread, and a stop that times out
    cancels ``_run`` mid-finally: that close can still be running, or never
    start. Only the process itself says the writer lock is free. Polled on the
    loop: no executor thread, no blocking wait.
    """
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
        proc.terminate()
        if await _process_exited(proc, 2.0):
            return
        proc.kill()
        if not await _process_exited(proc, 2.0):
            print(f"codex: app-server {proc.pid} still alive after SIGKILL",
                  file=sys.stderr, flush=True)
    except Exception as e:
        print(f"codex: reaping the app-server failed: {e}", file=sys.stderr, flush=True)


def _coerce_effort(effort: str | None):
    """Return a ReasoningEffort enum for `effort`, or None if unset/unknown.

    The catalog exposes efforts per-model (none/minimal/low/medium/high/xhigh/
    max/ultra). We attempt to build the enum; unknown values fall through to
    None (SDK picks the model default) rather than raising.
    """
    if not effort or _CodexEffort is None:
        return None
    try:
        return _CodexEffort(effort)
    except Exception:
        # The enum in this SDK build may not carry every value the catalog
        # advertises (e.g. max/ultra on newer models). Pass the raw string —
        # the SDK's pydantic params coerce it; if that also fails the turn
        # wrapper drops it.
        return effort


def _external_codex_bin() -> str | None:
    """Return the fleet-managed CLI when it exists beside the shared venv.

    The Python SDK currently trails the standalone CLI. Charon keeps the SDK
    as process/router owner while pointing ``CodexConfig.codex_bin`` at the
    newer app-server installed under that same shared venv.
    """
    override = os.environ.get("CHARON_CODEX_BIN", "").strip()
    candidates = [override] if override else []
    cli_root = Path(sys.prefix) / "codex-cli"
    # The native binary needs no Node runtime and is therefore the fleet
    # default. Keep the npm wrapper as a compatibility fallback for boxes
    # updated by agent 0.55.0.
    candidates.extend([
        str(cli_root / "bin" / "codex"),
        str(cli_root / "node_modules" / ".bin" / "codex"),
    ])
    for candidate in candidates:
        if not candidate or not os.path.isfile(candidate) or not os.access(candidate, os.X_OK):
            continue
        try:
            # npm can install a platform package successfully even when its
            # Node/runtime requirements make the launcher unusable. Never
            # replace the SDK-bundled fallback until the binary itself starts.
            probe = subprocess.run(
                [candidate, "--version"], capture_output=True, text=True,
                timeout=5.0, check=False,
            )
            if probe.returncode == 0:
                return candidate
        except Exception:
            continue
    return None


CODEX_CLI_BIN = _external_codex_bin() if CODEX_AVAILABLE else None


def _codex_cli_version() -> str | None:
    """Best-effort version of the CLI that sessions actually execute."""
    if CODEX_CLI_BIN:
        try:
            proc = subprocess.run(
                [CODEX_CLI_BIN, "--version"], capture_output=True, text=True,
                timeout=5.0, check=False,
            )
            match = re.search(r"(?:codex-cli\s+)?([0-9]+(?:\.[0-9A-Za-z-]+)+)", proc.stdout)
            if match:
                return match.group(1)
        except Exception:
            pass
    try:
        from importlib.metadata import version as _pkg_version
        return _pkg_version("openai-codex-cli-bin")
    except Exception:
        return None


CODEX_CLI_VERSION = _codex_cli_version() if CODEX_AVAILABLE else None


def make_codex_config(**kwargs: Any):
    """Build a config that prefers the independently managed CLI."""
    if CODEX_CLI_BIN and not kwargs.get("codex_bin"):
        kwargs["codex_bin"] = CODEX_CLI_BIN
    env = kwargs.get('env') or {}
    if env.get('CODEX_HOME'):
        kwargs['config_overrides'] = tuple(kwargs.get('config_overrides') or ()) + ('cli_auth_credentials_store="file"',)
    return CodexConfig(**kwargs)


async def global_codex_login(raw: Any, account_profile: Any) -> None:
    """Hand a hub-owned account's token to an initialized app-server (§14.115).

    `raw` is the SDK's AsyncCodexClient. The app-server keeps the token in
    memory (external auth ignores any auth.json) and asks
    `account/chatgptAuthTokens/refresh` when it is refused; the answer is the
    newest token the hub pushed. A default/legacy profile is left alone."""
    try:
        pid = profile_id(account_profile)
    except ValueError:
        return
    if pid == "default" or not global_accounts.is_global("codex", pid):
        return
    params = global_accounts.codex_login_params(pid)
    if params is None:
        raise RuntimeError("this Codex account has no credentials on this VPS yet — the hub pushes them on connect")
    sync = raw._sync
    previous = sync._approval_handler

    def handler(method: str, p: Any) -> Any:
        if method == "account/chatgptAuthTokens/refresh":
            return global_accounts.codex_refresh_answer(pid)
        return previous(method, p)

    sync._approval_handler = handler
    await raw.account_login_start(params)


async def open_codex(account_profile: Any = "default") -> Any:
    """A short-lived AsyncCodex for helper RPCs, signed in when the profile is
    a global account (its app-server would otherwise run unauthenticated)."""
    client = AsyncCodex(make_codex_config(env=profile_env("codex", account_profile) or None))
    try:
        pid = profile_id(account_profile)
    except ValueError:
        pid = "default"
    if pid != "default" and global_accounts.is_global("codex", pid):
        try:
            await client._ensure_initialized()
            await global_codex_login(client._client, pid)
        except Exception:
            await client.close()
            raise
    return client


def _enum_val(v: Any) -> Any:
    return getattr(v, "value", v)


_UNSET: Any = object()

#: Between our turns, how often an open sub-agent's rollout is checked (a
#: stat while it is unchanged), and how long one told to work again may take
#: to start before that message is taken as having started nothing.
_SUBAGENT_POLL_S = 5.0
_SUBAGENT_RESTART_GRACE_S = 120.0

#: Codex notifications that are a warning for the user, not session state.
_NOTICE_KINDS = {
    "DeprecationNoticeNotification": "deprecation",
    "ConfigWarningNotification": "config",
    "WarningNotification": "warning",
}
_UNKNOWN_MODEL_NOTICE = re.compile(r"Model metadata for `[^`]+` not found\b")


def _service_tier_id(v: Any) -> str | None:
    """A speed tier: a catalog id (`priority`, `ultrafast`…), the legacy
    `fast`/`flex`, or `default` (standard). None = inherit."""
    return v if isinstance(v, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", v) else None


def _json_value(v: Any) -> Any:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    dump = getattr(v, "model_dump", None)
    if callable(dump):
        try:
            return dump(mode="json", by_alias=True)
        except Exception:
            pass
    root = getattr(v, "root", None)
    if root is not None:
        return _json_value(root)
    return _enum_val(v)


def _path_string(v: Any) -> str | None:
    raw = getattr(v, "root", v)
    return str(raw) if raw is not None else None


def _input_text(inputs: Any, fallback: str) -> str:
    """The text of a Codex user input (wire dicts, or a `userMessage` item's
    `UserInput` models), whitespace-normalized: how a steered input and the
    item Codex records for it are matched. No text part ⇒ `fallback`."""
    parts: list[str] = []
    if isinstance(inputs, (list, tuple)):
        for it in inputs:
            it = getattr(it, "root", it)
            kind = it.get("type") if isinstance(it, dict) else getattr(it, "type", None)
            text = it.get("text") if isinstance(it, dict) else getattr(it, "text", None)
            if _enum_val(kind) == "text" and isinstance(text, str):
                parts.append(text)
    return " ".join(" ".join(parts or [fallback or ""]).split())


def _thread_inject_response_model():
    """Resolve lazily so an older SDK can still run ordinary Codex sessions;
    only the cross-provider fork reports that its newer primitive is missing."""
    try:
        from openai_codex.generated.v2_all import ThreadInjectItemsResponse
        return ThreadInjectItemsResponse
    except Exception as e:
        raise RuntimeError(
            "the installed openai-codex SDK does not support thread/inject_items"
        ) from e


async def fetch_codex_models(account_profile: str = "default") -> dict[str, Any]:
    """List the Codex model catalog (account-driven, per-VPS). Spins up a
    short-lived app-server client. Never raises."""
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    client = None
    try:
        client = await open_codex(account_profile)
        resp = await client.models(include_hidden=False)
        raw = getattr(resp, "data", None)
        if raw is None:
            raw = getattr(resp, "models", None) or []
        models: list[dict[str, Any]] = []
        for m in raw:
            efforts = []
            for e in (getattr(m, "supported_reasoning_efforts", None) or []):
                efforts.append(_enum_val(getattr(e, "reasoning_effort", e)))
            tiers = []
            for t in (getattr(m, "service_tiers", None) or []):
                tid = getattr(t, "id", None)
                if isinstance(tid, str) and tid:
                    tiers.append({"id": tid, "name": getattr(t, "name", None) or tid,
                                  "description": getattr(t, "description", None)})
            models.append({
                "id": getattr(m, "id", None) or getattr(m, "model", None),
                "display_name": getattr(m, "display_name", None),
                "description": getattr(m, "description", None),
                "is_default": bool(getattr(m, "is_default", False)),
                "hidden": bool(getattr(m, "hidden", False)),
                "default_effort": _enum_val(getattr(m, "default_reasoning_effort", None)),
                "efforts": [e for e in efforts if e],
                "supports_personality": bool(getattr(m, "supports_personality", False)),
                "service_tiers": tiers,
                "default_service_tier": getattr(m, "default_service_tier", None),
            })
        return {"ok": True, "models": models,
                "sdk_version": CODEX_SDK_VERSION, "cli_version": CODEX_CLI_VERSION}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                res = client.close()
                if asyncio.iscoroutine(res):
                    await asyncio.wait_for(res, timeout=5.0)
            except Exception:
                pass


async def fetch_codex_threads(*, archived: bool = False, account_profile: str = "default") -> dict[str, Any]:
    """List resumable top-level Codex threads through the supported SDK.

    The disk scanner remains a hub fallback for old/offline agents, but the
    SDK is authoritative for persistent names, source kind and runtime status.
    """
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    client = None
    try:
        from openai_codex.generated.v2_all import (
            SortDirection, ThreadSortKey, ThreadSourceKind,
        )
        client = await open_codex(account_profile)
        cursor = None
        rows: list[dict[str, Any]] = []
        source_kinds = [
            ThreadSourceKind.cli, ThreadSourceKind.vscode,
            ThreadSourceKind.exec, ThreadSourceKind.app_server,
            ThreadSourceKind.unknown,
        ]
        while len(rows) < 400:
            page = await client.thread_list(
                archived=archived, cursor=cursor, limit=min(100, 400 - len(rows)),
                source_kinds=source_kinds,
                sort_key=ThreadSortKey.updated_at,
                sort_direction=SortDirection.desc,
            )
            for thread in getattr(page, "data", None) or []:
                # Defensive against a future source taxonomy change: parent id
                # is a second, structural sub-agent marker.
                if getattr(thread, "parent_thread_id", None):
                    continue
                cwd = _path_string(getattr(thread, "cwd", None)) or ""
                preview = str(getattr(thread, "preview", None) or "")[:400]
                git = getattr(thread, "git_info", None)
                status = getattr(thread, "status", None)
                rows.append({
                    "sessionId": str(getattr(thread, "id", "")),
                    "cwd": cwd,
                    "aiTitle": str(getattr(thread, "name", None) or ""),
                    "firstUserText": preview[:300],
                    "lastPrompt": preview,
                    "messageCount": 0,
                    "model": "",
                    "effort": "",
                    "gitBranch": str(getattr(git, "branch", None) or ""),
                    "mtime": int(getattr(thread, "updated_at", None) or 0),
                    "size": 0,
                    "status": _json_value(status),
                    "source": _json_value(getattr(thread, "source", None)),
                    "archived": archived,
                })
            cursor = getattr(page, "next_cursor", None)
            if not cursor:
                break
        return {"ok": True, "sessions": rows}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                await asyncio.wait_for(client.close(), timeout=5.0)
            except Exception:
                pass


async def codex_login_api_key(api_key: str, account_profile: str = "default") -> dict[str, Any]:
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    client = None
    try:
        client = AsyncCodex(make_codex_config(env=profile_env("codex", account_profile) or None))
        await client.login_api_key(api_key)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                await asyncio.wait_for(client.close(), timeout=5.0)
            except Exception:
                pass


async def codex_logout(account_profile: str = "default") -> dict[str, Any]:
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    client = None
    try:
        client = AsyncCodex(make_codex_config(env=profile_env("codex", account_profile) or None))
        await client.logout()
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                await asyncio.wait_for(client.close(), timeout=5.0)
            except Exception:
                pass


async def codex_set_thread_archived(thread_id: str, archived: bool, account_profile: str = "default") -> dict[str, Any]:
    """Archive/unarchive one persisted thread through the supported SDK."""
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    client = None
    try:
        client = await open_codex(account_profile)
        if archived:
            await client.thread_archive(thread_id)
        else:
            await client.thread_unarchive(thread_id)
        return {"ok": True, "archived": archived, "thread_id": thread_id}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                await asyncio.wait_for(client.close(), timeout=5.0)
            except Exception:
                pass


def _rate_window(rl: Any) -> dict[str, Any] | None:
    """Normalize one Codex rate-limit window → the shape the hub UsageMeter
    understands (utilization %, resets_at seconds)."""
    if rl is None:
        return None
    used = getattr(rl, "used_percent", None)
    resets = getattr(rl, "resets_at", None)
    mins = getattr(rl, "window_duration_mins", None)
    if used is None and resets is None:
        return None
    return {
        "used_percent": float(used) if isinstance(used, (int, float)) else None,
        "resets_at": int(resets) if isinstance(resets, (int, float)) else None,
        "window_minutes": int(mins) if isinstance(mins, (int, float)) else None,
    }


async def fetch_codex_usage(account_profile: str = "default") -> dict[str, Any]:
    """Best-effort Codex account usage snapshot (rate-limit utilization). Maps
    onto the same account_usage surface the Claude /usage gauges use. Never
    raises."""
    if not CODEX_AVAILABLE:
        return {"ok": False, "error": CODEX_IMPORT_ERROR or "codex unavailable"}
    from openai_codex.generated.v2_all import GetAccountRateLimitsResponse
    client = None
    try:
        # Use the SDK's public typed low-level client directly. This replaces
        # the old AsyncCodex._client reach-through that silently broke when the
        # wrapper layout changed.
        from openai_codex.async_client import AsyncCodexClient
        from openai_codex.generated.v2_all import GetAccountParams
        client = AsyncCodexClient(make_codex_config(env=profile_env("codex", account_profile) or None))
        await client.start()
        await client.initialize()
        await global_codex_login(client, account_profile)
        acct = await client.account_read(GetAccountParams(refresh_token=False))
        plan = None
        a = getattr(acct, "account", None)
        root = getattr(a, "root", a)
        if root is not None:
            plan = getattr(root, "plan_type", None) or getattr(root, "planType", None)
        resp = await client.request(
            "account/rateLimits/read", {},
            response_model=GetAccountRateLimitsResponse,
        )
        snap = getattr(resp, "rate_limits", None)
        if plan is None and snap is not None:
            plan = getattr(snap, "plan_type", None)
        windows = []
        for attr in ("primary", "secondary"):
            w = _rate_window(getattr(snap, attr, None)) if snap is not None else None
            if w is not None:
                windows.append(w)
        # Classify windows by duration → the same 5h / weekly slots the Claude
        # /usage gauges use (Codex plans may expose only one window).
        five_hour = seven_day = None
        for w in windows:
            mins = w.get("window_minutes") or 0
            if mins and mins <= 360:
                five_hour = w
            else:
                seven_day = w
        return {
            "ok": True,
            "provider": "codex",
            "plan_type": _enum_val(plan) if plan is not None else None,
            "five_hour": five_hour,
            "seven_day": seven_day,
            "windows": windows,
            "fetched_at": time.time(),
        }
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    finally:
        if client is not None:
            try:
                await asyncio.wait_for(client.close(), timeout=5.0)
            except Exception:
                pass



# Codex goal status → Charon's (lib/sessionGoal.ts): `complete` reads `met`.
_CODEX_GOAL_STATUS = {
    "active": "active", "paused": "paused", "blocked": "blocked",
    "usageLimited": "usage_limited", "budgetLimited": "budget_limited", "complete": "met",
}


def codex_goal_wire(goal: Any) -> dict[str, Any] | None:
    """A ThreadGoal as the `goal` event carries it (§14.119)."""
    if goal is None:
        return None
    objective = getattr(goal, "objective", None)
    if not isinstance(objective, str) or not objective:
        return None
    status = getattr(goal, "status", None)
    status = getattr(status, "value", status)

    def _int(name: str) -> int | None:
        v = getattr(goal, name, None)
        return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    def _ms(v: int | None) -> int | None:  # unix seconds; tolerate ms
        return None if v is None else v if v > 10**12 else v * 1000

    created, updated = _ms(_int("created_at")), _ms(_int("updated_at"))
    return {
        "objective": objective[:4000],
        "status": _CODEX_GOAL_STATUS.get(str(status), "active"),
        "tokens_used": _int("tokens_used"),
        "token_budget": _int("token_budget"),
        "time_used_s": _int("time_used_seconds"),
        "set_at": created,
        "updated_at": updated,
    }

class CodexSession:
    """An OpenAI Codex session isolated within the agent.

    Mirrors :class:`session.AgentSession`'s contract so ``server.py`` can drive
    both interchangeably via the ``kind`` discriminator.
    """

    kind = "codex"

    # Effort levels Codex understands (catalog-driven per model; this is the
    # superset used for validation — the UI gates per model like it does for
    # Claude). "ultra" is Codex's Workflow-delegation tier (the analog of
    # Charon's "ultracode" pseudo-effort for Claude).
    VALID_EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")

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
        codex_config: dict[str, Any] | None = None,
        handle: str | None = None,
        peer_mcp: dict[str, Any] | None = None,
    ) -> None:
        self.session_id = session_id
        self.cwd = cwd
        self.name = name
        self.handle = handle or None
        self.peer_mcp = dict(peer_mcp) if isinstance(peer_mcp, dict) else None
        # For a Codex session, permission_mode holds a Codex mode string
        # (read-only / workspace-write / accept-all). Accept the legacy
        # Claude modes too and coerce them to a sane Codex default so a mode
        # value written before this session was tagged doesn't break start.
        self.permission_mode = permission_mode if permission_mode in CODEX_MODES else DEFAULT_CODEX_MODE
        # claude_session_id doubles as the Codex THREAD id (the resume handle).
        self.claude_session_id = claude_session_id
        # A fresh app-server thread has no durable rollout until a turn starts.
        self._thread_unmaterialized = not bool(claude_session_id)
        self.model = model or None
        # Codex has no fallback-model concept; keep the attr for contract parity
        # (always None) so server.py's set_model path is uniform.
        self.fallback_model = None
        self.effort = effort if effort in self.VALID_EFFORTS else None
        self._configure(codex_config)
        if endpoint_of(self.codex_config) and effort:
            selected_params(endpoint_of(self.codex_config), "codex", self.model or "", effort)
            self.effort = effort
        self._endpoint_proxy = None
        self._emit_to_server = lambda event: emit(redact(event, endpoint_of(self.codex_config)))
        self._on_state_change = on_state_change

        self.status: str = "starting"
        self._client: Any = None            # AsyncCodex (non-None while running)
        self._thread: Any = None            # AsyncThread
        # The service tier the thread holds: an override outlives its turn.
        self._thread_service_tier: str | None = None
        # Same for the effort: Persistent left on the thread must be replaced
        # by a named effort when the switch goes off (`_effort_wire`).
        self._thread_effort: str | None = None
        # {model id: (efforts, default effort)} + "" → default id, read once
        # from this session's app-server (`_model_catalog`).
        self._catalog: dict[str, Any] | None = None
        # The root thread's last finished turn: `thread/sample` forks there.
        self._last_turn_id: str | None = None
        self._active_turn: Any = None       # AsyncTurnHandle (live turn)
        self._main_task: asyncio.Task | None = None
        self._global_task: asyncio.Task | None = None
        self._external_turn_task: asyncio.Task | None = None
        self._external_probe_task: asyncio.Task | None = None
        self._external_probe_lock: asyncio.Lock | None = None
        self._starting_turn = False
        self._stdin_queue: asyncio.Queue = asyncio.Queue()
        # Provider notices already sent (`provider_notice`): Codex repeats its
        # deprecation/config warnings at every app-server start.
        self._notices_sent: set[tuple[str, str]] = set()
        # Server-initiated SDK requests run on the SDK reader thread. Futures
        # below live on the agent loop; the callback blocks only that reader
        # until the dashboard responds, exactly as app-server expects.
        self._loop: asyncio.AbstractEventLoop | None = None
        self._pending_perms: dict[str, asyncio.Future] = {}
        self._pending_request_meta: dict[str, dict[str, Any]] = {}
        self._session_id_emitted = False
        self._stopped = asyncio.Event()
        self._ready_evt = asyncio.Event()
        self._error_msg: str | None = None

        # Translation state
        self._effective_model: str | None = None
        self._streamed_items: set[str] = set()   # item ids that got text deltas
        self._async_question_items: set[str] = set()
        self._pv_reset()
        # Sub-agent threads proven to descend from this one (a parent never
        # changes) → their model/effort: the activity reader polls without
        # re-listing the tree.
        self._known_descendants: dict[str, dict[str, Any]] = {}
        self._last_usage: dict[str, int] | None = None
        # Per-request prompt-cache counters of the turn (prompt_cache.py).
        self._turn_cache = prompt_cache.new_turn_cache()
        self._last_thread_usage: dict[str, Any] | None = None
        self._thread_status: dict[str, Any] | None = None
        self._mcp_startup: dict[str, dict[str, Any]] = {}
        self._codex_stderr_lines: list[str] = []
        self._plan_deltas: dict[str, str] = {}
        self._fs_watch_id: str | None = None
        # Codex's background-terminal registry is native app-server state. Map
        # it onto the same durable bg_task lifecycle Claude uses so the hub's
        # status, notifications and fleet-update quiet gate all agree.
        self._background_terminals: dict[str, dict[str, Any]] = {}
        self._background_monitor_task: asyncio.Task | None = None
        self._background_sync_lock = asyncio.Lock()
        # Sub-agents this thread started that have not ended (§14.91): id →
        # {since, confirmed, cache}. Their end reaches the stream only while
        # our own turn runs; past it, their rollout tells (`_sync_subagents`).
        self._subagents_open: dict[str, dict[str, Any]] = {}
        self._subagents_known: set[str] = set()
        self._subagent_monitor_task: asyncio.Task | None = None
        # Exact Guardian denial payloads are required by
        # thread/approveGuardianDeniedAction. Keep only the ten entries Codex
        # itself exposes in its /approve picker; they are runtime state, not
        # durable authorization grants.
        self._guardian_denials: list[dict[str, Any]] = []
        self._active_peer_request_id: str | None = None
        # The active peer request was steered into a turn someone else opened.
        self._peer_shared_turn = False
        # Hub inputs steered into the live turn that Codex has not read yet,
        # oldest first: (client_message_id, text). Codex records a steered
        # input as a `userMessage` item when it folds it into the context;
        # `inputs_taken` tells the hub then. `_turn_inputs`: what this turn
        # took (its `stop.inputs`).
        self._steered: list[tuple[str, str]] = []
        self._turn_inputs: list[str] = []
        # The text of the input that opened the live turn (its own
        # `userMessage` item is no steer), and the user items already seen
        # (an item is announced started AND completed).
        self._turn_opening_text: str | None = None
        self._user_items_seen: set[str] = set()

    # ── Public API (mirrors AgentSession) ────────────────────────────────────
    async def start(self) -> None:
        if self._main_task is not None:
            return
        if not CODEX_AVAILABLE:
            self.status = "error"
            self._error_msg = f"openai_codex not importable: {CODEX_IMPORT_ERROR}"
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
            await self._save_state()
            return
        self._main_task = asyncio.create_task(self._run(), name=f"codex-{self.session_id}")

    async def stop(self, *, mark: str = "sleeping") -> None:
        # Before `_run`'s finally drops it: the writer lock dies with it.
        app_server = _app_server_process(self._client)
        if self._endpoint_proxy:
            self._endpoint_proxy.stop()
            self._endpoint_proxy = None
        self.status = mark
        self._emit("status", status=mark)
        self._cancel_pending_requests()
        # Interrupt a live turn so the stream unblocks quickly.
        turn = self._active_turn
        if turn is not None:
            try:
                res = turn.interrupt()
                if asyncio.iscoroutine(res):
                    await res
            except Exception:
                pass
        await self._stdin_queue.put(None)  # EOF
        external = getattr(self, "_external_turn_task", None)
        if external is not None and not external.done():
            external.cancel()
        if self._main_task is not None:
            try:
                await asyncio.wait_for(self._main_task, timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self._main_task.cancel()
        self._main_task = None
        await _reap_app_server(app_server)
        self._stopped.set()
        await self._save_state()

    async def force_stop(self) -> None:
        self.status = "sleeping"
        self._emit("status", status="sleeping")
        self._emit("interrupted", forced=True)
        self._cancel_pending_requests()
        old_task = self._main_task
        client = self._client
        app_server = _app_server_process(client)
        external = getattr(self, "_external_turn_task", None)
        if external is not None and not external.done():
            external.cancel()
        probe = getattr(self, "_external_probe_task", None)
        if probe is not None and not probe.done():
            probe.cancel()
        if old_task is not None and not old_task.done():
            # Do not clear ``_client`` before _run's finally: that is the
            # owner which closes the app-server child.  Clearing first leaked
            # a live Codex process that kept executing an autonomous goal and
            # editing the workspace after Charon displayed "stopped".
            old_task.cancel()
            try:
                await asyncio.wait_for(
                    asyncio.gather(old_task, return_exceptions=True), timeout=7.0,
                )
            except asyncio.TimeoutError:
                # A transport close can itself wedge.  Retain the captured
                # client and make one bounded direct close attempt instead of
                # orphaning the process silently.
                if client is not None:
                    try:
                        res = client.close()
                        if asyncio.iscoroutine(res):
                            await asyncio.wait_for(res, timeout=5.0)
                    except Exception:
                        pass
        elif client is not None:
            try:
                res = client.close()
                if asyncio.iscoroutine(res):
                    await asyncio.wait_for(res, timeout=5.0)
            except Exception:
                pass
        await _reap_app_server(app_server)
        self._external_turn_task = None
        self._external_probe_task = None
        self._main_task = None
        self._client = None
        self._thread = None
        self._active_turn = None
        self._stopped.set()
        await self._save_state()

    async def send_input(
        self,
        content: str,
        codex_inputs: list[dict[str, Any]] | None = None,
        *,
        peer_request_id: str | None = None,
        client_message_id: str | None = None,
    ) -> dict[str, Any]:
        """→ `tracked`: an `inputs_taken` names the input once Codex reads it
        (steered: its `userMessage` item; queued: the turn it opens)."""
        if self.status not in ("active", "thinking", "starting"):
            raise RuntimeError(f"session {self.session_id} not running (status={self.status})")
        cmid = client_message_id if isinstance(client_message_id, str) and client_message_id else None
        # Mid-turn: steer the live turn (parity with Claude's mid-turn query).
        # A peer request steered in is answered by this turn's end (Codex
        # keeps sampling while steered input is pending), unless the turn
        # already answers another one.
        turn = self._active_turn
        if turn is not None and self.status == "thinking" \
                and not (peer_request_id and self._active_peer_request_id):
            if peer_request_id:
                # Tag BEFORE the await: a turn ending right after accepting
                # the steer must still close this request.
                self._active_peer_request_id = peer_request_id
                self._peer_shared_turn = True
            # Recorded BEFORE the await: its item may come first.
            entry = (cmid, _input_text(codex_inputs, content)) if cmid else None
            if entry:
                self._steered.append(entry)
            try:
                await self._steer(turn, codex_inputs or content, cmid)
                return {"tracked": entry is not None}
            except Exception as e:
                if entry in self._steered:
                    self._steered.remove(entry)
                if peer_request_id and self._active_peer_request_id == peer_request_id:
                    self._active_peer_request_id = None
                    self._peer_shared_turn = False
                self._emit("error", msg=f"steer: {e}")
                # fall through to queue for the next turn
        await self._stdin_queue.put({"type": "user_message", "content": content,
                                     "codex_inputs": codex_inputs,
                                     "peer_request_id": peer_request_id,
                                     "client_message_id": cmid})
        return {"tracked": cmid is not None}

    def _note_inputs_taken(self, cmids: list[str]) -> None:
        if not cmids:
            return
        self._turn_inputs.extend(cmids)
        self._emit("inputs_taken", client_message_ids=cmids)

    def _close_turn_inputs(self, *, interrupted: bool) -> list[str]:
        """The hub inputs this turn read: its `stop.inputs`. A turn that ran
        to its end read every input steered into it (Codex samples on while
        one is pending), item seen or not; an interrupted one may leave them
        to the next turn."""
        if self._steered and not interrupted:
            left = [c for c, _ in self._steered]
            self._steered.clear()
            self._note_inputs_taken(left)
        took, self._turn_inputs = self._turn_inputs, []
        return took

    async def _steer(self, turn: Any, steer_input: Any, cmid: "str | None") -> None:
        """`turn/steer` carrying the hub's id as `clientUserMessageId`: Codex
        echoes it as the `clientId` of the input's `userMessage` item, which
        names the read input even when two say the same thing. A handle or SDK
        without the raw request falls back to the plain steer (read by text)."""
        if cmid:
            try:
                from openai_codex._inputs import _normalize_run_input, _to_wire_input
                from openai_codex.generated.v2_all import TurnSteerResponse
                raw = turn._codex._client
                items = raw._sync._normalize_input_items(_to_wire_input(_normalize_run_input(steer_input)))
                params = {"threadId": turn.thread_id, "expectedTurnId": turn.id,
                          "input": items, "clientUserMessageId": cmid}
            except (ImportError, AttributeError):
                params = None
            if params is not None:
                await raw.request("turn/steer", params, response_model=TurnSteerResponse)
                return
        res = turn.steer(steer_input)
        if asyncio.iscoroutine(res):
            await res

    def _note_user_item(self, item: Any) -> None:
        """A `userMessage` item of the live turn: the steered input it names
        (`clientId`, see `_steer`), else the one with its text (the oldest
        such; one wrapped in more text counts), has been read. The turn's own
        input is not one: it was taken when the turn opened. No match ⇒
        nothing: the turn's end takes what is left (`_close_turn_inputs`),
        never a wrong one early."""
        item_id = getattr(item, "id", None)
        if isinstance(item_id, str):
            if item_id in self._user_items_seen:
                return
            self._user_items_seen.add(item_id)
        self._pv_keep()
        client_id = getattr(item, "client_id", None)
        if isinstance(client_id, str) and client_id:
            at = next((i for i, (c, _) in enumerate(self._steered) if c == client_id), None)
            if at is not None:
                cmid, _ = self._steered.pop(at)
                self._note_inputs_taken([cmid])
            return
        text = _input_text(getattr(item, "content", None), "")
        if self._turn_opening_text is not None and text == self._turn_opening_text:
            self._turn_opening_text = None
            return
        at = next((i for i, (_, t) in enumerate(self._steered) if t == text), None)
        if at is None:
            at = next((i for i, (_, t) in enumerate(self._steered) if t and t in text), None)
        if at is None:
            return
        cmid, _ = self._steered.pop(at)
        self._note_inputs_taken([cmid])

    async def interrupt(self, subagents: bool = False) -> None:
        """`subagents`: the user's Stop. Codex interrupts one thread's turn;
        the sub-agents it started work on, its turn over or not."""
        turn = self._active_turn
        if turn is not None:
            try:
                res = turn.interrupt()
                if asyncio.iscoroutine(res):
                    await res
                self._emit("interrupted")
            except Exception as e:
                self._emit("error", msg=f"interrupt: {e}")
        if subagents and getattr(self, "_subagents_open", None):
            try:
                await self._stop_subagents(None)
            except Exception as e:
                self._emit("error", msg=f"stop sub-agents: {e}")

    async def set_permission_mode(self, mode: str) -> None:
        # Applies on the NEXT turn. Three modes select only a sandbox level;
        # accept-all additionally switches the approval policy to ``never``.
        if mode not in CODEX_MODES:
            mode = DEFAULT_CODEX_MODE
        self.permission_mode = mode
        self._emit("mode_changed", mode=mode)
        await self._save_state()

    async def security_status(self, force_reload: bool = False) -> dict[str, Any]:
        """Return reviewer, active profile and server-advertised profiles."""
        if self._client is None:
            return {"ok": False, "error": "Codex thread is not running"}
        try:
            from openai_codex.generated.v2_all import PermissionProfileListResponse
            rows: list[dict[str, Any]] = []
            cursor = None
            while True:
                response = await self._client._client.request(
                    "permissionProfile/list",
                    {"cwd": self.cwd, "limit": 100,
                     **({"cursor": cursor} if cursor else {})},
                    response_model=PermissionProfileListResponse,
                )
                rows.extend(self._json_safe(row) for row in (response.data or []))
                cursor = response.next_cursor
                if not cursor:
                    break
            return {
                "ok": True,
                "reviewer": self.codex_config.get("approvals_reviewer", "auto_review"),
                "permission_profile": self.codex_config.get("permission_profile"),
                "profiles": rows,
                "denials": [dict(row) for row in self._guardian_denials],
                "force_reloaded": bool(force_reload),
            }
        except Exception as e:
            # ApprovalsReviewer is independent from the beta profile catalog.
            # A server without permissionProfile/list must still expose and
            # allow changing ask-me vs auto-review.
            if getattr(e, "code", None) == -32601:
                return {
                    "ok": True,
                    "reviewer": self.codex_config.get("approvals_reviewer", "auto_review"),
                    "permission_profile": self.codex_config.get("permission_profile"),
                    "profiles": [],
                    "denials": [dict(row) for row in self._guardian_denials],
                    "profile_reason": "unsupported",
                }
            return {"ok": False, "error": f"permissionProfile/list: {e}"}

    async def set_security(self, reviewer: str, permission_profile: str | None) -> dict[str, Any]:
        if reviewer not in ("user", "auto_review"):
            raise ValueError("reviewer must be user or auto_review")
        if permission_profile is not None:
            permission_profile = permission_profile.strip()
            if not permission_profile or len(permission_profile) > 256:
                raise ValueError("permission_profile must be a non-empty profile id")
        self.codex_config["approvals_reviewer"] = reviewer
        self.codex_config["permission_profile"] = permission_profile
        # Rejoin the loaded thread with the modern profile. permissions and
        # legacy sandbox are deliberately mutually exclusive. Reviewer is also
        # sent on every turn, so changing it never requires a restart.
        if self._client is not None and self.claude_session_id:
            params: dict[str, Any] = {
                "approvalsReviewer": reviewer,
                "approvalPolicy": _approval_policy_wire(self.permission_mode),
                "cwd": self.cwd,
            }
            if permission_profile and self.permission_mode != "accept-all":
                params["permissions"] = permission_profile
            else:
                params["sandbox"] = _sandbox_mode_wire(self.permission_mode)
            await self._thread_resume(self._client, params)
        await self._save_state()
        return await self.security_status()

    async def approve_guardian_denial(self, review_id: str) -> dict[str, Any]:
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("Codex thread is not ready")
        denial = next((row for row in reversed(self._guardian_denials)
                       if row.get("review_id") == review_id), None)
        if denial is None:
            raise ValueError("Guardian denial is no longer available")
        from openai_codex.generated.v2_all import ThreadApproveGuardianDeniedActionResponse
        await self._client._client.request(
            "thread/approveGuardianDeniedAction",
            {"threadId": self.claude_session_id, "event": denial["event"]},
            response_model=ThreadApproveGuardianDeniedActionResponse,
        )
        self._guardian_denials = [row for row in self._guardian_denials
                                  if row.get("review_id") != review_id]
        return {"ok": True, "review_id": review_id}

    async def resources(self, force_reload: bool = False) -> dict[str, Any]:
        """List model-invokable local skills and hosted Apps/connectors."""
        if self._client is None or not self.claude_session_id:
            return {"ok": False, "error": "Codex thread is not running"}
        from openai_codex.generated.v2_all import SkillsListResponse, AppsListResponse
        skills_response = await self._client._client.request(
            "skills/list", {"cwds": [self.cwd], "forceReload": force_reload},
            response_model=SkillsListResponse,
        )
        skills: list[dict[str, Any]] = []
        errors: list[Any] = []
        for entry in (getattr(skills_response, "data", None) or []):
            skills.extend(self._json_safe(skill) for skill in (getattr(entry, "skills", None) or []))
            errors.extend(self._json_safe(error) for error in (getattr(entry, "errors", None) or []))

        apps: list[dict[str, Any]] = []
        apps_error = None
        cursor = None
        try:
            while True:
                response = await self._client._client.request(
                    "app/list", {"threadId": self.claude_session_id, "limit": 100,
                                 "forceRefetch": force_reload,
                                 **({"cursor": cursor} if cursor else {})},
                    response_model=AppsListResponse,
                )
                apps.extend(self._json_safe(app) for app in (getattr(response, "data", None) or []))
                cursor = getattr(response, "next_cursor", None)
                if not cursor:
                    break
        except Exception as e:
            # Apps are account/feature gated independently from local skills.
            # One unavailable catalog must not hide the other.
            apps_error = str(e)
        return {"ok": True, "skills": skills, "skill_errors": errors,
                "apps": apps, "apps_error": apps_error}

    async def prompt_suggestion(self) -> dict[str, Any]:
        """The user's likely next message, for the composer's grey suggestion:
        one low-effort response on an ephemeral fork of the finished turn
        (`thread/sample`, experimental), sharing the thread's prompt cache.
        Nothing is written into the thread. Never on a custom endpoint (the
        user pays per request there)."""
        if self._client is None or endpoint_of(self.codex_config):
            return {"ok": False, "reason": "unavailable"}
        tid, turn = self.claude_session_id, self._last_turn_id
        if self.status == "thinking" or not tid or not turn or getattr(self, "_thread_unmaterialized", False):
            return {"ok": False, "reason": "busy"}
        try:
            result = await asyncio.wait_for(self._client._client.request(
                "thread/sample",
                {"threadId": tid, "expectedTurnId": turn, "prompt": PROMPT_SUGGESTION_PROMPT, "effort": "low"},
                response_model=codex_compat.RawResponse,
            ), timeout=90)
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
        text = result.get("text") if isinstance(result, dict) else None
        return {"ok": True, "text": text.strip()[:500] if isinstance(text, str) else ""}

    async def set_goal(self, objective: str | None, token_budget: int | None = None) -> dict[str, Any]:
        """Set (or clear, `objective=None`) the thread's goal: Codex keeps
        working toward it across turns until met or its budget is spent."""
        if self._client is None:
            return {"ok": False, "error": "Codex thread is not running"}
        tid = self.claude_session_id
        if not tid or getattr(self, "_thread_unmaterialized", False):
            return {"ok": False, "error": "send a first message before setting a goal"}
        from openai_codex.generated.v2_all import ThreadGoalClearResponse, ThreadGoalSetResponse
        if objective is None:
            await self._client._client.request(
                "thread/goal/clear", {"threadId": tid, "origin": "user"},
                response_model=ThreadGoalClearResponse,
            )
            self._emit("goal", goal=None)
            return {"ok": True, "goal": None}
        params: dict[str, Any] = {"threadId": tid, "objective": objective, "status": "active", "origin": "user"}
        if token_budget:
            params["tokenBudget"] = token_budget
        response = await self._client._client.request(
            "thread/goal/set", params, response_model=ThreadGoalSetResponse,
        )
        goal = codex_goal_wire(getattr(response, "goal", None))
        self._emit("goal", goal=goal)
        return {"ok": True, "goal": goal}

    async def _sync_goal(self) -> None:
        tid = self.claude_session_id
        if self._client is None or not tid:
            return
        try:
            from openai_codex.generated.v2_all import ThreadGoalGetResponse
            response = await self._client._client.request(
                "thread/goal/get", {"threadId": tid}, response_model=ThreadGoalGetResponse,
            )
        except Exception as e:
            print(f"[goal] {self.session_id}: thread/goal/get failed: {e}", file=sys.stderr)
            return
        self._emit("goal", goal=codex_goal_wire(getattr(response, "goal", None)))

    async def set_skill_enabled(self, path: str, enabled: bool) -> dict[str, Any]:
        if self._client is None:
            raise RuntimeError("Codex thread is not running")
        from openai_codex.generated.v2_all import SkillsConfigWriteResponse
        response = await self._client._client.request(
            "skills/config/write", {"path": path, "enabled": enabled},
            response_model=SkillsConfigWriteResponse,
        )
        return {"ok": True, "effective_enabled": bool(response.effective_enabled)}

    async def _codex_descendants(self) -> list[tuple[Any, int]]:
        """List this thread's descendants without assuming parent filters.

        0.147 exposes parentThreadId on Thread but not in ThreadListParams, so
        fetch the bounded spawned-agent catalog and build the tree locally.
        Guardian approval reviewers, compaction workers and memory maintenance
        also have parentThreadId, but they are implementation details rather
        than collaborators and must not leak their full review prompts here.
        """
        if self._client is None or not self.claude_session_id:
            return []
        try:  # paginated threads are invisible to thread/list (§14.91)
            found = await codex_subagent_inventory.inventory(
                self._client._client, self._codex_home(), self.claude_session_id)
        except Exception:
            found = None
        if found:
            return found
        from openai_codex.generated.v2_all import ThreadListResponse
        rows: list[Any] = []
        cursor = None
        while len(rows) < 500:
            response = await self._client._client.request(
                "thread/list", {
                    "cwd": self.cwd, "sourceKinds": ["subAgentThreadSpawn"],
                    "limit": 100, "sortKey": "created_at", "sortDirection": "asc",
                    **({"cursor": cursor} if cursor else {}),
                }, response_model=ThreadListResponse,
            )
            rows.extend(response.data or [])
            cursor = response.next_cursor
            if not cursor:
                break
        children: dict[str, list[Any]] = {}
        for row in rows:
            parent = getattr(row, "parent_thread_id", None)
            if isinstance(parent, str):
                children.setdefault(parent, []).append(row)
        out: list[tuple[Any, int]] = []
        queue = [(child, 1) for child in children.get(self.claude_session_id, [])]
        seen: set[str] = set()
        while queue and len(out) < 200:
            row, depth = queue.pop(0)
            tid = getattr(row, "id", None)
            if not isinstance(tid, str) or tid in seen:
                continue
            seen.add(tid)
            out.append((row, depth))
            queue[0:0] = [(child, depth + 1) for child in children.get(tid, [])]
        return out

    def _remember_descendants(self, descendants: list[tuple[Any, int]]) -> None:
        if len(self._known_descendants) > 1000:
            self._known_descendants.clear()
        for thread, _depth in descendants:
            tid = getattr(thread, "id", None)
            if isinstance(tid, str):
                effort = self._json_safe(getattr(thread, "reasoning_effort", None))
                self._known_descendants[tid] = {
                    "model": getattr(thread, "model", None) or None,
                    "effort": effort if isinstance(effort, str) and effort else None,
                }

    def _remember_subagent_run(self, agent_id: str, item: Any) -> None:
        """What a sub-agent runs on, as its own start says it: no `thread/read`
        needed, which can fail while the child is being born."""
        model = getattr(item, "model", None)
        if not isinstance(model, str) or not model:
            return
        known = getattr(self, "_known_descendants", None)
        if known is None or len(known) > 1000:
            known = self._known_descendants = {}
        effort = _enum_val(getattr(item, "reasoning_effort", None))
        known[agent_id] = {"model": model, "effort": effort if isinstance(effort, str) and effort else None}

    async def subagents(self) -> dict[str, Any]:
        descendants = await self._codex_descendants()
        self._remember_descendants(descendants)
        agents = []
        for thread, depth in descendants:
            status = self._json_safe(getattr(thread, "status", None))
            root = status.get("root", status) if isinstance(status, dict) else status
            known = self._known_descendants.get(str(getattr(thread, "id", "")), {})
            agents.append({
                "id": getattr(thread, "id", None),
                "parent_id": getattr(thread, "parent_thread_id", None),
                "depth": depth,
                "name": getattr(thread, "agent_nickname", None) or getattr(thread, "name", None),
                "role": getattr(thread, "agent_role", None),
                "preview": str(getattr(thread, "preview", "") or "")[:500],
                "status": root.get("type") if isinstance(root, dict) else str(root or ""),
                "created_at": getattr(thread, "created_at", None),
                "model": known.get("model"), "effort": known.get("effort"),
            })
        return {"ok": True, "agents": agents}

    def _codex_home(self) -> str:
        return codex_subagent_lifecycle.codex_home(self.codex_config)

    async def _subagent_info(self, agent_id: str) -> dict[str, Any] | None:
        """Model/effort of a thread descending from this one, else None.

        Walks `parentThreadId` up with `thread/read` (no turns): `thread/list`
        does not list the sub-agents current CLIs spawn."""
        known = self._known_descendants.get(agent_id)
        if known is not None:
            return known
        if self._client is None or not self.claude_session_id:
            return None
        tid, first = agent_id, None
        for _hop in range(32):
            try:
                raw = await self._client._client.request(
                    "thread/read", {"threadId": tid, "includeTurns": False},
                    response_model=codex_compat.RawResponse)
            except Exception:
                return None
            thread = raw.get("thread") if isinstance(raw, dict) else None
            if not isinstance(thread, dict):
                return None
            first = first or thread
            parent = thread.get("parentThreadId")
            if not isinstance(parent, str) or not parent:
                return None
            if parent == self.claude_session_id:
                if len(self._known_descendants) > 1000:
                    self._known_descendants.clear()
                effort = first.get("reasoningEffort")
                info = {"model": first.get("model") if isinstance(first.get("model"), str) else None,
                        "effort": effort if isinstance(effort, str) and effort else None}
                self._known_descendants[agent_id] = info
                return info
            tid = parent
        return None

    async def subagent_activity(self, agent_id: str, *, before: int | None = None,
                                after: int | None = None, info_only: bool = False) -> dict[str, Any]:
        """A sub-agent's public work as AgentActivity pages
        (codex_subagent_activity.py; the hub's background-work reader).
        `info_only`: its model/effort alone (the background bars' tags)."""
        known = await self._subagent_info(agent_id)
        if known is None:
            return {"ok": False, "reason": "unavailable",
                    "error": "thread is not a descendant of this session"}
        info = {"model": known.get("model"), "effort": known.get("effort")}
        if info_only:
            return {"ok": True, "info": info}
        db_path = codex_subagent_activity.history_db(self._codex_home())
        if db_path:
            try:
                page = await asyncio.to_thread(codex_subagent_activity.read_paginated,
                                               db_path, agent_id, before=before, after=after)
            except sqlite3.Error as e:
                return {"ok": False, "reason": "unavailable",
                        "error": f"Codex thread history is unreadable: {e}"}
            if page is not None:
                return {**page, "info": info}
        # Legacy history (no projection rows): thread/read turns.
        if self._client is None:
            return {"ok": False, "reason": "unavailable", "error": "The session is asleep."}
        try:
            # The wire JSON itself (camelCase): what the projection reads, and
            # no SDK model to reject a newer item (§14.101).
            raw = await self._client._client.request(
                "thread/read", {"threadId": agent_id, "includeTurns": True},
                response_model=codex_compat.RawResponse)
        except Exception as e:
            return {"ok": False, "reason": "unavailable", "error": f"thread/read failed: {e}"}
        thread = raw.get("thread") if isinstance(raw, dict) else None
        turns = thread.get("turns") if isinstance(thread, dict) else None
        return {**codex_subagent_activity.read_legacy(turns if isinstance(turns, list) else [],
                                                      before=before, after=after), "info": info}

    async def subagent_messages(self, agent_id: str, limit: int = 400) -> dict[str, Any]:
        descendants = await self._codex_descendants()
        allowed = {str(getattr(thread, "id", "")) for thread, _depth in descendants}
        if agent_id not in allowed:
            return {"ok": False, "error": "thread is not a descendant of this session"}
        response = await self._client._client.thread_read(agent_id, include_turns=True)
        thread = getattr(response, "thread", None)
        messages: list[dict[str, Any]] = []
        for turn in (getattr(thread, "turns", None) or []):
            for wrapped in (getattr(turn, "items", None) or []):
                item = getattr(wrapped, "root", wrapped)
                kind = type(item).__name__
                role, content = None, ""
                if kind == "UserMessageThreadItem":
                    role = "user"
                    parts = []
                    for value in (getattr(item, "content", None) or []):
                        value = getattr(value, "root", value)
                        text = getattr(value, "text", None)
                        if isinstance(text, str): parts.append(text)
                    content = "\n".join(parts)
                elif kind == "AgentMessageThreadItem":
                    role, content = "assistant", str(getattr(item, "text", "") or "")
                elif "Reasoning" in kind:
                    role = "thinking"
                    content = self._stringify(self._json_safe(item))
                if role and content:
                    messages.append({"role": role, "content": content[:8000],
                                     "turn_id": getattr(turn, "id", None)})
                    if len(messages) >= max(1, min(limit, 400)):
                        return {"ok": True, "messages": messages}
        return {"ok": True, "messages": messages}

    async def set_model(self, model: str | None, fallback_model: str | None = None) -> None:
        # Codex applies model per-turn → the change takes effect on the NEXT
        # turn with NO sleep+resume needed. applied_at_next_start=False tells
        # the UI not to show the deferred-restart badge.
        self.model = model or None
        self._emit(
            "model_changed",
            model=self.model,
            fallback_model=None,
            applied_at_next_start=False,
        )
        await self._save_state()

    async def set_effort(self, effort: str | None, service_tier: Any = _UNSET,
                         persistent: Any = _UNSET) -> None:
        """Effort and the switches beside it (speed tier, Persistent): all are
        sent with every turn, so all apply at the next one. Absent = unchanged."""
        if endpoint_of(self.codex_config):
            selected_params(endpoint_of(self.codex_config), "codex", self.model or "", effort)
        elif effort is not None and effort not in self.VALID_EFFORTS:
            self._emit("error", msg=f"invalid effort {effort!r} (valid: {self.VALID_EFFORTS})")
            return
        self.effort = effort or None
        if service_tier is not _UNSET:
            self.codex_config["service_tier"] = _service_tier_id(service_tier)
        if isinstance(persistent, bool):
            self.codex_config["persistent"] = persistent
        self._emit(
            "effort_changed",
            effort=self.effort,
            service_tier=self.codex_config.get("service_tier"),
            persistent=bool(self.codex_config.get("persistent")),
            applied_at_next_start=False,
        )
        await self._save_state()

    async def inject_history(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        """Append prebuilt Responses items to this thread's durable history.

        ``thread/inject_items`` is the app-server's native handoff primitive:
        it persists the supplied items in the rollout and includes them in
        subsequent model requests without starting a turn.  A brand-new Codex
        session starts asynchronously, so callers may arrive before
        ``thread_start`` has returned; wait for that boundary instead of racing
        a request against a thread that does not exist yet.

        This endpoint deliberately keeps each provider handoff below 56 KiB
        even though the common RPC transport has a larger bounded reader.
        The hub therefore sends several batches; validate each one again here
        because a protocol endpoint must not trust its caller.
        """
        if not isinstance(items, list) or not items:
            raise ValueError("items must be a non-empty list")
        if len(items) > 64:
            raise ValueError("too many history items in one batch")
        encoded = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
        if len(encoded.encode("utf-8")) > 56 * 1024:
            raise ValueError("history batch exceeds 56 KiB")
        for item in items:
            if not isinstance(item, dict) or item.get("type") != "message":
                raise ValueError("history items must be message objects")
            role = item.get("role")
            if role not in ("user", "assistant"):
                raise ValueError("history message role must be user or assistant")
            content = item.get("content")
            expected = "input_text" if role == "user" else "output_text"
            if (not isinstance(content, list) or len(content) != 1
                    or not isinstance(content[0], dict)
                    or content[0].get("type") != expected
                    or not isinstance(content[0].get("text"), str)):
                raise ValueError(f"{role} history content must contain one {expected}")

        try:
            await asyncio.wait_for(self._ready_evt.wait(), timeout=45.0)
        except asyncio.TimeoutError as e:
            raise RuntimeError("Codex thread did not become ready for history import") from e
        if self.status != "active" or self._client is None or self._thread is None:
            raise RuntimeError(
                f"Codex thread is not available for history import (status={self.status})"
            )
        if self._active_turn is not None:
            raise RuntimeError("cannot import history while a Codex turn is running")
        thread_id = self.claude_session_id or getattr(self._thread, "id", None)
        if not isinstance(thread_id, str) or not thread_id:
            raise RuntimeError("Codex thread has no id")

        response_model = _thread_inject_response_model()
        raw = getattr(self._client, "_client", None)
        request = getattr(raw, "request", None)
        if not callable(request):
            raise RuntimeError("the installed openai-codex SDK has no raw app-server client")
        await request(
            "thread/inject_items",
            {"threadId": thread_id, "items": items},
            response_model=response_model,
        )
        # The items are in the rollout: the thread is durable now. Until a
        # first turn says so, a stop would forget it and lose the history.
        if getattr(self, "_thread_unmaterialized", False):
            self._record_materialized_thread()
            await self._save_state()
        return {"ok": True, "count": len(items), "thread_id": thread_id}

    def drop_thread_for_provider(self, force: bool = False) -> dict[str, Any] | None:
        """Before a start: forget the thread when Codex would refuse to resume
        it under this connection's model provider (or, `force`, whatever this
        session holds), so the start opens a fresh one. The hub then hands it
        the visible conversation (§14.131). None = nothing dropped."""
        tid = self.claude_session_id
        bound = None
        if not force:
            if not tid or getattr(self, "_thread_unmaterialized", False):
                return None
            found = codex_thread_provider.mismatch(self.codex_config, tid)
            if not found:
                return None
            bound = found[0]
        self.claude_session_id = None
        self._thread_unmaterialized = True
        # Thread totals restart with the new thread (`_begin_turn` deltas).
        self._last_thread_usage = None
        self._thread_service_tier = None
        self._thread_effort = None
        self._last_turn_id = None
        return {"from_thread": tid, "thread_provider": bound,
                "provider": self._model_provider() or "default"}

    def _model_provider(self) -> str | None:
        return codex_thread_provider.asked_provider(self.codex_config)

    def _configure(self, codex_config: dict | None) -> None:
        cfg = codex_config if isinstance(codex_config, dict) else {}
        self.codex_config: dict[str, Any] = {
            "customEndpoint": endpoint_of(cfg),
            "accountProfile": profile_id(cfg.get("accountProfile")),
            "config_overrides": [str(v)[:2048] for v in (cfg.get("configOverrides") or [])[:64]
                                 if isinstance(v, str) and v.strip()],
            "output_schema": cfg.get("outputSchema") if isinstance(cfg.get("outputSchema"), dict) else None,
            "base_instructions": cfg.get("baseInstructions") if isinstance(cfg.get("baseInstructions"), str) else None,
            "developer_instructions": cfg.get("developerInstructions") if isinstance(cfg.get("developerInstructions"), str) else None,
            "summary": cfg.get("summary") if cfg.get("summary") in ("auto", "concise", "detailed", "none") else None,
            "personality": cfg.get("personality") if cfg.get("personality") in ("friendly", "pragmatic", "none") else None,
            "service_tier": _service_tier_id(cfg.get("serviceTier")),
            # Persistent reasoning, a switch beside effort (§14.59).
            "persistent": cfg.get("persistent") is True,
            "ephemeral": bool(cfg.get("ephemeral")),
            "model_provider": cfg.get("modelProvider") if isinstance(cfg.get("modelProvider"), str) else None,
            "env": {str(k): str(v)[:8192] for k, v in (cfg.get("env") or {}).items()}
                   if isinstance(cfg.get("env"), dict) else {},
            "codex_bin": cfg.get("codexBin") if isinstance(cfg.get("codexBin"), str) else None,
            "approvals_reviewer": cfg.get("approvalsReviewer")
            if cfg.get("approvalsReviewer") in ("user", "auto_review") else "auto_review",
            "permission_profile": cfg.get("permissionProfile")
            if isinstance(cfg.get("permissionProfile"), str) and cfg.get("permissionProfile").strip() else None,
        }

    async def apply_session_config(self, value: dict | None) -> None:
        self._configure(value)
        await self._save_state()

    def _session_sdk_config(self) -> Any:
        """Build the SDK config shared by the resident and transient clients."""
        # First: a session's own `config_overrides` come later and win.
        overrides = _instruction_budget_overrides(self._codex_home())
        overrides.extend(self.codex_config.get("config_overrides") or ())
        peer_mcp = getattr(self, "peer_mcp", None)
        if peer_mcp:
            # `config_overrides` is the supported SDK escape hatch for
            # config.toml. JSON strings/arrays are valid TOML literals. Keep
            # the reserved server last so a user override cannot redirect the
            # internal peer transport to another executable.
            command = str(peer_mcp.get("command") or "")
            args = [str(v) for v in (peer_mcp.get("args") or [])]
            overrides.extend((
                f"mcp_servers.charon_peer.command={json.dumps(command)}",
                f"mcp_servers.charon_peer.args={json.dumps(args)}",
                "mcp_servers.charon_peer.enabled=true",
                "mcp_servers.charon_peer.startup_timeout_sec=10",
                "mcp_servers.charon_peer.tool_timeout_sec=30",
            ))
        env = dict(self.codex_config.get("env") or {})
        env.update(profile_env("codex", self.codex_config.get("accountProfile")))
        endpoint = endpoint_of(self.codex_config)
        if endpoint:
            if self._endpoint_proxy is None:
                self._endpoint_proxy = EndpointProxy(lambda: endpoint_of(self.codex_config) or {}, "codex",
                    lambda usage: self._emit("endpoint_usage", **usage), session_id=self.session_id, effort=lambda: self.effort)
            custom, custom_env = codex_overrides(self._endpoint_proxy.connection(), self.model or endpoint["model"], self.effort)
            overrides.extend(custom)
            env.update(custom_env)
        return make_codex_config(
            cwd=self.cwd,
            config_overrides=tuple(overrides),
            env=env or None,
            codex_bin=self.codex_config.get("codex_bin") or None,
        )

    def _peer_developer_instructions(self) -> str | None:
        existing = self.codex_config.get("developer_instructions")
        parts = [existing.strip()] if isinstance(existing, str) and existing.strip() else []
        if getattr(self, "peer_mcp", None):
            parts.append("Charon peer communication rules:\n" + PEER_MODEL_INSTRUCTIONS)
            sub_note = sub_session_instructions(getattr(self, "parent_handle", None))
            if sub_note:
                parts.append(sub_note)
        return "\n\n".join(parts) or None

    async def _fork_with_transient_client(
        self,
        *,
        title: str | None,
        last_turn_id: str | None,
    ) -> str:
        """Fork through a short-lived app-server and release its writer lock.

        ``thread/fork`` loads and subscribes the child on the connection which
        performs the request.  Every Charon Codex session owns a separate
        app-server process, so forking on the source session's resident client
        left the child writer-locked there.  The newly-created Charon session
        then failed ``thread/resume`` with "already has an active writer".

        A dedicated SDK client can fork a stored thread without resuming it.
        Closing that client before returning releases the child's native writer
        lock, while the source process and any in-flight source turn remain
        untouched.
        """
        client = AsyncCodex(self._session_sdk_config())
        try:
            if hasattr(client, "_client"):
                # Keep initialization identical to resident clients.  Install
                # the callback first in case MCP startup needs an elicitation.
                client._client._sync._approval_handler = self._sdk_approval_handler
                await self._initialize_sdk(client)
                await global_codex_login(client._client, self.codex_config.get("accountProfile"))
                params = {k: v for k, v in {
                    "cwd": self.cwd,
                    "model": self.model,
                    "lastTurnId": last_turn_id,
                    "baseInstructions": self.codex_config.get("base_instructions"),
                    "developerInstructions": self.codex_config.get("developer_instructions"),
                    "modelProvider": self._model_provider(),
                    "serviceTier": self._service_tier_wire(),
                    "approvalsReviewer": "user" if endpoint_of(self.codex_config) else self.codex_config.get("approvals_reviewer", "auto_review"),
                }.items() if v is not None}
                result = await client._client.thread_fork(self.claude_session_id, params)
                from openai_codex.api import AsyncThread
                thread = AsyncThread(client, result.thread.id)
            else:
                # Compatibility path for old SDKs and lightweight test doubles.
                if last_turn_id:
                    raise RuntimeError("this Codex SDK cannot fork at a specific turn")
                thread = await client.thread_fork(
                    self.claude_session_id,
                    cwd=self.cwd,
                    model=self.model,
                    **{k: v for k, v in {
                        "base_instructions": self.codex_config.get("base_instructions"),
                        "developer_instructions": self.codex_config.get("developer_instructions"),
                        "model_provider": self.codex_config.get("model_provider"),
                        "service_tier": self._service_tier_wire(),
                    }.items() if v is not None},
                )
            if title:
                await thread.set_name(title)
            thread_id = getattr(thread, "id", None)
            if not isinstance(thread_id, str) or not thread_id:
                raise RuntimeError("Codex fork returned no thread id")
            return thread_id
        finally:
            try:
                result = client.close()
                if asyncio.iscoroutine(result):
                    await asyncio.wait_for(result, timeout=5.0)
            except Exception:
                pass

    async def fork(self, title: str | None = None, last_turn_id: str | None = None,
                   ephemeral: bool = False) -> dict[str, Any]:
        await asyncio.wait_for(self._ready_evt.wait(), timeout=45.0)
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("Codex thread is not ready")
        if ephemeral:
            # A transient client would destroy an in-memory fork when it
            # closes, while a resident client would recreate the active-writer
            # bug when Charon materializes a second session for it.
            raise RuntimeError("ephemeral Codex forks cannot become Charon sessions")
        thread_id = await self._fork_with_transient_client(
            title=title,
            last_turn_id=last_turn_id,
        )
        return {"ok": True, "claude_session_id": thread_id,
                "forked_from": self.claude_session_id}

    async def fork_points(self) -> dict[str, Any]:
        """Return completed native turns with bounded human-readable prompts."""
        if self._thread is None:
            return {"ok": False, "error": "Codex thread is not running"}
        read = await self._thread.read(include_turns=True)
        thread = getattr(read, "thread", None)
        points: list[dict[str, Any]] = []
        for turn in (getattr(thread, "turns", None) or []):
            status = str(_enum_val(getattr(turn, "status", "")))
            if status == "inProgress":
                continue
            prompt = ""
            for wrapped in (getattr(turn, "items", None) or []):
                item = getattr(wrapped, "root", wrapped)
                if type(item).__name__ != "UserMessageThreadItem":
                    continue
                parts = []
                for value in (getattr(item, "content", None) or []):
                    value = getattr(value, "root", value)
                    text = getattr(value, "text", None)
                    if isinstance(text, str):
                        parts.append(text)
                prompt = "\n".join(parts).strip()
                break
            points.append({
                "turn_id": getattr(turn, "id", None),
                "prompt": prompt[:16_384],
                "started_at": getattr(turn, "started_at", None),
                "completed_at": getattr(turn, "completed_at", None),
                "status": status,
            })
        return {"ok": True, "points": points[-100:]}

    async def set_session_name(self, name: str) -> bool:
        if self._thread is None:
            return False
        await self._thread.set_name(name)
        self.name = name
        return True

    async def compact(self) -> dict[str, Any]:
        if self._thread is None:
            raise RuntimeError("Codex thread is not ready")
        result = await self._thread.compact()
        return {"ok": True, "result": self._json_safe(result)}

    async def context_usage(self) -> dict[str, Any]:
        if self._thread is None:
            return {"ok": False, "error": "Codex thread is not running"}
        try:
            read = await self._thread.read(include_turns=False)
            thread = getattr(read, "thread", None)
            status = self._json_safe(getattr(thread, "status", None))
            root = status.get("root", status) if isinstance(status, dict) else status
            self._thread_status = root if isinstance(root, dict) else {"type": str(root)}
        except Exception as e:
            return {"ok": False, "error": f"thread/read: {e}"}
        usage = self._last_thread_usage or {}
        # `total` is lifetime COMPUTE across every model request in the thread.
        # It can exceed the context window by orders of magnitude and is not a
        # measure of what the next request must fit. `last` is the latest model
        # request's prompt/output footprint, which is the context gauge users
        # expect (the durable recorded-usage row already exposes aggregation).
        current = usage.get("last") if isinstance(usage, dict) else None
        total_tokens = (
            current.get("totalTokens", current.get("total_tokens"))
            if isinstance(current, dict) else None
        )
        max_tokens = usage.get("modelContextWindow", usage.get("model_context_window")) if isinstance(usage, dict) else None
        percentage = (
            float(total_tokens) * 100.0 / float(max_tokens)
            if isinstance(total_tokens, (int, float)) and isinstance(max_tokens, (int, float)) and max_tokens
            else None
        )
        categories: list[dict[str, Any]] = []
        if isinstance(current, dict):
            for snake, camel, label in (
                ("input_tokens", "inputTokens", "input"),
                ("cached_input_tokens", "cachedInputTokens", "cached input"),
                ("output_tokens", "outputTokens", "output"),
                ("reasoning_output_tokens", "reasoningOutputTokens", "reasoning"),
            ):
                value = current.get(snake, current.get(camel))
                if isinstance(value, (int, float)):
                    categories.append({"name": label, "tokens": int(value)})
        return {
            "ok": True,
            "provider": "codex",
            "status": self._thread_status,
            "total_tokens": total_tokens,
            "max_tokens": max_tokens,
            "percentage": percentage,
            "usage": usage or None,
            "categories": categories,
            "model": self._effective_model or self.model,
        }

    def identity(self) -> dict[str, Any]:
        return {
            "ok": True,
            "name": self.name,
            "cli_title": self.name,
            "handle": getattr(self, "handle", None),
            "thread_id": self.claude_session_id,
            "addressable": bool(getattr(self, "handle", None) and
                                getattr(self, "peer_mcp", None)),
        }

    async def mcp_status(self) -> dict[str, Any]:
        if self._client is None:
            return {"ok": False, "error": "Codex thread is not running"}
        try:
            from openai_codex.generated.v2_all import ListMcpServerStatusResponse
            cursor = None
            servers: list[dict[str, Any]] = []
            while True:
                response = await self._client._client.request(
                    "mcpServerStatus/list",
                    {
                        "threadId": self.claude_session_id,
                        "detail": "toolsAndAuthOnly",
                        "limit": 100,
                        **({"cursor": cursor} if cursor else {}),
                    },
                    response_model=ListMcpServerStatusResponse,
                )
                for server in getattr(response, "data", None) or []:
                    auth = _enum_val(getattr(server, "auth_status", None))
                    tools = getattr(server, "tools", None) or {}
                    startup = getattr(self, "_mcp_startup", {}).get(str(getattr(server, "name", "")), {})
                    servers.append({
                        "name": getattr(server, "name", None),
                        "status": startup.get("status") or ("auth required" if auth == "notLoggedIn" else "ready"),
                        "auth_status": auth,
                        "tool_count": len(tools),
                        "tools": list(tools.keys())[:100],
                        "server_info": self._json_safe(getattr(server, "server_info", None)),
                        "error": startup.get("error"),
                    })
                cursor = getattr(response, "next_cursor", None)
                if not cursor:
                    break
            return {"ok": True, "servers": servers}
        except Exception as e:
            return {"ok": False, "error": f"mcpServerStatus/list: {e}",
                    **({"reason": "unsupported"} if getattr(e, "code", None) == -32601 else {})}

    async def mcp_reconnect(self, _name: str) -> dict[str, Any]:
        if self._client is None:
            return {"ok": False, "error": "Codex thread is not running"}
        try:
            from pydantic import BaseModel

            class _ReloadResponse(BaseModel):
                pass
            result = await self._client._client.request(
                "config/mcpServer/reload", {}, response_model=_ReloadResponse,
            )
            return {"ok": True, "result": self._json_safe(result)}
        except Exception as e:
            return {"ok": False, "error": f"config/mcpServer/reload: {e}",
                    **({"reason": "unsupported"} if getattr(e, "code", None) == -32601 else {})}

    async def mcp_oauth_login(self, name: str) -> dict[str, Any]:
        if self._client is None or not self.claude_session_id:
            return {"ok": False, "error": "Codex thread is not running"}
        try:
            try:
                from openai_codex.generated.v2_all import McpServerOauthLoginResponse
                response_model = McpServerOauthLoginResponse
            except (ImportError, AttributeError):
                from pydantic import BaseModel, Field

                class _OauthResponse(BaseModel):
                    authorization_url: str = Field(alias="authorizationUrl")

                response_model = _OauthResponse
            response = await self._client._client.request(
                "mcpServer/oauth/login",
                {
                    "name": name, "threadId": self.claude_session_id,
                    "timeoutSecs": 300,
                },
                response_model=response_model,
            )
            url = getattr(response, "authorization_url", None)
            if not isinstance(url, str) or not url.startswith(("https://", "http://")):
                raise RuntimeError("Codex returned no valid MCP authorization URL")
            return {"ok": True, "authorization_url": url}
        except Exception as e:
            return {"ok": False, "error": f"mcpServer/oauth/login: {e}",
                    **({"reason": "unsupported"} if getattr(e, "code", None) == -32601 else {})}

    async def rollback(self, num_turns: int) -> dict[str, Any]:
        try:
            await asyncio.wait_for(self._ready_evt.wait(), timeout=45.0)
        except asyncio.TimeoutError as e:
            raise RuntimeError("Codex thread did not become ready for rewind") from e
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("Codex thread is not ready")
        if self._active_turn is not None:
            raise RuntimeError("cannot rewind while a Codex turn is running")
        # thread/rollback is deprecated with no replacement. Use the supported
        # fork primitive directly and replace this session's native handle with
        # a branch ending at the last kept completed turn. Rewinding before the
        # first prompt becomes a fresh thread. Files remain deliberately
        # untouched in both cases.
        read = await self._thread.read(include_turns=True)
        turns = list(getattr(getattr(read, "thread", None), "turns", None) or [])
        if num_turns > len(turns):
            raise RuntimeError("rewind exceeds the available Codex turns")
        kept = turns[:-num_turns]
        old_id = self.claude_session_id
        if kept:
            result = await self._client._client.thread_fork(old_id, {
                "cwd": self.cwd, "lastTurnId": getattr(kept[-1], "id", None),
                "approvalsReviewer": "user" if endpoint_of(self.codex_config) else self.codex_config.get("approvals_reviewer", "auto_review"),
            })
            from openai_codex.api import AsyncThread
            new_thread = AsyncThread(self._client, result.thread.id)
            self._thread_service_tier = getattr(result, "service_tier", None)
            self._thread_effort = _enum_val(getattr(result, "reasoning_effort", None))
            response_thread = result.thread
        else:
            new_thread = await self._sdk_thread_start(self._client, resume=False)
            response_thread = {"id": getattr(new_thread, "id", None)}
        new_id = getattr(new_thread, "id", None)
        if not new_id:
            raise RuntimeError("Codex rewind produced no replacement thread id")
        self.claude_session_id = new_id
        self._thread = new_thread
        self._emit("session_id", claude_session_id=new_id)
        await self._save_state()
        try:
            await self._client._client.thread_archive(old_id)
        except Exception:
            pass
        return {"ok": True, "thread": self._json_safe(response_thread),
                "strategy": "fork", "claude_session_id": new_id}

    @staticmethod
    def _thread_status_type(thread: Any) -> str:
        status = getattr(thread, "status", None)
        status = getattr(status, "root", status)
        value = getattr(status, "type", status)
        return str(getattr(value, "value", value) or "")

    @staticmethod
    def _turn_status_type(turn: Any) -> str:
        value = getattr(turn, "status", None)
        return str(getattr(value, "value", value) or "")

    async def _attach_active_external_turn(self) -> bool:
        """Adopt a server-started turn (goals/reviews/other clients).

        Codex goals may immediately start a continuation turn after the handle
        Charon was streaming completes.  The SDK router buffers that turn by
        id, but ``next_notification()`` deliberately cannot see it.  Without
        adopting the in-progress turn, a later ``turn/start`` is folded into
        the goal while Charon waits on a different handle and appears frozen.
        """
        if self._thread is None or self._client is None:
            return False
        if self._active_turn is not None or self._starting_turn:
            return self._active_turn is not None
        if self._external_probe_lock is None:
            self._external_probe_lock = asyncio.Lock()
        async with self._external_probe_lock:
            if self._active_turn is not None or self._starting_turn:
                return self._active_turn is not None
            # A thread created by thread/start exists in memory before its
            # first user message has materialized a rollout.  includeTurns is
            # invalid during that window; inspect the summary first and only
            # ask for turns when the runtime status proves one is active.
            try:
                summary = await self._thread.read(include_turns=False)
            except Exception as e:
                if "not materialized yet" in str(e):
                    return False
                raise
            thread = getattr(summary, "thread", None)
            if thread is None or self._thread_status_type(thread) != "active":
                return False
            try:
                read = await self._thread.read(include_turns=True)
            except Exception as e:
                if "not materialized yet" in str(e):
                    return False
                raise
            thread = getattr(read, "thread", None)
            turns = list(getattr(thread, "turns", None) or [])
            live = next(
                (turn for turn in reversed(turns)
                 if self._turn_status_type(turn) in ("inProgress", "in_progress")),
                None,
            )
            turn_id = getattr(live, "id", None)
            if not isinstance(turn_id, str) or not turn_id:
                raise RuntimeError(
                    "Codex reports an active external turn but did not expose its id"
                )
            handle = AsyncTurnHandle(self._client, self.claude_session_id, turn_id)
            # Claim synchronously before scheduling the consumer.  Otherwise a
            # user input arriving in this event-loop tick starts a second turn.
            self._active_turn = handle
            self._external_turn_task = asyncio.create_task(
                self._consume_external_turn(handle),
                name=f"codex-external-{self.session_id}",
            )
            return True

    def _schedule_external_turn_probe(self) -> None:
        if self._active_turn is not None or self._starting_turn:
            return
        task = self._external_probe_task
        if task is not None and not task.done():
            return

        async def probe() -> None:
            try:
                # ThreadStatusChanged can precede the turn being visible in
                # thread/read by a few milliseconds.
                for delay in (0.0, 0.05, 0.2, 0.5):
                    if delay:
                        await asyncio.sleep(delay)
                    # A correlated peer request owns a distinct response. Do
                    # not steer it into a native turn that raced our idle
                    # status; failing that start is safer than attributing an
                    # unrelated turn's answer to the peer request.
                    if not self._active_peer_request_id \
                            and await self._attach_active_external_turn():
                        return
            except asyncio.CancelledError:
                raise
            except Exception as e:
                # A brand-new thread has no persisted turns yet.  That is an
                # ordinary idle state, not a user-visible session error.
                if "not materialized yet" not in str(e):
                    self._emit("error", msg=f"external Codex turn: {e}")
            finally:
                self._external_probe_task = None

        self._external_probe_task = asyncio.create_task(
            probe(), name=f"codex-external-probe-{self.session_id}"
        )

    async def _consume_external_turn(self, handle: Any) -> None:
        self._active_turn = handle
        self._turn_opening_text = None
        self._user_items_seen.clear()
        self._begin_turn()
        try:
            async for note in handle.stream():
                payload = getattr(note, "payload", note)
                await self._translate_and_emit(payload)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self._emit("error", msg=self._format_err("review", e))
            self._emit("stop", subtype="error")
        finally:
            if self._active_turn is handle:
                self._active_turn = None
            self._external_turn_task = None
            self._end_turn()

    async def review(self, target: dict[str, Any], delivery: str = "inline") -> dict[str, Any]:
        try:
            await asyncio.wait_for(self._ready_evt.wait(), timeout=45.0)
        except asyncio.TimeoutError as e:
            raise RuntimeError("Codex thread did not become ready for review") from e
        if self._client is None or not self.claude_session_id:
            raise RuntimeError("Codex thread is not ready")
        if self._active_turn is not None:
            raise RuntimeError("cannot start review while a turn is running")
        from openai_codex.generated.v2_all import ReviewStartResponse
        response = await self._client._client.request(
            "review/start",
            {"threadId": self.claude_session_id, "target": target, "delivery": delivery},
            response_model=ReviewStartResponse,
        )
        turn = getattr(response, "turn", None)
        review_thread_id = getattr(response, "review_thread_id", None)
        if delivery == "inline" and turn is not None:
            handle = AsyncTurnHandle(self._client, self.claude_session_id, turn.id)
            self._active_turn = handle
            self._external_turn_task = asyncio.create_task(
                self._consume_external_turn(handle),
                name=f"codex-review-{self.session_id}"
            )
        return {
            "ok": True,
            "turn_id": getattr(turn, "id", None),
            "review_thread_id": review_thread_id,
        }

    async def background_terminals(self, thread_id: str | None = None) -> dict[str, Any]:
        """The commands a thread left running: ours, or a sub-agent's."""
        if self._client is None or not self.claude_session_id:
            return {"ok": False, "error": "Codex thread is not running"}
        from pydantic import BaseModel, ConfigDict, Field

        class _List(BaseModel):
            model_config = ConfigDict(populate_by_name=True)
            data: list[dict[str, Any]]
            next_cursor: str | None = Field(default=None, alias="nextCursor")

        rows: list[dict[str, Any]] = []
        cursor = None
        try:
            while True:
                response = await self._client._client.request(
                    "thread/backgroundTerminals/list",
                    {"threadId": thread_id or self.claude_session_id, "limit": 100,
                     **({"cursor": cursor} if cursor else {})},
                    response_model=_List,
                )
                rows.extend(self._json_safe(x) for x in response.data)
                cursor = response.next_cursor
                if not cursor:
                    break
            return {"ok": True, "terminals": rows}
        except Exception as e:
            return {"ok": False, "error": f"backgroundTerminals/list: {e}",
                    **({"reason": "unsupported"} if getattr(e, "code", None) == -32601 else {})}

    @staticmethod
    def _background_terminal_id(row: dict[str, Any]) -> str:
        value = row.get("processId", row.get("process_id"))
        return str(value) if value is not None else ""

    @staticmethod
    def _background_terminal_description(row: dict[str, Any]) -> str:
        command = row.get("command")
        if isinstance(command, list):
            return " ".join(str(part) for part in command)[:4096]
        if isinstance(command, str) and command:
            return command[:4096]
        return CodexSession._background_terminal_id(row) or "Codex background process"

    async def _sync_background_terminals(
        self, *, start_monitor: bool = True, disappeared_status: str = "completed",
    ) -> None:
        """Reconcile the native process registry into common bg_task events."""
        lock = getattr(self, "_background_sync_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._background_sync_lock = lock
        async with lock:
            result = await self.background_terminals()
            if not result.get("ok"):
                return
            current: dict[str, dict[str, Any]] = {}
            for raw in result.get("terminals") or []:
                if not isinstance(raw, dict):
                    continue
                process_id = self._background_terminal_id(raw)
                if process_id:
                    current[process_id] = raw
            previous = getattr(self, "_background_terminals", {})
            for process_id, row in current.items():
                if process_id not in previous:
                    self._emit(
                        "bg_task", kind="started",
                        task_id=f"codex-terminal:{process_id}",
                        description=self._background_terminal_description(row),
                        task_type="codex_terminal", status="running",
                    )
            for process_id in previous.keys() - current.keys():
                self._emit(
                    "bg_task", kind="finished",
                    task_id=f"codex-terminal:{process_id}",
                    status=disappeared_status, terminal=True,
                )
            self._background_terminals = current
        if start_monitor and current:
            task = getattr(self, "_background_monitor_task", None)
            if task is None or task.done():
                self._background_monitor_task = asyncio.create_task(
                    self._monitor_background_terminals(),
                    name=f"codex-background-{self.session_id}",
                )

    async def _monitor_background_terminals(self) -> None:
        try:
            while self._client is not None and getattr(self, "_background_terminals", {}):
                await asyncio.sleep(5.0)
                await self._sync_background_terminals(start_monitor=False)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"codex: background-terminal monitor failed: {e}", file=sys.stderr)
        finally:
            self._background_monitor_task = None

    # ── Sub-agents' lifecycle (§14.91, §14.93) ───────────────────────────────
    def _subagent_ledger(self) -> tuple[dict[str, dict[str, Any]], set[str]]:
        open_ = getattr(self, "_subagents_open", None)
        if open_ is None:
            open_ = self._subagents_open = {}
        known = getattr(self, "_subagents_known", None)
        if known is None:
            known = self._subagents_known = set()
        return open_, known

    def _subagent_opened(self, task_id: str, since: float) -> None:
        open_, known = self._subagent_ledger()
        if len(known) > 1000:
            known.clear()
        known.add(task_id)
        if task_id not in open_:
            open_[task_id] = {"since": since, "confirmed": False, "cache": {}}
        self._ensure_subagent_monitor()

    def _ensure_subagent_monitor(self) -> None:
        task = getattr(self, "_subagent_monitor_task", None)
        if task is not None and not task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._subagent_monitor_task = loop.create_task(
            self._monitor_subagents(), name=f"codex-subagents-{self.session_id}")

    async def _monitor_subagents(self) -> None:
        """Between our turns nothing else says a sub-agent ended: an open one
        would hold a peer request it works for forever (§14.93)."""
        try:
            while self._client is not None and getattr(self, "_subagents_open", None):
                await asyncio.sleep(_SUBAGENT_POLL_S)
                if getattr(self, "_active_turn", None) is None:
                    await self._sync_subagents()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            print(f"codex: sub-agent monitor failed: {e}", file=sys.stderr)
        finally:
            if getattr(self, "_subagent_monitor_task", None) is asyncio.current_task():
                self._subagent_monitor_task = None

    async def _sync_subagents(self) -> None:
        """End the open sub-agents whose rollout ended after we saw them
        (re)start (`since`). One told to work again that did not start within
        `_SUBAGENT_RESTART_GRACE_S` is over too. Unknown evidence ends none."""
        open_, _known = self._subagent_ledger()
        parent = self.claude_session_id
        if not open_ or not parent:
            return
        lock = getattr(self, "_subagent_sync_lock", None)
        if lock is None:
            lock = self._subagent_sync_lock = asyncio.Lock()
        async with lock:
            batch = dict(list(open_.items())[:64])
            caches = {tid: entry.get("cache") or {} for tid, entry in batch.items()}
            try:
                seen = await asyncio.wait_for(asyncio.to_thread(
                    lambda: codex_subagent_lifecycle.observe(self._codex_home(), parent, caches)),
                    timeout=10.0)
            except Exception as e:
                print(f"codex: sub-agent lifecycle read failed: {e}", file=sys.stderr)
                return
            now = time.time()
            for tid, cache in seen.items():
                entry = open_.get(tid)
                if entry is None or entry is not batch.get(tid):
                    continue  # ended or reopened meanwhile
                entry["cache"] = cache
                obs = cache.get("obs")
                if obs is None:
                    continue
                status, at = obs
                if at >= entry["since"]:
                    if status == "running":
                        entry["confirmed"] = True
                        continue
                elif status == "running" or entry["confirmed"] \
                        or now - entry["since"] < _SUBAGENT_RESTART_GRACE_S:
                    continue
                open_.pop(tid, None)
                self._emit("bg_task", kind="finished", task_id=tid,
                           task_type="codex_subagent", status=status, terminal=True)
        if open_:
            self._ensure_subagent_monitor()

    async def _subagent_scope(self, root: str | None) -> set[str]:
        """`root` and every sub-agent under it (None: all of this thread's)."""
        ids = {root} if root else set(getattr(self, "_subagents_open", None) or {})
        try:
            rows = await self._codex_descendants()
        except Exception:
            return ids  # what the stream told us is enough to stop them
        parents = {str(getattr(t, "id", "")): getattr(t, "parent_thread_id", None) for t, _ in rows}
        for tid in parents:
            up, hops = tid, 0
            while root and isinstance(up, str) and up != root and hops < 32:
                up, hops = parents.get(up), hops + 1
            if not root or up == root:
                ids.add(tid)
        return ids

    async def _stop_subagents(self, root: str | None) -> int:
        """Interrupt the running turn of `root` and of everything under it
        (None: every sub-agent), then end the commands those turns were
        running: they outlive an interrupt (measured, CLI 0.180). Their end
        is read from their rollouts, as ever. Again after a moment: a child
        being born has no turn yet. → how many were stopped."""
        from openai_codex.generated.v2_all import TurnInterruptResponse
        parent, client = self.claude_session_id, self._client
        if client is None or not parent:
            raise RuntimeError("session is not running")
        asked: set[tuple[str, str]] = set()
        for pause in (0.0, 0.3, 0.7, 1.5):
            if pause:
                await asyncio.sleep(pause)
            scope = await self._subagent_scope(root)
            running = await asyncio.to_thread(
                codex_subagent_lifecycle.running_turns, self._codex_home(), parent, scope)
            for tid, turn_id in running.items():
                if (tid, turn_id) in asked:
                    continue
                await client._client.request("turn/interrupt", {"threadId": tid, "turnId": turn_id},
                                             response_model=TurnInterruptResponse)
                asked.add((tid, turn_id))
            await self._sync_subagents()
            open_ = getattr(self, "_subagents_open", None) or {}
            if asked and (root not in open_ if root else not open_):
                break
        stopped = {tid for tid, _ in asked}
        for tid in stopped:
            await self._end_thread_commands(tid)
        return len(stopped)

    async def _end_thread_commands(self, thread_id: str) -> None:
        from openai_codex.generated.v2_all import TurnInterruptResponse  # an empty answer model
        listed = await self.background_terminals(thread_id)
        for row in listed.get("terminals") or []:
            process_id = self._background_terminal_id(row) if isinstance(row, dict) else ""
            if not process_id:
                continue
            try:
                await self._client._client.request(
                    "thread/backgroundTerminals/terminate",
                    {"threadId": thread_id, "processId": process_id}, response_model=TurnInterruptResponse)
            except Exception as e:
                print(f"codex: command {process_id} of {thread_id} not ended: {e}", file=sys.stderr)

    async def stop_bg_task(self, task_id: str) -> None:
        """Stop ONE sub-agent (with those it started); the session keeps
        running. Its terminal state comes back through the event stream."""
        if await self._subagent_info(task_id) is None:
            raise RuntimeError("not a sub-agent of this session")
        if not await self._stop_subagents(task_id):
            raise RuntimeError("this sub-agent is not working right now")

    async def stop_background_terminal(self, process_id: str) -> dict[str, Any]:
        if self._client is None or not self.claude_session_id:
            return {"ok": False, "error": "Codex thread is not running"}
        from pydantic import BaseModel

        class _Terminated(BaseModel):
            terminated: bool
        lock = getattr(self, "_background_sync_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._background_sync_lock = lock
        async with lock:
            response = await self._client._client.request(
                "thread/backgroundTerminals/terminate",
                {"threadId": self.claude_session_id, "processId": process_id},
                response_model=_Terminated,
            )
            if response.terminated:
                tracked = getattr(self, "_background_terminals", {}).pop(process_id, None)
                # Emit even when the direct UI lookup found the process before
                # the end-of-turn reconciliation did. A lone finished row is
                # harmless; silently losing a requested kill is not.
                self._emit(
                    "bg_task", kind="finished",
                    task_id=f"codex-terminal:{process_id}",
                    description=(self._background_terminal_description(tracked)
                                 if isinstance(tracked, dict) else None),
                    task_type="codex_terminal", status="killed", terminal=True,
                )
        return {"ok": True, "terminated": response.terminated}

    def respond_permission(self, perm_id: str, allow: bool, always: bool = False) -> bool:
        fut = self._pending_perms.pop(perm_id, None)
        self._pending_request_meta.pop(perm_id, None)
        if fut is not None and not fut.done():
            fut.set_result({"allow": bool(allow), "always": bool(always)})
            return True
        return False

    def respond_question(self, q_id: str, answers: dict | None) -> bool:
        fut = self._pending_perms.pop(q_id, None)
        self._pending_request_meta.pop(q_id, None)
        if fut is not None and not fut.done():
            fut.set_result(answers)
            return True
        return False

    def respond_exit_plan(self, q_id: str, decision: str, feedback: str = "") -> bool:
        fut = self._pending_perms.pop(q_id, None)
        self._pending_request_meta.pop(q_id, None)
        if fut is not None and not fut.done():
            fut.set_result({"decision": decision, "feedback": feedback})
            return True
        return False

    def _cancel_pending_requests(self) -> None:
        """Unblock the SDK reader before interrupt/close.

        The SDK invokes approval_handler synchronously from its only reader
        thread. Leaving one future pending would prevent that reader from
        routing the interrupt response and make shutdown wait for the 30 minute
        card timeout.
        """
        pending = getattr(self, "_pending_perms", {})
        meta = getattr(self, "_pending_request_meta", {})
        for request_id, fut in list(pending.items()):
            method = (meta.get(request_id) or {}).get("method")
            kind = "question" if method == "item/tool/requestUserInput" or (
                method == "mcpServer/elicitation/request"
                and (meta.get(request_id) or {}).get("params", {}).get("mode") in ("form", "openai/form")
            ) else "permission"
            self._emit(
                "interaction_resolved", id=request_id, kind=kind,
                outcome="cancelled",
            )
            if not fut.done():
                fut.set_result(None)
        pending.clear()
        getattr(self, "_pending_request_meta", {}).clear()

    async def _await_sdk_request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        request_id = str(
            params.get("requestId") or params.get("itemId")
            or params.get("turnId") or uuid.uuid4().hex
        )
        # An item may issue more than one gate (notably managed network after a
        # command gate), so never let a repeated item id steal the first future.
        if request_id in self._pending_perms:
            request_id = f"{request_id}-{uuid.uuid4().hex[:8]}"
        fut = asyncio.get_running_loop().create_future()
        self._pending_perms[request_id] = fut
        self._pending_request_meta[request_id] = {"method": method, "params": params}

        try:
            if method == "mcpServer/elicitation/request" and params.get("mode") in ("form", "openai/form"):
                schema = params.get("requestedSchema") or {}
                properties = schema.get("properties") if isinstance(schema, dict) else {}
                questions = []
                key_by_question: dict[str, str] = {}
                for key, spec in (properties.items() if isinstance(properties, dict) else []):
                    spec = spec if isinstance(spec, dict) else {}
                    question = str(spec.get("title") or key)
                    key_by_question[question] = str(key)
                    enum = spec.get("enum") if isinstance(spec.get("enum"), list) else []
                    questions.append({
                        "question": question,
                        "header": str(params.get("serverName") or "MCP"),
                        "multiSelect": spec.get("type") == "array",
                        "options": [{"label": str(v), "description": ""} for v in enum],
                    })
                if not questions:
                    questions = [{
                        "question": str(params.get("message") or "Approve this MCP request?"),
                        "header": str(params.get("serverName") or "MCP"),
                        "multiSelect": False,
                        "options": [{"label": "Accept"}, {"label": "Decline"}],
                    }]
                timeout = 1800.0
                self._emit(
                    "user_question", id=request_id, questions=questions,
                    expires_at=int(time.time()) + int(timeout) + 1,
                )
                answers = await asyncio.wait_for(fut, timeout=timeout)
                if not isinstance(answers, dict):
                    return {"action": "decline", "content": None}
                if key_by_question:
                    content = {
                        key: answers[question]
                        for question, key in key_by_question.items()
                        if isinstance(answers.get(question), str)
                    }
                else:
                    accepted = next(iter(answers.values()), "")
                    if str(accepted).lower() != "accept":
                        return {"action": "decline", "content": None}
                    content = {}
                return {"action": "accept", "content": content}

            if method == "item/tool/requestUserInput":
                raw_questions = params.get("questions") or []
                questions = []
                for i, q in enumerate(raw_questions if isinstance(raw_questions, list) else []):
                    if not isinstance(q, dict):
                        continue
                    options = []
                    for opt in q.get("options") or []:
                        if isinstance(opt, dict):
                            options.append({
                                "label": str(opt.get("label") or ""),
                                "description": str(opt.get("description") or ""),
                            })
                    questions.append({
                        "question": str(q.get("question") or q.get("id") or f"Question {i + 1}"),
                        "header": str(q.get("header") or "Codex"),
                        "multiSelect": bool(q.get("multiSelect")),
                        "options": options,
                    })
                timeout_ms = params.get("autoResolutionMs")
                timeout = max(1.0, float(timeout_ms) / 1000.0) if isinstance(timeout_ms, int) else 1800.0
                self._emit(
                    "user_question", id=request_id, questions=questions,
                    expires_at=int(time.time() + timeout) + 1,
                )
                answers = await asyncio.wait_for(fut, timeout=timeout)
                if not isinstance(answers, dict):
                    return {"answers": {}}
                wire_answers: dict[str, Any] = {}
                for i, q in enumerate(raw_questions if isinstance(raw_questions, list) else []):
                    if not isinstance(q, dict):
                        continue
                    qid = str(q.get("id") or i)
                    text = str(q.get("question") or qid)
                    value = answers.get(text)
                    if isinstance(value, str) and value:
                        wire_answers[qid] = {"answers": [v.strip() for v in value.split(",") if v.strip()]}
                return {"answers": wire_answers}

            tool = {
                "item/commandExecution/requestApproval": "Codex command",
                "item/fileChange/requestApproval": "Codex file changes",
                "item/permissions/requestApproval": "Codex permissions",
                "mcpServer/elicitation/request": "MCP elicitation",
            }.get(method, method)
            preview = dict(params)
            # Thread/turn ids are routing metadata, not useful card content.
            preview.pop("threadId", None)
            preview.pop("turnId", None)
            timeout = 1800.0
            reason = params.get("reason")
            self._emit(
                "permission_request", id=request_id, tool=tool, input=preview,
                expires_at=int(time.time()) + int(timeout) + 1,
                # Codex's own words for why it escalates (the card shows them).
                **({"reason": reason.strip()[:2000]}
                   if isinstance(reason, str) and reason.strip() else {}),
            )
            answer = await asyncio.wait_for(fut, timeout=timeout)
            allow = bool(answer and answer.get("allow")) if isinstance(answer, dict) else False
            always = bool(answer and answer.get("always")) if isinstance(answer, dict) else False
            if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                return {"decision": "acceptForSession" if allow and always else "accept" if allow else "decline"}
            if method == "item/permissions/requestApproval":
                return {
                    "permissions": params.get("permissions") if allow else {},
                    "scope": "session" if allow and always else "turn",
                }
            if method == "mcpServer/elicitation/request":
                return {"action": "accept" if allow else "decline", "content": {} if allow else None}
            return {}
        except asyncio.TimeoutError:
            kind = "question" if method == "item/tool/requestUserInput" or (
                method == "mcpServer/elicitation/request"
                and params.get("mode") in ("form", "openai/form")
            ) else "permission"
            self._emit(
                "interaction_resolved", id=request_id, kind=kind,
                outcome="expired",
            )
            if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                return {"decision": "cancel"}
            if method == "item/permissions/requestApproval":
                return {"permissions": {}, "scope": "turn"}
            if method == "mcpServer/elicitation/request":
                return {"action": "cancel", "content": None}
            return {"answers": {}} if method == "item/tool/requestUserInput" else {}
        except asyncio.CancelledError:
            self._emit(
                "interaction_resolved", id=request_id,
                kind="question" if method == "item/tool/requestUserInput" or (
                    method == "mcpServer/elicitation/request"
                    and params.get("mode") in ("form", "openai/form")
                ) else "permission",
                outcome="cancelled",
            )
            if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                return {"decision": "cancel"}
            if method == "item/permissions/requestApproval":
                return {"permissions": {}, "scope": "turn"}
            if method == "mcpServer/elicitation/request":
                return {"action": "cancel", "content": None}
            return {"answers": {}} if method == "item/tool/requestUserInput" else {}
        finally:
            self._pending_perms.pop(request_id, None)
            self._pending_request_meta.pop(request_id, None)

    def _sdk_approval_handler(self, method: str, params: dict[str, Any] | None) -> dict[str, Any]:
        """SDK reader-thread callback → dashboard future on the agent loop."""
        if method not in {
            "item/commandExecution/requestApproval",
            "item/fileChange/requestApproval",
            "item/permissions/requestApproval",
            "item/tool/requestUserInput",
            "mcpServer/elicitation/request",
        }:
            return {}
        request = dict(params or {})
        # ``approvalPolicy=never`` is the primary accept-all mechanism. Keep a
        # defensive answer here too: older app-server builds and individual
        # MCP servers may still issue a gate even under ``never``. Functional
        # questions (requestUserInput and form elicitation) still need values
        # from the human and are therefore deliberately not auto-answered.
        if self.permission_mode == "accept-all":
            if method in (
                "item/commandExecution/requestApproval",
                "item/fileChange/requestApproval",
            ):
                return {"decision": "acceptForSession"}
            if method == "item/permissions/requestApproval":
                return {
                    "permissions": request.get("permissions") or {},
                    "scope": "session",
                }
            if method == "mcpServer/elicitation/request" and request.get("mode") not in (
                "form", "openai/form",
            ):
                return {"action": "accept", "content": {}}
        loop = self._loop
        if loop is None or loop.is_closed():
            return {"decision": "cancel"}
        pending = asyncio.run_coroutine_threadsafe(
            self._await_sdk_request(method, request), loop
        )
        try:
            return pending.result(timeout=1810.0)
        except (concurrent.futures.TimeoutError, concurrent.futures.CancelledError):
            pending.cancel()
            return {"decision": "cancel"}

    async def _initialize_sdk(self, client: Any) -> None:
        """Initialize through the SDK client with egress capabilities.

        AsyncCodex's convenience initializer currently hard-codes only
        experimentalApi. The wrapped typed client exposes request/notify, so we
        can advertise notification opt-outs while remaining on the SDK-owned
        process, router and models.
        """
        from openai_codex._initialize_metadata import validate_initialize_metadata
        from openai_codex.models import InitializeResponse

        raw = client._client
        await raw.start()
        payload = await raw.request(
            "initialize",
            {
                "clientInfo": {
                    "name": raw._sync.config.client_name,
                    "title": raw._sync.config.client_title,
                    "version": raw._sync.config.client_version,
                },
                "capabilities": {
                    "experimentalApi": True,
                    "mcpServerOpenaiFormElicitation": True,
                    "optOutNotificationMethods": list(CODEX_OPT_OUT_NOTIFICATIONS),
                },
            },
            response_model=InitializeResponse,
        )
        await asyncio.to_thread(raw._sync.notify, "initialized", None)
        client._init = validate_initialize_metadata(payload)
        client._initialized = True
        # The SDK's own initialize records the CLI version, and its request()
        # REFUSES runtime-gated fields (thread/resume `excludeTurns`, …) while
        # it is unknown. Same parse as `CodexClient.initialize`.
        try:
            from openai_codex._initialize_metadata import _split_user_agent
            _, version = _split_user_agent(getattr(payload, "userAgent", None) or "")
            raw._sync._runtime_version = (
                version.split()[0] if version and version.strip() else None)
        except Exception:
            pass

    async def _sdk_thread_start(self, client: Any, *, resume: bool) -> Any:
        params: dict[str, Any] = {
            "cwd": self.cwd,
            "approvalPolicy": _approval_policy_wire(self.permission_mode),
            "approvalsReviewer": "user" if endpoint_of(self.codex_config) else self.codex_config.get("approvals_reviewer", "auto_review"),
        }
        profile = self.codex_config.get("permission_profile")
        if profile and self.permission_mode != "accept-all":
            params["permissions"] = profile
        else:
            params["sandbox"] = _sandbox_mode_wire(self.permission_mode)
        if self.model:
            params["model"] = self.model
        for src, dst in (
            ("base_instructions", "baseInstructions"),
            ("developer_instructions", "developerInstructions"),
            ("personality", "personality"),
            ("service_tier", "serviceTier"),
            ("model_provider", "modelProvider"),
        ):
            value = self.codex_config.get(src)
            if src == "model_provider":
                value = self._model_provider()
            if src == "service_tier":
                value = self._service_tier_wire()
            if src == "developer_instructions":
                value = self._peer_developer_instructions()
            if value is not None:
                params[dst] = _enum_val(value)
        if endpoint_of(self.codex_config):
            params["config"] = {"model_reasoning_effort": "none"}
        if not resume and self.codex_config.get("ephemeral"):
            params["ephemeral"] = True
        # Lightweight test doubles and older SDKs retain the high-level path;
        # production 0.144.x takes the typed-client branch below.
        if not hasattr(client, "_client"):
            sandbox, approval = _mode_to_sandbox_approval(self.permission_mode)
            common = {
                "cwd": self.cwd, "sandbox": sandbox, "approval_mode": approval,
                **({"model": self.model} if self.model else {}),
            }
            if resume:
                return await client.thread_resume(self.claude_session_id, **common)
            return await client.thread_start(**common)
        from openai_codex.api import AsyncThread
        if resume:
            return AsyncThread(client, await self._thread_resume(client, params))
        result = await client._client.thread_start(params)
        self._thread_service_tier = getattr(result, "service_tier", None)
        self._thread_effort = _enum_val(getattr(result, "reasoning_effort", None))
        return AsyncThread(client, result.thread.id)

    async def _thread_resume(self, client: Any, params: dict[str, Any]) -> str:
        """Rejoin the thread and return its id — the only field we read.

        Deliberately NOT ``client._client.thread_resume``: that validates the
        whole returned history against models the separately-released CLI can
        outrun, and a single item it cannot type made the thread permanently
        unresumable (``codex_compat``). Everything else about this call — the
        params, the JSON-RPC errors it raises — is unchanged.

        ``excludeTurns``: nothing here reads the history, and hydrating a
        paginated thread whole is deprecated (a notice on every resume).
        """
        body = {"threadId": self.claude_session_id, **params}
        try:
            result = await client._client.request(
                "thread/resume", {**body, "excludeTurns": True},
                response_model=ResumedThread,
            )
        except Exception as e:
            # The SDK gate (unknown CLI version) or an older CLI refusing
            # the field: never let an optimisation cost the resume.
            if "excludeTurns" not in str(e):
                raise
            result = await client._client.request(
                "thread/resume", body, response_model=ResumedThread,
            )
        tier = result.raw.get("serviceTier")
        self._thread_service_tier = tier if isinstance(tier, str) else None
        effort = result.raw.get("reasoningEffort")
        self._thread_effort = effort if isinstance(effort, str) else None
        return result.thread.id

    async def _sdk_turn(self, thread: Any, content: Any) -> Any:
        from openai_codex.api import AsyncTurnHandle

        params: dict[str, Any] = {
            "approvalPolicy": _approval_policy_wire(self.permission_mode),
            "approvalsReviewer": "user" if endpoint_of(self.codex_config) else self.codex_config.get("approvals_reviewer", "auto_review"),
        }
        # A named profile is thread-scoped and cannot be combined with legacy
        # sandbox settings. With no profile, preserve the existing per-turn
        # sandbox override.
        if (self.permission_mode == "accept-all"
                or not self.codex_config.get("permission_profile")):
            params["sandboxPolicy"] = _sandbox_policy_wire(self.permission_mode)
        if self.model:
            params["model"] = self.model
        effort = await self._effort_wire()
        if effort is not None:
            params["effort"] = effort
        for src, dst in (
            ("output_schema", "outputSchema"),
            ("personality", "personality"),
            ("summary", "summary"),
        ):
            value = self.codex_config.get(src)
            if value is not None:
                params[dst] = _enum_val(value)
        tier = self._service_tier_wire()
        if tier is not None:
            params["serviceTier"] = tier
        # Preserve the handle even if the turn-start reply is lost.
        self._record_materialized_thread()
        result = await self._client._client.turn_start(thread.id, content, params=params)
        if tier is not None:
            self._thread_service_tier = tier
        if effort is not None:
            self._thread_effort = effort
        return AsyncTurnHandle(self._client, thread.id, result.turn.id)

    async def _effort_wire(self) -> str | None:
        """The effort to send; None inherits. Persistent is a switch beside
        effort that REPLACES it, on a model whose catalog offers it (elsewhere
        the switch waits, unused). Like the tier, a sent effort outlives its
        turn: leaving Persistent with no effort of our own must name one."""
        if endpoint_of(self.codex_config):
            return None
        efforts, default = await self._model_efforts()
        if self.codex_config.get("persistent") and "persistent" in efforts:
            return "persistent"
        if self.effort:
            return self.effort
        if self._thread_effort == "persistent":
            return default if default and default != "persistent" else "medium"
        return None

    async def _model_efforts(self) -> tuple[list[str], str | None]:
        """The current model's efforts and default effort, from this session's
        own app-server catalog (read once; a failure retries next turn)."""
        if self._catalog is None and self._client is not None:
            try:
                resp = await self._client.models(include_hidden=True)
                raw = getattr(resp, "data", None)
                if raw is None:
                    raw = getattr(resp, "models", None) or []
                catalog: dict[str, Any] = {}
                for m in raw:
                    mid = getattr(m, "id", None) or getattr(m, "model", None)
                    if not isinstance(mid, str):
                        continue
                    efforts = [_enum_val(getattr(e, "reasoning_effort", e))
                               for e in (getattr(m, "supported_reasoning_efforts", None) or [])]
                    catalog[mid] = ([e for e in efforts if isinstance(e, str)],
                                    _enum_val(getattr(m, "default_reasoning_effort", None)))
                    if getattr(m, "is_default", False):
                        catalog.setdefault("", mid)
                self._catalog = catalog
            except Exception:
                return [], None
        catalog = self._catalog or {}
        model = self.model or self._effective_model or catalog.get("")
        found = catalog.get(model) if isinstance(model, str) else None
        if not isinstance(found, tuple):
            self._catalog = None    # a model newer than our read: read again next turn
            return [], None
        return found

    def to_info(self) -> dict[str, Any]:
        return {
            "kind": "codex",
            "session_id": self.session_id,
            "claude_session_id": None if getattr(self, "_thread_unmaterialized", False) else self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": getattr(self, "handle", None),
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode,
            "status": self.status,
            "model": self.model,
            "fallback_model": None,
            "effort": self.effort,
            "provider_config": public_config(self._persisted_codex_config()),
            "codex_config": public_config(self._persisted_codex_config()),
        }

    def to_persist(self) -> dict[str, Any]:
        persist_status = self.status
        if persist_status in ("starting", "thinking"):
            persist_status = "active"
        return {
            "kind": "codex",
            "session_id": self.session_id,
            "claude_session_id": None if getattr(self, "_thread_unmaterialized", False) else self.claude_session_id,
            "cwd": self.cwd,
            "name": self.name,
            "handle": getattr(self, "handle", None),
            "parent_session_id": getattr(self, "parent_session_id", None),
            "parent_handle": getattr(self, "parent_handle", None),
            "permission_mode": self.permission_mode,
            "status": persist_status,
            "model": self.model,
            "fallback_model": None,
            "effort": self.effort,
            "provider_config": self._persisted_codex_config(),
            # Compatibility with state.json written/read by agent <0.66.
            "codex_config": self._persisted_codex_config(),
        }

    # ── Internals ────────────────────────────────────────────────────────────
    def _emit(self, event: str, **fields: Any) -> None:
        msg = {"event": event, "session_id": self.session_id}
        msg.update(fields)
        self._tag_account(msg)
        tag_peer_event(msg, self)
        try:
            self._emit_to_server(redact(msg, endpoint_of(self.codex_config)))
        except Exception:
            traceback.print_exc(file=sys.stderr)

    def _tag_account(self, msg: dict[str, Any]) -> None:
        """Stamp account limits with their profile on EVERY emit path
        (`_emit` AND `_wire_event`), §14.58."""
        if msg.get("event") != "codex_signal" or msg.get("kind") != "account_limits":
            return
        profile = self.codex_config.get("accountProfile", "default")
        if getattr(self, "_account_key", None) is None:
            self._account_key = cached_account_key("codex", profile)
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

    def _format_err(self, label: str, e: Exception) -> str:
        parts = [f"{label}: {type(e).__name__}: {e}"]
        stderr = "\n".join(self._codex_stderr_lines[-40:]).strip()
        if stderr:
            parts.append("--- codex stderr ---\n" + stderr[-3000:])
        parts.append("--- traceback ---\n" + traceback.format_exc())
        return "\n".join(parts)

    def _record_materialized_thread(self) -> None:
        self._thread_unmaterialized = False
        if getattr(self, "claude_session_id", None) and not getattr(self, "_session_id_emitted", False):
            self._emit("session_id", claude_session_id=self.claude_session_id)
            self._session_id_emitted = True

    def _begin_turn(self) -> None:
        self._record_materialized_thread()
        if self.status == "thinking":
            return
        previous = getattr(self, "_last_thread_usage", None)
        total = previous.get("total") if isinstance(previous, dict) else None
        self._sdk_output_base = _sdk_counter(total.get("output_tokens")) if isinstance(total, dict) else None
        self.status = "thinking"
        self._emit("status", status="thinking")

    def _end_turn(self) -> None:
        if self.status != "thinking":
            return
        self.status = "active"
        self._emit("status", status="active")

    def _turn_overrides(self) -> dict[str, Any]:
        sandbox, approval = _mode_to_sandbox_approval(self.permission_mode)
        kw: dict[str, Any] = {"sandbox": sandbox, "approval_mode": approval}
        if self.model:
            kw["model"] = self.model
        eff = _coerce_effort(self.effort) if not endpoint_of(self.codex_config) else None
        if eff is not None:
            kw["effort"] = eff
        for key in ("output_schema", "personality", "summary"):
            value = self.codex_config.get(key)
            if value is not None:
                kw[key] = value
        tier = self._service_tier_wire()
        if tier is not None:
            kw["service_tier"] = tier
        return kw

    def _service_tier_wire(self) -> str | None:
        """The tier to send; None inherits. The CLI omits (standard speed) a
        tier the model does not advertise. An override persists on the thread,
        so going back to inherit must say `default` while the thread holds one."""
        if endpoint_of(self.codex_config):
            return None
        tier = self.codex_config.get("service_tier")
        if tier is None and getattr(self, "_thread_service_tier", None) not in (None, "default"):
            return "default"
        return tier

    def _persisted_codex_config(self) -> dict[str, Any]:
        return {
            "accountProfile": self.codex_config.get("accountProfile", "default"),
            "customEndpoint": endpoint_of(self.codex_config),
            "configOverrides": self.codex_config.get("config_overrides", []),
            "outputSchema": self.codex_config.get("output_schema"),
            "baseInstructions": self.codex_config.get("base_instructions"),
            "developerInstructions": self.codex_config.get("developer_instructions"),
            "summary": self.codex_config.get("summary"),
            "personality": self.codex_config.get("personality"),
            "serviceTier": self.codex_config.get("service_tier"),
            "persistent": bool(self.codex_config.get("persistent")),
            "ephemeral": self.codex_config.get("ephemeral", False),
            "modelProvider": self._model_provider(),
            "env": self.codex_config.get("env", {}),
            "codexBin": self.codex_config.get("codex_bin"),
            "approvalsReviewer": "user" if endpoint_of(self.codex_config) else self.codex_config.get("approvals_reviewer", "auto_review"),
            "permissionProfile": self.codex_config.get("permission_profile"),
        }

    # ── Translate Codex notifications → Charon events ─────────────────────────
    async def _translate_and_emit(self, payload: Any) -> None:
        events = self._translate(payload)
        # Discover background PTYs BEFORE the translated stop reaches the hub.
        # Otherwise the hub briefly (and observably) declares the session done,
        # sends its completion notification and may pass the fleet quiet gate.
        if type(payload).__name__ == "TurnCompletedNotification":
            await self._sync_background_terminals()
            # Likewise a sub-agent that ended unannounced: the stop's peer
            # request must not wait for it (§14.93).
            await self._sync_subagents()
        for event in events:
            self._emit_to_server(self._wire_event(event))

    # ── Live text preview ────────────────────────────────────────────────────
    # An agentMessage's deltas are `assistant_preview` frames (transient, as
    # Claude's); its `item/completed` writes the durable `assistant_text`. So
    # a message Codex abandons mid-stream (a retry inside the turn) never
    # reaches a row, and the next one's preview replaces it.

    def _pv_reset(self) -> None:
        self._pv_item: str | None = None
        self._pv_sent_u16 = 0   # UTF-16 units sent: the wire offset
        self._pv_text: list[str] = []

    def _pv_retract(self, out: list[dict[str, Any]]) -> None:
        if getattr(self, "_pv_sent_u16", 0):
            out.append({"event": "assistant_preview", "clear": True})
        self._pv_reset()

    def _pv_keep(self) -> None:
        """A steer was read while an answer streams. Codex may never complete
        that item: what it wrote is an answer the user read, not a retry's
        fragment, so it is written now, before the steer. Its completion, if
        it comes, adds only the rest (`_pv_rest`)."""
        item, text = getattr(self, "_pv_item", None), "".join(getattr(self, "_pv_text", None) or [])
        if item is None or not text:
            return
        kept = getattr(self, "_pv_kept", None)
        if kept is None or len(kept) > 100:
            kept = self._pv_kept = {}
        kept[item] = kept.get(item, "") + text
        self._pv_reset()
        self._emit("assistant_text", delta=text, uuid=getattr(self, "_completed_turn_id", None))

    def _pv_rest(self, item_id: str, text: str) -> str:
        """An answer's text minus what `_pv_keep` already wrote of it."""
        kept = (getattr(self, "_pv_kept", None) or {}).pop(item_id, "")
        return text[len(kept):] if kept and text.startswith(kept) else text

    def _pv_settle(self, turn: Any, out: list[dict[str, Any]]) -> None:
        """Turn end with a preview open (its item never completed): the text
        the turn lists for it is the answer, else it was abandoned."""
        if getattr(self, "_pv_item", None) is None:
            return
        for wrapper in getattr(turn, "items", None) or []:
            item = getattr(wrapper, "root", wrapper)
            if getattr(item, "id", None) == self._pv_item and type(item).__name__ == "AgentMessageThreadItem":
                text = self._pv_rest(self._pv_item, getattr(item, "text", "") or "")
                if text:
                    self._pv_reset()
                    out.append({"event": "assistant_text", "delta": text, "uuid": getattr(turn, "id", None)})
                    return
        self._pv_retract(out)

    def _translate(self, payload: Any) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        try:
            pt = type(payload).__name__

            if pt == "AgentMessageDeltaNotification":
                delta = getattr(payload, "delta", "") or ""
                item_id = getattr(payload, "item_id", "") or ""
                if item_id in getattr(self, "_async_question_items", set()):
                    return out
                if delta:
                    if item_id:
                        self._streamed_items.add(item_id)
                    # Live text is a PREVIEW; the item's completion writes it.
                    # Another message starting before this one completed means
                    # Codex retried a broken stream inside the turn (≥0.178:
                    # no item/completed, no error): its fragment is retracted.
                    open_item = getattr(self, "_pv_item", None)
                    if open_item is not None and item_id and item_id != open_item:
                        self._pv_retract(out)
                        open_item = None
                    if open_item is None:
                        self._pv_item, self._pv_text = item_id, []
                    self._pv_text.append(delta)
                    sent = getattr(self, "_pv_sent_u16", 0)
                    out.append({"event": "assistant_preview", "offset": sent, "delta": delta})
                    self._pv_sent_u16 = sent + len(delta.encode("utf-16-le")) // 2

            elif pt in ("ReasoningTextDeltaNotification", "ReasoningSummaryTextDeltaNotification"):
                delta = getattr(payload, "delta", "") or ""
                item_id = getattr(payload, "item_id", "") or ""
                if delta:
                    if item_id:
                        self._streamed_items.add(item_id)
                    out.append({"event": "thinking", "text": delta})

            elif pt in ("CommandExecutionOutputDeltaNotification", "CommandExecOutputDeltaNotification"):
                delta = getattr(payload, "delta", "") or ""
                item_id = getattr(payload, "item_id", "") or ""
                if delta and item_id:
                    out.append({"event": "tool_progress", "tool_use_id": item_id, "delta": delta})

            elif pt == "FileChangePatchUpdatedNotification":
                item_id = getattr(payload, "item_id", "") or ""
                for change in (getattr(payload, "changes", None) or []):
                    path = self._path_str(getattr(change, "path", None)) or ""
                    diff = getattr(change, "diff", "") or ""
                    if path and diff:
                        out.append({
                            "event": "edit_progress", "tool_use_id": item_id,
                            "file_path": path, "diff": diff[:256 * 1024],
                            "size": len(diff), "truncated": len(diff) > 256 * 1024,
                        })

            elif pt == "TurnDiffUpdatedNotification":
                diff = getattr(payload, "diff", "") or ""
                turn_id = getattr(payload, "turn_id", "") or "turn"
                for path, patch in self._split_turn_diff(diff):
                    out.append({
                        "event": "edit_progress", "tool_use_id": f"codex-turn-{turn_id}",
                        "file_path": path, "diff": patch[:256 * 1024],
                        "size": len(patch), "truncated": len(patch) > 256 * 1024,
                    })

            elif pt == "PlanDeltaNotification":
                item_id = getattr(payload, "item_id", "") or "plan"
                turn_id = getattr(payload, "turn_id", "") or item_id
                delta = getattr(payload, "delta", "") or ""
                if delta:
                    text = self._plan_deltas.get(item_id, "") + delta
                    self._plan_deltas[item_id] = text[-128 * 1024:]
                    out.append({
                        "event": "plan_progress", "id": f"turn-{turn_id}",
                        "text": self._plan_deltas[item_id],
                    })

            elif pt == "TurnPlanUpdatedNotification":
                turn_id = getattr(payload, "turn_id", "") or "plan"
                steps = []
                for step in (getattr(payload, "plan", None) or []):
                    steps.append({
                        "step": str(getattr(step, "step", "") or ""),
                        "status": str(_enum_val(getattr(step, "status", "pending"))),
                    })
                out.append({
                    "event": "plan_update", "id": f"turn-{turn_id}",
                    "explanation": getattr(payload, "explanation", None),
                    "steps": steps,
                })

            elif pt == "ItemStartedNotification":
                self._on_item(getattr(payload, "item", None), phase="started", out=out)

            elif pt == "ItemCompletedNotification":
                self._completed_turn_id = getattr(payload, "turn_id", None)
                self._on_item(getattr(payload, "item", None), phase="completed", out=out)

            elif pt == "ThreadTokenUsageUpdatedNotification":
                tu = getattr(payload, "token_usage", None)
                self._last_thread_usage = self._json_safe(tu)
                u = self._usage_from(tu)
                if u is not None:
                    total = _sdk_counter(getattr(getattr(tu, "total", None), "output_tokens", None))
                    base = getattr(self, "_sdk_output_base", None)
                    if base is None and total is not None:
                        # The first turn-scoped update's `last` is the first
                        # completed request. `total` also includes old turns.
                        last = _sdk_counter(getattr(getattr(tu, "last", None), "output_tokens", None))
                        if last is not None and total >= last:
                            base = self._sdk_output_base = total - last
                    u["_sdk_output_tokens"] = total - base if total is not None and base is not None and total >= base else None
                    self._last_usage = u
                    self._count_cache_request(tu)
                    out.append({"event": "usage", **u})

            elif pt == "ThreadStatusChangedNotification":
                status = self._json_safe(getattr(payload, "status", None))
                root = status.get("root", status) if isinstance(status, dict) else status
                status_type = root.get("type", "unknown") if isinstance(root, dict) else str(root)
                self._thread_status = root if isinstance(root, dict) else {"type": status_type}
                out.append({
                    "event": "codex_signal", "kind": "thread_status",
                    "id": getattr(payload, "thread_id", None) or "thread",
                    "status": status_type, "detail": root,
                })

            elif pt == "AccountRateLimitsUpdatedNotification":
                snap = getattr(payload, "rate_limits", None)
                out.append({
                    "event": "codex_signal", "kind": "account_limits",
                    "id": "account", "status": "updated",
                    "detail": self._json_safe(snap),
                })

            elif pt == "McpServerStatusUpdatedNotification":
                status = _enum_val(getattr(payload, "status", "updated"))
                name = getattr(payload, "name", None) or "mcp"
                startup_cache = getattr(self, "_mcp_startup", None)
                if startup_cache is None:
                    startup_cache = self._mcp_startup = {}
                startup_cache[str(name)] = {
                    "status": str(status),
                    "error": getattr(payload, "error", None) or self._stringify(
                        self._json_safe(getattr(payload, "failure_reason", None))
                    ),
                }
                out.append({
                    "event": "codex_signal", "kind": "mcp_status",
                    "id": name,
                    "status": str(status),
                    "detail": {
                        "name": getattr(payload, "name", None),
                        "error": getattr(payload, "error", None),
                        "failureReason": self._json_safe(
                            getattr(payload, "failure_reason", None)
                        ),
                    },
                })

            elif pt == "McpServerOauthLoginCompletedNotification":
                name = getattr(payload, "name", None) or "mcp"
                success = bool(getattr(payload, "success", False))
                out.append({
                    "event": "codex_signal", "kind": "mcp_oauth",
                    "id": name, "status": "connected" if success else "failed",
                    "detail": {
                        "name": name, "success": success,
                        "error": getattr(payload, "error", None),
                    },
                })

            elif pt == "SkillsChangedNotification":
                out.append({
                    "event": "codex_signal", "kind": "skills",
                    "id": "skills", "status": "changed",
                })

            elif pt == "FsChangedNotification":
                out.append({
                    "event": "codex_signal", "kind": "filesystem",
                    "id": getattr(payload, "watch_id", None) or "fs",
                    "status": "changed",
                    "detail": {
                        "paths": self._json_safe(getattr(payload, "changed_paths", None) or []),
                    },
                })

            elif pt == "ContextCompactedNotification":
                out.append({"event": "compaction", "trigger": "auto"})

            elif pt in _NOTICE_KINDS:
                notice = self._provider_notice(pt, payload)
                if notice is not None:
                    out.append(notice)

            elif pt == "ThreadSettingsUpdatedNotification":
                # The settings the thread now RUNS with: after a resume they
                # can differ from what was asked (Codex restores its own).
                # The model is what labels the bubbles that follow.
                model = getattr(getattr(payload, "thread_settings", None), "model", None)
                if isinstance(model, str) and model and model != self._effective_model:
                    self._effective_model = model
                    out.append({"event": "effective_model", "model": model})

            elif pt == "ModelReroutedNotification":
                model = getattr(payload, "to_model", None)
                if isinstance(model, str) and model:
                    self._effective_model = model
                    ev: dict[str, Any] = {"event": "effective_model", "model": model}
                    asked = getattr(payload, "from_model", None)
                    if isinstance(asked, str) and asked and asked != model:
                        why = self._json_safe(getattr(payload, "reason", None))
                        ev["instead_of"] = asked
                        ev["why"] = "safeguards: cyber" if "cyber" in str(why).lower() else "rerouted"
                    out.append(ev)

            elif pt in ("ModelVerificationNotification", "ModelSafetyBufferingUpdatedNotification"):
                out.append({
                    "event": "tool_activity", "kind": "model",
                    "id": getattr(payload, "turn_id", None) or "model",
                    "status": "updated", "detail": self._json_safe(payload),
                })

            elif pt == "ItemGuardianApprovalReviewStartedNotification":
                rid = getattr(payload, "review_id", None) or "guardian"
                out.append({
                    "event": "tool_use", "id": rid, "name": "auto_review",
                    "input": {"action": self._json_safe(getattr(payload, "action", None))},
                })

            elif pt == "ItemGuardianApprovalReviewCompletedNotification":
                rid = getattr(payload, "review_id", None) or "guardian"
                review = getattr(payload, "review", None)
                out.append({
                    "event": "tool_result", "tool_use_id": rid,
                    "content": self._stringify(self._json_safe(review)),
                    "is_error": str(_enum_val(getattr(review, "status", ""))) in ("denied", "failed"),
                })
                status = str(_enum_val(getattr(review, "status", "")))
                if status == "denied":
                    self._guardian_denials.append({
                        "review_id": str(rid),
                        "action": self._json_safe(getattr(payload, "action", None)),
                        "rationale": getattr(review, "rationale", None),
                        "risk_level": _enum_val(getattr(review, "risk_level", None)),
                        "event": self._json_safe(payload),
                    })
                    self._guardian_denials = self._guardian_denials[-10:]

            elif pt == "GuardianWarningNotification":
                out.append({"event": "thinking", "text": f"Auto-review: {getattr(payload, 'message', '')}"})

            elif pt == "HookStartedNotification":
                run = getattr(payload, "run", None)
                rid = getattr(run, "id", None) or "hook"
                out.append({
                    "event": "tool_use", "id": rid, "name": "codex_hook",
                    "input": self._json_safe(run),
                })

            elif pt == "HookCompletedNotification":
                run = getattr(payload, "run", None)
                rid = getattr(run, "id", None) or "hook"
                status = str(_enum_val(getattr(run, "status", "")))
                out.append({
                    "event": "tool_result", "tool_use_id": rid,
                    "content": self._stringify(self._json_safe(run)),
                    "is_error": status in ("failed", "error"),
                })

            elif pt == "McpToolCallProgressNotification":
                item_id = getattr(payload, "item_id", "") or ""
                message = getattr(payload, "message", "") or ""
                if item_id and message:
                    out.append({"event": "tool_progress", "tool_use_id": item_id, "delta": message + "\n"})

            elif pt == "TerminalInteractionNotification":
                item_id = getattr(payload, "item_id", "") or ""
                stdin = getattr(payload, "stdin", "") or ""
                if item_id and stdin:
                    out.append({"event": "tool_progress", "tool_use_id": item_id, "delta": stdin})

            elif pt == "ThreadGoalUpdatedNotification":
                out.append({"event": "goal", "goal": codex_goal_wire(getattr(payload, "goal", None))})

            elif pt == "ThreadGoalClearedNotification":
                out.append({"event": "goal", "goal": None})

            elif pt == "TurnCompletedNotification":
                turn = getattr(payload, "turn", None)
                status = getattr(turn, "status", None)
                status = getattr(status, "value", status)
                self._pv_settle(turn, out)
                if isinstance(getattr(turn, "id", None), str):
                    self._last_turn_id = turn.id
                # Final usage
                final = dict(self._last_usage or {"output_tokens": 0, "input_tokens": 0})
                final["final"] = True
                if getattr(self, "_endpoint_proxy", None) is not None:
                    final["endpoint_accounted"] = True
                dm = getattr(turn, "duration_ms", None)
                if isinstance(dm, (int, float)):
                    final["duration_ms"] = int(dm)
                turn_cache = prompt_cache.payload(getattr(self, "_turn_cache", None) or {})
                if turn_cache:
                    final["turn_cache"] = turn_cache
                out.append({"event": "usage", **final})
                if str(status) == "failed":
                    err = getattr(turn, "error", None)
                    msg = getattr(err, "message", None) or (
                        err if isinstance(err, str) else "turn failed"
                    )
                    out.append({"event": "error", "msg": str(msg)})
                subtype = "interrupted" if str(status) == "interrupted" else (
                    "error" if str(status) == "failed" else "")
                out.append({"event": "stop", "subtype": subtype,
                            "inputs": self._close_turn_inputs(interrupted=subtype == "interrupted")})

            elif pt == "ErrorNotification":
                err = getattr(payload, "error", None)
                will_retry = bool(getattr(payload, "will_retry", False))
                msg = getattr(err, "message", None) or (err if isinstance(err, str) else str(err))
                # `will_retry=False` means app-server will not retry THIS
                # request; it does not mean the resident session is dead.
                # TurnCompleted supplies subtype=error and the hub then offers
                # Continue. Reserve fatal=True for init/client failures that
                # are followed by status=error. `will_retry=True` ("Reconnecting...
                # n/5") is progress, not a failure: `retrying` lets the hub
                # retire it once the stream resumes.
                ev_out: dict[str, Any] = {"event": "error", "msg": str(msg), "fatal": False}
                if will_retry:
                    ev_out["retrying"] = True
                out.append(ev_out)

            elif pt not in (
                "TurnStartedNotification", "ReasoningSummaryPartAddedNotification",
                "ThreadStartedNotification", "TurnModerationMetadataNotification",
                # Charon names its threads (`set_name`): this is our own echo.
                "ThreadNameUpdatedNotification",
            ):
                # SDK upgrades must not silently black-hole newly introduced
                # notification classes. Keep the wire quiet, but leave an
                # actionable breadcrumb in the daemon log.
                print(f"codex: unhandled notification {pt}", file=sys.stderr)
        except Exception as e:
            out.append({"event": "error", "msg": f"translate: {type(e).__name__}: {e}"})
        return out

    def _provider_notice(self, pt: str, payload: Any) -> dict[str, Any] | None:
        """A Codex warning addressed to the user ⇒ one `provider_notice`
        per distinct (kind, summary) for this session object; the hub keeps
        one row per summary across restarts."""
        summary = getattr(payload, "summary", None) or getattr(payload, "message", None)
        if not isinstance(summary, str) or not summary.strip():
            return None
        kind = _NOTICE_KINDS[pt]
        summary = summary.strip()[:500]
        # Codex knows only its own models: on a custom endpoint, "no metadata
        # for this model" is the expected state, not something to act on.
        if endpoint_of(self.codex_config) and _UNKNOWN_MODEL_NOTICE.match(summary):
            return None
        if (kind, summary) in self._notices_sent:
            return None
        self._notices_sent.add((kind, summary))
        notice: dict[str, Any] = {
            "event": "provider_notice", "provider": "codex", "kind": kind, "summary": summary,
        }
        parts = [getattr(payload, "details", None), getattr(payload, "path", None)]
        details = "\n".join(p.strip() for p in parts if isinstance(p, str) and p.strip())
        if details:
            notice["details"] = details[:2000]
        return notice

    @staticmethod
    def _split_turn_diff(diff: str) -> list[tuple[str, str]]:
        """Split a cumulative git-style turn diff into per-file patches."""
        if not diff:
            return []
        starts = list(re.finditer(r"(?m)^diff --git a/(.+?) b/(.+?)$", diff))
        if not starts:
            return []
        out: list[tuple[str, str]] = []
        for i, match in enumerate(starts):
            end = starts[i + 1].start() if i + 1 < len(starts) else len(diff)
            out.append((match.group(2), diff[match.start():end].rstrip()))
        return out

    def _on_item(self, item_wrapper: Any, *, phase: str, out: list[dict[str, Any]]) -> None:
        """Handle ItemStarted/ItemCompleted. `item_wrapper` is a ThreadItem
        RootModel; the concrete item is `.root`."""
        if item_wrapper is None:
            return
        item = getattr(item_wrapper, "root", item_wrapper)
        it = type(item).__name__
        item_id = getattr(item, "id", "") or ""

        if it == "CommandExecutionThreadItem":
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": "shell",
                    "input": {"command": self._json_safe(getattr(item, "command", "")),
                              "cwd": self._path_str(getattr(item, "cwd", None))},
                })
            else:
                exit_code = getattr(item, "exit_code", None)
                status = str(getattr(getattr(item, "status", None), "value",
                                     getattr(item, "status", "")))
                is_error = status in ("failed", "declined") or (
                    isinstance(exit_code, int) and exit_code != 0)
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": getattr(item, "aggregated_output", "") or "",
                    "is_error": bool(is_error),
                })

        elif it == "FileChangeThreadItem":
            changes = getattr(item, "changes", None) or []
            if phase == "started":
                paths = [self._path_str(getattr(c, "path", "")) for c in changes]
                out.append({
                    "event": "tool_use", "id": item_id, "name": "apply_patch",
                    "input": {"paths": paths},
                })
            else:
                status = str(getattr(getattr(item, "status", None), "value",
                                     getattr(item, "status", "")))
                # Combined unified diff → tool_result content (always visible).
                blocks = []
                for c in changes:
                    path = self._path_str(getattr(c, "path", "")) or ""
                    kind = getattr(getattr(c, "kind", None), "root", getattr(c, "kind", ""))
                    kind = getattr(kind, "type", kind)
                    diff = getattr(c, "diff", "") or ""
                    blocks.append(f"### {kind} {path}\n{diff}")
                    # Also surface a per-file diff snapshot for the diff viewer.
                    out.append({
                        "event": "edit_snapshot", "phase": "diff",
                        "tool_use_id": item_id, "file_path": path,
                        "content": None, "diff": diff[:256 * 1024],
                        "size": len(diff), "truncated": len(diff) > 256 * 1024,
                    })
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": "\n\n".join(blocks) if blocks else "(no changes)",
                    "is_error": status == "failed",
                })

        elif it == "McpToolCallThreadItem":
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id,
                    "name": f"{getattr(item, 'server', '')}/{getattr(item, 'tool', '')}".strip("/"),
                    "input": self._json_safe(getattr(item, "arguments", {}) or {}),
                })
            else:
                err = getattr(item, "error", None)
                result = getattr(item, "result", None)
                content = ""
                if err is not None:
                    content = getattr(err, "message", None) or str(err)
                elif result is not None:
                    content = self._stringify(getattr(result, "content", result))
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": content, "is_error": err is not None,
                })

        elif it == "ImageViewThreadItem":
            # Codex's built-in `view_image` tool: it loaded a local image into
            # the conversation and can now actually SEE it.
            #
            # This is the whole Codex half of the file-attachment feature (a
            # dropped screenshot is uploaded to <cwd>/.charon-uploads/ and its
            # path written into the prompt; Codex picks it up with this tool —
            # Claude's equivalent is `Read`). Without this branch the item fell
            # through to the ignore bucket, so the model would answer *about* an
            # image with nothing in the transcript showing it had ever looked —
            # indistinguishable from a hallucination, and the ToolPanel stayed
            # empty. Verified live: with the tool, Codex transcribes the image
            # exactly; when it instead shells out to `tesseract` (its fallback
            # when the path is wrong) it gets the text subtly WRONG, so telling
            # the two apart in the UI genuinely matters.
            #
            # `path` is a pydantic RootModel — coerce through _path_str, never
            # emit it raw (§14.59: emit only JSON-native data).
            path = self._path_str(getattr(item, "path", None))
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": "view_image",
                    "input": {"path": path},
                })
            else:
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": path or "(image loaded)", "is_error": False,
                })

        elif it == "WebSearchThreadItem":
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": "web_search",
                    "input": {"query": getattr(item, "query", "")},
                })
            else:
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": str(getattr(item, "query", "") or ""), "is_error": False,
                })

        elif it == "AgentMessageThreadItem":
            # Async questions are agentMessage items, not blocking server
            # requests. Preserve their form instead of emitting its text copy.
            questions = getattr(item, "questions", None) or []
            if questions:
                if not hasattr(self, "_async_question_items"):
                    self._async_question_items = set()
                self._async_question_items.add(item_id)
                if phase == "completed":
                    normalized = []
                    for q in questions:
                        title = q.get("title") if isinstance(q, dict) else getattr(q, "title", None)
                        options = q.get("options") if isinstance(q, dict) else getattr(q, "options", None)
                        if isinstance(title, str) and title.strip():
                            normalized.append({
                                "question": title, "multiSelect": False,
                                "options": [{"label": opt} for opt in (options or []) if isinstance(opt, str)],
                            })
                    if normalized:
                        out.append({"event": "user_question", "id": item_id,
                                    "delivery": "async", "questions": normalized})
                return
            # The completed item is the answer: its whole text is written once
            # (its deltas were only a preview, which this replaces). A preview
            # of ANOTHER item still open was abandoned: retract it first.
            if phase == "completed":
                if getattr(self, "_pv_item", None) not in (None, item_id):
                    self._pv_retract(out)
                self._pv_reset()
                text = self._pv_rest(item_id, getattr(item, "text", "") or "")
                if text:
                    out.append({"event": "assistant_text", "delta": text,
                                "uuid": getattr(self, "_completed_turn_id", None)})

        elif it == "ReasoningThreadItem":
            if phase == "completed" and item_id not in self._streamed_items:
                content = getattr(item, "content", None)
                text = self._stringify(content)
                if text:
                    out.append({"event": "thinking", "text": text})

        elif it == "SubAgentActivityThreadItem":
            kind = str(getattr(getattr(item, "kind", None), "value",
                               getattr(item, "kind", "")))
            task_id = getattr(item, "agent_thread_id", None) or item_id
            ev: dict[str, Any] = {
                "event": "bg_task", "kind": "updated", "task_id": task_id,
                "description": getattr(item, "agent_path", None) or "sub-agent",
                "task_type": "codex_subagent",
            }
            since = codex_subagent_lifecycle.item_time(item) or time.time()
            open_, known = self._subagent_ledger()
            if kind == "started":
                ev["kind"] = "started"
                self._subagent_opened(task_id, since)
                self._remember_subagent_run(task_id, item)
            elif kind in ("completed", "interrupted"):
                # Its end, said once per item phase: the task's terminal word.
                ev.update(kind="finished", terminal=True,
                          status="completed" if kind == "completed" else "killed")
                open_.pop(task_id, None)
                known.add(task_id)
            elif kind == "interacted" and task_id in known and task_id not in open_:
                # A message to a sub-agent that had ended: it works again.
                ev.update(status="running", terminal=False)
                self._subagent_opened(task_id, since)
            out.append(ev)

        elif it == "PlanThreadItem":
            # A free-form plan message; surface as assistant text on completion.
            if phase == "completed":
                text = getattr(item, "text", "") or ""
                if text:
                    out.append({"event": "assistant_text", "delta": text})

        elif it == "UserMessageThreadItem":
            # Live user input is already durably written by the hub before
            # send_input. Keep the item understood (and available to thread
            # readers/importers) without echoing a duplicate chat bubble —
            # but a steered input's item says Codex has read it.
            if self._active_turn is not None:
                self._note_user_item(item)
            return

        elif it == "DynamicToolCallThreadItem":
            name = str(getattr(item, "tool", "dynamic_tool") or "dynamic_tool")
            namespace = getattr(item, "namespace", None)
            if namespace:
                name = f"{namespace}/{name}"
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": name,
                    "input": self._json_safe(getattr(item, "arguments", None)),
                })
            else:
                success = getattr(item, "success", None)
                content = self._stringify(self._json_safe(
                    getattr(item, "content_items", None) or []
                ))
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": content, "is_error": success is False,
                })

        elif it == "CollabAgentToolCallThreadItem":
            tool = str(_enum_val(getattr(item, "tool", "collab_agent")))
            receivers = list(getattr(item, "receiver_thread_ids", None) or [])
            states = self._json_safe(getattr(item, "agents_states", None) or {})
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": f"agents/{tool}",
                    "input": {
                        "sender": getattr(item, "sender_thread_id", None),
                        "receivers": receivers, "prompt": getattr(item, "prompt", None),
                        "model": getattr(item, "model", None),
                    },
                })
                for receiver in receivers:
                    out.append({
                        "event": "bg_task", "kind": "started", "task_id": receiver,
                        "description": f"Codex agent {receiver}", "tool_use_id": item_id,
                        "task_type": "codex_collab",
                    })
            else:
                status = str(_enum_val(getattr(item, "status", "")))
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": self._stringify(states),
                    "is_error": status in ("failed", "error", "cancelled"),
                })
                for receiver in receivers:
                    state = states.get(receiver, {}) if isinstance(states, dict) else {}
                    out.append({
                        "event": "bg_task", "kind": "finished", "task_id": receiver,
                        "description": f"Codex agent {receiver}",
                        "status": str(state.get("status", status)) if isinstance(state, dict) else status,
                        "summary": str(state.get("message", "")) if isinstance(state, dict) else "",
                        "task_type": "codex_collab", "terminal": True,
                    })

        elif it == "ImageGenerationThreadItem":
            if phase == "started":
                out.append({
                    "event": "tool_use", "id": item_id, "name": "image_generation",
                    "input": {"prompt": getattr(item, "revised_prompt", None)},
                })
            else:
                path = self._path_str(getattr(item, "saved_path", None))
                result = getattr(item, "result", "") or ""
                out.append({
                    "event": "tool_result", "tool_use_id": item_id,
                    "content": path or str(result),
                    "is_error": str(getattr(item, "status", "")) in ("failed", "error"),
                })

        elif it in ("EnteredReviewModeThreadItem", "ExitedReviewModeThreadItem"):
            if phase == "completed":
                entered = it == "EnteredReviewModeThreadItem"
                out.append({
                    "event": "tool_activity", "kind": "review",
                    "id": item_id or "review", "status": "entered" if entered else "exited",
                    "detail": {"review": getattr(item, "review", "")},
                })

        elif it == "SleepThreadItem":
            if phase == "completed":
                duration = int(getattr(item, "duration_ms", 0) or 0)
                out.append({
                    "event": "tool_activity", "kind": "sleep", "id": item_id or "sleep",
                    "status": "completed", "detail": {"duration_ms": duration},
                })

        elif it == "HookPromptThreadItem":
            if phase == "completed":
                fragments = getattr(item, "fragments", None) or []
                text = "\n".join(
                    str(getattr(fragment, "text", "") or "") for fragment in fragments
                    if getattr(fragment, "text", None)
                )
                out.append({
                    "event": "tool_activity", "kind": "hook_prompt",
                    "id": item_id or "hook-prompt", "status": "injected",
                    "detail": {"text": text},
                })

        elif phase == "completed":
            print(f"codex: unhandled thread item {it}", file=sys.stderr)

    @staticmethod
    def _path_str(v: Any) -> str | None:
        """Codex path fields (cwd, change.path) are pydantic RootModel wrappers
        (e.g. LegacyAppPathString) — unwrap to a plain string."""
        if v is None:
            return None
        root = getattr(v, "root", None)
        if root is not None and not isinstance(root, (str, int, float, bool)):
            root = getattr(root, "root", root)
        return str(root if root is not None else v)

    @staticmethod
    def _json_safe(v: Any) -> Any:
        """Coerce a value to JSON-native types (pydantic models → dict, enums →
        value) so it can go into the durable event log."""
        if v is None or isinstance(v, (str, int, float, bool)):
            return v
        dump = getattr(v, "model_dump", None)
        if callable(dump):
            try:
                return dump(mode="json")
            except Exception:
                try:
                    return dump()
                except Exception:
                    return str(v)
        if isinstance(v, dict):
            return {str(k): CodexSession._json_safe(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [CodexSession._json_safe(x) for x in v]
        return getattr(v, "value", str(v))

    @staticmethod
    def _stringify(v: Any) -> str:
        if v is None:
            return ""
        if isinstance(v, str):
            return v
        if isinstance(v, list):
            parts = []
            for b in v:
                t = getattr(b, "text", None)
                if isinstance(t, str):
                    parts.append(t)
                elif isinstance(b, dict):
                    parts.append(b.get("text", json.dumps(b, default=str)))
                else:
                    parts.append(str(b))
            return "".join(parts)
        try:
            return json.dumps(v, default=str)
        except Exception:
            return str(v)

    def _count_cache_request(self, tu: Any) -> None:
        """Fold one model request (`last`) into the turn's cache counters
        (prompt_cache.py). OpenAI's `input_tokens` INCLUDES the cached part.
        A repeated notification (same thread `total`) is the same request."""
        last = getattr(tu, "last", None)
        turn_cache = getattr(self, "_turn_cache", None)
        if last is None or turn_cache is None:
            return
        total = getattr(tu, "total", None)
        key = (getattr(total, "input_tokens", None), getattr(total, "output_tokens", None))
        if key[0] is not None and key == getattr(self, "_cache_total_key", None):
            return
        self._cache_total_key = key
        inp = int(getattr(last, "input_tokens", 0) or 0)
        cached = int(getattr(last, "cached_input_tokens", 0) or 0)
        written = int(getattr(last, "cache_write_input_tokens", 0) or 0)
        # OpenAI caches the prompt implicitly up to its end: whatever was not
        # read from the cache is written to it (the field is reported as 0).
        if written <= 0:
            written = max(0, inp - cached)
        prompt_cache.count_request(
            turn_cache, read=cached, write=written,
            uncached=max(0, inp - cached - written),
            output=getattr(last, "output_tokens", 0),
        )

    @staticmethod
    def _usage_from(tu: Any) -> dict[str, int] | None:
        if tu is None:
            return None
        # Prefer the current-turn breakdown (`last`); fall back to `total`.
        b = getattr(tu, "last", None) or getattr(tu, "total", None)
        if b is None:
            return None
        out_tok = getattr(b, "output_tokens", None)
        in_tok = getattr(b, "input_tokens", None)
        if out_tok is None and in_tok is None:
            return None
        u = {"output_tokens": int(out_tok or 0), "input_tokens": int(in_tok or 0)}
        cached = getattr(b, "cached_input_tokens", None)
        if isinstance(cached, (int, float)):
            u["cache_read_tokens"] = int(cached)
        return u

    # ── Main loop ────────────────────────────────────────────────────────────
    async def _consume_global_notifications(self) -> None:
        """Drain notifications that are deliberately not routed to a turn.

        AsyncTurnHandle.stream() owns turn-scoped events. The SDK router puts
        account, thread-status, MCP, skills and fs notifications in a separate
        FIFO; leaving it unread made those supported signals disappear and let
        the queue grow for the lifetime of the session. The wait holds one
        thread of the loop's pool all along (`blocking_pool`).
        """
        raw = getattr(self._client, "_client", None)
        next_notification = getattr(raw, "next_notification", None)
        if not callable(next_notification):
            print("codex: SDK has no global notification consumer", file=sys.stderr)
            return
        try:
            while True:
                note = await next_notification()
                payload = getattr(note, "payload", note)
                thread_id = getattr(payload, "thread_id", None)
                if thread_id and self.claude_session_id and thread_id != self.claude_session_id:
                    continue
                for event in self._translate(payload):
                    self._emit_to_server(self._wire_event(event))
                if type(payload).__name__ == "ThreadStatusChangedNotification":
                    status = getattr(payload, "status", None)
                    status = getattr(status, "root", status)
                    status_type = getattr(status, "type", status)
                    status_type = str(getattr(status_type, "value", status_type) or "")
                    if status_type == "active":
                        self._schedule_external_turn_probe()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            # Closing the SDK wakes the blocking FIFO with a transport error.
            # It is diagnostic only; the owning _run task decides lifecycle.
            if self._client is not None:
                print(f"codex: global notification reader stopped: {e}", file=sys.stderr)

    async def _start_fs_watch(self) -> None:
        """Watch the session cwd so app-server pushes precise invalidations.

        Charon's editor already has a stat-poll safety net; this supplies the
        immediate signal and exercises the supported fs/watch lifecycle. Old
        app-servers simply return -32601 and continue normally.
        """
        if self._client is None:
            return
        raw = getattr(self._client, "_client", None)
        request = getattr(raw, "request", None)
        if not callable(request):
            return  # lightweight test double / old SDK
        try:
            from openai_codex.generated.v2_all import FsWatchResponse
            watch_id = f"charon-{self.session_id}"
            await request(
                "fs/watch", {"watchId": watch_id, "path": self.cwd},
                response_model=FsWatchResponse,
            )
            self._fs_watch_id = watch_id
        except Exception as e:
            if getattr(e, "code", None) != -32601:
                print(f"codex: fs/watch unavailable: {e}", file=sys.stderr)

    async def _stop_fs_watch(self) -> None:
        watch_id = self._fs_watch_id
        self._fs_watch_id = None
        if not watch_id or self._client is None:
            return
        raw = getattr(self._client, "_client", None)
        request = getattr(raw, "request", None)
        if not callable(request):
            return
        try:
            from openai_codex.generated.v2_all import FsUnwatchResponse
            # Bounded: it runs in `_run`'s finally, BEFORE the client close,
            # inside stop()'s 5 s budget. The process dies right after anyway.
            await asyncio.wait_for(request(
                "fs/unwatch", {"watchId": watch_id}, response_model=FsUnwatchResponse,
            ), timeout=2.0)
        except Exception:
            pass

    async def _start_client(self) -> Any:
        """Spawn + initialize the app-server client, through the start gate.

        Retries because the ONE failure a mass resume actually produces —
        contention on the shared sqlite state runtime under ``$CODEX_HOME`` —
        is transient, and leaving it fatal means a human has to click Resume on
        every session after an agent restart. A genuinely broken box (Codex
        absent, signed out, cwd gone) just fails the same way three times.
        """
        last: Exception | None = None
        for attempt in range(1, CODEX_START_ATTEMPTS + 1):
            client = None
            try:
                async with _codex_start_gate():
                    client = AsyncCodex(self._session_sdk_config())
                    # Install before start(): app-server may issue a server
                    # request as soon as initialization completes.
                    if hasattr(client, "_client"):
                        client._client._sync._approval_handler = self._sdk_approval_handler
                        await self._initialize_sdk(client)
                        await global_codex_login(client._client, self.codex_config.get("accountProfile"))
                    return client
            except asyncio.CancelledError:
                await _close_codex_client(client)
                raise
            except Exception as e:
                last = e
                await _close_codex_client(client)
                if attempt == CODEX_START_ATTEMPTS:
                    break
                print(
                    f"codex: app-server start attempt {attempt} failed "
                    f"({type(e).__name__}: {e}) — retrying",
                    file=sys.stderr,
                )
                await asyncio.sleep(1.0 * attempt)
        raise last if last is not None else RuntimeError("Codex client start failed")

    async def _run(self) -> None:
        try:
            self._loop = asyncio.get_running_loop()
            auth = await account_status("codex", self.codex_config.get("accountProfile"))
            self._account_key = auth.get("account_key")
            # Never assigned on failure, so a superseding _run's client stays.
            client = await self._start_client()
            self._client = client
        except Exception as e:
            self.status = "error"
            self._error_msg = f"AsyncCodex init: {e}"
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
            await self._save_state()
            return

        try:
            thread = None
            resuming_known_thread = bool(self.claude_session_id)
            if self.claude_session_id:
                # ── Resuming a KNOWN thread ──────────────────────────────────
                # NEVER silently fall back to thread_start() here. The thread id
                # IS the conversation: a fresh thread gets a NEW id which then
                # overwrites self.claude_session_id below and is persisted, so a
                # single transient hiccup (app-server still booting, codex
                # logged out, cwd temporarily missing) would destroy the resume
                # handle permanently — the user keeps a session that silently
                # lost all its context, with only one `error` line as evidence.
                # Retry only typed transient transport/overload failures, then
                # fail LOUDLY and keep the id. Invalid params, auth and missing
                # threads must not incur a blind 1.5-second retry. A writer
                # lock still held is waited out (CODEX_WRITER_WAIT_S): its
                # previous owner frees it as it exits, a real orphan never.
                last_err: Exception | None = None
                attempt = 0
                writer_deadline: float | None = None
                while True:
                    try:
                        thread = await self._sdk_thread_start(client, resume=True)
                        last_err = None
                        break
                    except Exception as e:
                        last_err = e
                        thread = None
                        if _held_by_another_writer(e):
                            now = time.monotonic()
                            if writer_deadline is None:
                                writer_deadline = now + CODEX_WRITER_WAIT_S
                            if now >= writer_deadline:
                                break
                            await asyncio.sleep(CODEX_WRITER_RETRY_S)
                            continue
                        attempt += 1
                        retryable = bool(is_retryable_error(e)) or isinstance(
                            e, TransportClosedError
                        )
                        if not retryable or attempt == 3:
                            break
                        await asyncio.sleep(0.5 * (2 ** (attempt - 1)))
                if last_err is not None:
                    self.status = "error"
                    self._error_msg = (
                        f"resume of Codex thread {self.claude_session_id} failed: "
                        f"{self._format_err('resume', last_err)}"
                    )
                    self._emit("error", msg=self._error_msg, fatal=True)
                    self._emit("status", status="error")
                    self._ready_evt.set()   # unblock any waiter, else it hangs
                    return                  # _run's finally closes + persists
            if thread is None:
                thread = await self._sdk_thread_start(client, resume=False)
            self._thread = thread

            tid = getattr(thread, "id", None)
            if tid and not self._session_id_emitted:
                self.claude_session_id = tid
                if not getattr(self, "_thread_unmaterialized", False):
                    self._record_materialized_thread()
                asyncio.create_task(self._save_state())

            self.status = "active"
            self._emit("ready")
            self._emit("mode_changed", mode=self.permission_mode)
            self._emit("status", status="active")
            self._ready_evt.set()
            self._global_task = asyncio.create_task(
                self._consume_global_notifications(),
                name=f"codex-global-{self.session_id}",
            )
            # A goal/review may already own a physical turn before a RESUME.
            # A fresh thread cannot; probing it with includeTurns before its
            # first user message is invalid in app-server.
            if resuming_known_thread:
                self._schedule_external_turn_probe()
                # The thread's goal survives in app-server; report it (§14.119).
                asyncio.create_task(self._sync_goal())
            await self._start_fs_watch()

            # ── Turn loop ─────────────────────────────────────────────────────
            while True:
                msg = await self._stdin_queue.get()
                if msg is None:
                    break
                if not isinstance(msg, dict) or msg.get("type") != "user_message":
                    continue
                content = msg.get("content") or ""
                turn_input = msg.get("codex_inputs") or content
                self._active_peer_request_id = (
                    msg.get("peer_request_id")
                    if isinstance(msg.get("peer_request_id"), str) else None
                )
                self._peer_shared_turn = False
                try:
                    if await self._attach_active_external_turn():
                        turn = self._active_turn
                        if turn is None:
                            raise RuntimeError("external Codex turn vanished before steer")
                        cmid = msg.get("client_message_id")
                        entry = (cmid, _input_text(msg.get("codex_inputs"), content)) \
                            if isinstance(cmid, str) and cmid else None
                        if entry:
                            self._steered.append(entry)
                        try:
                            await self._steer(turn, turn_input, entry[0] if entry else None)
                        except Exception:
                            if entry in self._steered:
                                self._steered.remove(entry)
                            raise
                        continue
                except Exception as e:
                    # The active status can arrive just before thread/read
                    # exposes its turn. Retry the SAME input a few times; do
                    # not silently start another turn or drop what the user
                    # typed while the server-owned turn is still running.
                    retry = int(msg.get("_external_retry") or 0)
                    if retry < 5:
                        msg["_external_retry"] = retry + 1
                        await asyncio.sleep(0.1 * (retry + 1))
                        await self._stdin_queue.put(msg)
                        continue
                    self._emit("error", msg=f"could not join active Codex turn: {e}")
                    continue
                self._streamed_items.clear()
                self._async_question_items.clear()
                self._pv_reset()
                self._last_usage = None
                self._turn_cache = prompt_cache.new_turn_cache()
                # Announce the resolved model for this turn (effective_model).
                if self.model and self.model != self._effective_model:
                    self._effective_model = self.model
                    self._emit("effective_model", model=self.model)
                # This turn's own input: read as it opens (not a steer).
                self._turn_inputs = []
                self._user_items_seen.clear()
                self._turn_opening_text = _input_text(msg.get("codex_inputs"), content)
                # Read now: the turn it opens answers it (or fails for it).
                cmid = msg.get("client_message_id")
                if isinstance(cmid, str) and cmid:
                    self._note_inputs_taken([cmid])
                try:
                    self._starting_turn = True
                    handle = await self._sdk_turn(thread, turn_input)
                    self._active_turn = handle
                    self._starting_turn = False
                    self._begin_turn()
                    async for note in handle.stream():
                        payload = getattr(note, "payload", note)
                        await self._translate_and_emit(payload)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    self._emit("error", msg=self._format_err("turn", e))
                    # Make sure the turn is closed on the stop path.
                    self._emit("stop", subtype="error",
                               inputs=self._close_turn_inputs(interrupted=True))
                finally:
                    self._starting_turn = False
                    self._active_turn = None
                self._end_turn()
                self._active_peer_request_id = None
                self._peer_shared_turn = False
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self.status = "error"
            self._error_msg = self._format_err("client", e)
            self._emit("error", msg=self._error_msg, fatal=True)
            self._emit("status", status="error")
        finally:
            me = asyncio.current_task()
            if not (self._main_task is None or self._main_task is me):
                # A NEWER _run took over this session (resume after an error).
                # `self._client` is already its client, so the owner branch
                # below would skip mine — and an unclosed AsyncCodex leaves
                # its app-server child alive, holding the thread's native
                # writer lock. Every later resume of that thread then fails
                # with "already has an active writer" until someone kills the
                # process by hand: close MY client, whoever owns the session
                # now (§14.97).
                try:
                    if client is not None and client is not self._client:
                        res = client.close()
                        if asyncio.iscoroutine(res):
                            await asyncio.wait_for(res, timeout=5.0)
                except Exception as e:
                    print(f"codex: superseded client close failed: {e}",
                          file=sys.stderr)
            if self._main_task is None or self._main_task is me:
                await self._stop_fs_watch()
                global_task = self._global_task
                self._global_task = None
                if global_task is not None:
                    global_task.cancel()
                    await asyncio.gather(global_task, return_exceptions=True)
                background_task = getattr(self, "_background_monitor_task", None)
                self._background_monitor_task = None
                if background_task is not None and background_task is not me:
                    background_task.cancel()
                    await asyncio.gather(background_task, return_exceptions=True)
                self._background_terminals = {}
                # Sub-agents run inside the app-server: they end with it.
                subagent_task = getattr(self, "_subagent_monitor_task", None)
                self._subagent_monitor_task = None
                if subagent_task is not None and subagent_task is not me:
                    subagent_task.cancel()
                    await asyncio.gather(subagent_task, return_exceptions=True)
                self._subagents_open = {}
                try:
                    if self._client is not None:
                        res = self._client.close()
                        if asyncio.iscoroutine(res):
                            await asyncio.wait_for(res, timeout=5.0)
                except Exception:
                    pass
                self._client = None
                if getattr(self, "_thread_unmaterialized", False):
                    self.claude_session_id = None
                self._thread = None
                self._active_turn = None
                self._loop = None
                if self.status not in ("error", "killed", "sleeping"):
                    self.status = "sleeping"
                    self._emit("status", status="sleeping")
                await self._save_state()
