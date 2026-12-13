"""Box-level Antigravity reads over a SHORT-LIVED `agy acp`: the model catalog
(picker), the conversations on this box (import tab) and one conversation's
prose (import).

Read through agy rather than by parsing its store: the conversation files are
agy's private format, and agy is the only thing that knows which ids its own
`session/resume` accepts — the question the import tab is asking.

RPCs:
    antigravity_list_models      {account_profile?}            → {ok, models, default_model}
    antigravity_list_sessions    {account_profile?}            → {ok, sessions}
    antigravity_session_messages {session_id, cwd, account_profile?} → {ok, messages}
    antigravity_fork             {session_id, cwd, account_profile, message_id?} → {ok, session_id, message_id?}
                                 {capability: true} → {ok, cut: true}
"""
from __future__ import annotations

import asyncio
import shutil
from pathlib import Path
from typing import Any, Optional

from .acp_client import AcpClient, AcpError
from . import antigravity_runtime as rt
from .antigravity_session import model_catalog


def _home(params: dict[str, Any]) -> Optional[Path]:
    account = params.get("account_profile")
    if isinstance(account, str) and account:
        return rt.account_home(account)
    return rt.any_account_home()


def _unavailable(reason: str, error: str) -> dict[str, Any]:
    return {"ok": False, "reason": reason, "error": error}


class _Peer:
    """`async with` an initialized, signed-in agy that answers requests only."""

    def __init__(self, home: Path, cwd: str) -> None:
        self.home = home
        self.cwd = cwd
        self.updates: list[dict[str, Any]] = []
        self.client: Optional[AcpClient] = None
        self.capabilities: dict[str, Any] = {}

    async def _refuse(self, method: str, params: Any) -> Any:
        # Nothing here runs a tool: any gate is refused rather than left open.
        if method == "session/request_permission":
            return {"outcome": {"outcome": "cancelled"}}
        raise AcpError(-32601, f"unsupported: {method}")

    def _note(self, method: str, params: Any) -> None:
        if method == "session/update" and isinstance(params, dict) and isinstance(params.get("update"), dict):
            self.updates.append(params["update"])

    async def __aenter__(self) -> AcpClient:
        self.client = AcpClient(rt.acp_argv(self.home), env=rt.process_env(self.home), cwd=self.cwd,
                                on_request=self._refuse, on_notification=self._note)
        await self.client.start()
        init = await self.client.request("initialize", rt.INITIALIZE_PARAMS, timeout=60.0)
        caps = init.get("agentCapabilities") if isinstance(init, dict) else None
        self.capabilities = caps if isinstance(caps, dict) else {}
        await self.client.request("authenticate", {"methodId": "oauth-personal"}, timeout=60.0)
        return self.client

    async def __aexit__(self, *exc: Any) -> None:
        if self.client is not None:
            await self.client.close(grace=3.0)


def _failure(e: Exception) -> dict[str, Any]:
    text = str(e)
    if isinstance(e, AcpError) and e.code == -32000:
        return _unavailable("logged_out", "the Antigravity account on this VPS is signed out")
    return {"ok": False, "reason": "error", "error": f"{type(e).__name__}: {text}"[:500]}


def _forget(native_id: str) -> None:
    """Remove a scratch conversation from the shared store."""
    if not native_id or "/" in native_id or native_id.startswith("."):
        return
    store = rt.shared_store()
    for path in (store / "conversations" / f"{native_id}.db",
                 store / "annotations" / f"{native_id}.pbtxt"):
        try:
            path.unlink()
        except OSError:
            pass
    shutil.rmtree(store / "brain" / native_id, ignore_errors=True)


async def list_models(params: dict[str, Any] | None = None) -> dict[str, Any]:
    p = params or {}
    ok, why = rt.availability()
    if not ok:
        return _unavailable("unavailable", why)
    home = _home(p)
    if home is None:
        return _unavailable("logged_out", "no Antigravity account is signed in on this VPS")
    scratch = home / rt.APP_DIR / "tmp" / "catalog"
    scratch.mkdir(parents=True, exist_ok=True)
    native = ""
    try:
        async with _Peer(home, str(scratch)) as client:
            result = await client.request("session/new", {"cwd": str(scratch), "mcpServers": []},
                                          timeout=60.0) or {}
            native = str(result.get("sessionId") or "")
    except Exception as e:
        return _failure(e)
    finally:
        _forget(native)
    current = None
    for opt in result.get("configOptions") or []:
        if isinstance(opt, dict) and opt.get("id") == "model":
            current = opt.get("currentValue")
    tier = (((result.get("_meta") or {}).get("antigravity") or {}).get("tier") or {})
    return {"ok": True, "models": model_catalog(result),
            "default_model": current if isinstance(current, str) else None,
            **({"plan": tier.get("name")} if isinstance(tier, dict) and tier.get("name") else {})}


async def list_sessions(params: dict[str, Any] | None = None) -> dict[str, Any]:
    p = params or {}
    ok, why = rt.availability()
    if not ok:
        return _unavailable("unavailable", why)
    home = _home(p)
    if home is None:
        return _unavailable("logged_out", "no Antigravity account is signed in on this VPS")
    out: list[dict[str, Any]] = []
    try:
        async with _Peer(home, str(home)) as client:
            cursor: Optional[str] = None
            for _ in range(20):
                req: dict[str, Any] = {"cursor": cursor} if cursor else {}
                page = await client.request("session/list", req, timeout=60.0) or {}
                for s in page.get("sessions") or []:
                    if isinstance(s, dict) and isinstance(s.get("sessionId"), str):
                        out.append({"id": s["sessionId"], "cwd": s.get("cwd") or "",
                                    "title": s.get("title") or "",
                                    "updated_at": s.get("updatedAt")})
                cursor = page.get("nextCursor")
                if not isinstance(cursor, str) or not cursor:
                    break
    except Exception as e:
        return _failure(e)
    return {"ok": True, "sessions": out}


async def session_messages(params: dict[str, Any]) -> dict[str, Any]:
    p = params or {}
    native = p.get("session_id")
    if not isinstance(native, str) or not native:
        return {"ok": False, "error": "session_id required"}
    ok, why = rt.availability()
    if not ok:
        return _unavailable("unavailable", why)
    home = _home(p)
    if home is None:
        return _unavailable("logged_out", "no Antigravity account is signed in on this VPS")
    cwd = p.get("cwd") if isinstance(p.get("cwd"), str) and Path(p["cwd"]).is_dir() else str(home)
    peer = _Peer(home, cwd)
    try:
        async with peer as client:
            # `session/load` replays the conversation as updates before it
            # answers; the prose is what an import keeps (tool traffic belongs
            # to the run that produced it, see importCursorAgent).
            await client.request("session/load", {"sessionId": native, "cwd": cwd, "mcpServers": []},
                                 timeout=120.0)
            await asyncio.sleep(0.3)
    except Exception as e:
        return _failure(e)
    messages: list[dict[str, str]] = []
    for u in peer.updates:
        kind = u.get("sessionUpdate")
        role = "user" if kind == "user_message_chunk" else "assistant" if kind == "agent_message_chunk" else None
        if role is None:
            if kind == "tool_call" and messages and messages[-1]["role"] == "assistant":
                messages[-1]["_cut"] = "1"  # a tool between two texts ends a bubble
            continue
        content = u.get("content") if isinstance(u.get("content"), dict) else {}
        text = content.get("text") if content.get("type") == "text" else None
        if not isinstance(text, str) or not text:
            continue
        if messages and messages[-1]["role"] == role and not messages[-1].get("_cut"):
            messages[-1]["content"] += text
        else:
            messages.append({"role": role, "content": text})
    return {"ok": True, "messages": [{"role": m["role"], "content": m["content"].strip()}
                                     for m in messages if m["content"].strip()]}


async def fork_session(params: dict[str, Any]) -> dict[str, Any]:
    """A NEW conversation holding a whole one (`session/fork`, agy ≥ 1.5.23,
    `sessionCapabilities.fork`): made by a short-lived agy that never loads
    the source, so a live source keeps running untouched. `message_id` (an
    answer's `messageId`, agy ≥ 1.5.28) ends the copy after the turn holding
    it; the answer echoes it. `capability` asks whether this agent knows the
    cut, with no side effect: an older one answers `session_id required`, so
    the hub never takes its whole copy for a cut one. `unsupported` ⇒ this agy
    cannot fork (the hub hands the history over instead)."""
    p = params or {}
    if p.get("capability") is True:
        return {"ok": True, "cut": True}
    native = p.get("session_id")
    if not isinstance(native, str) or not native:
        return {"ok": False, "reason": "error", "error": "session_id required"}
    account = p.get("account_profile")
    if not isinstance(account, str) or not account:
        return {"ok": False, "reason": "error", "error": "account_profile required"}
    ok, why = rt.availability()
    if not ok:
        return _unavailable("unavailable", why)
    home = rt.account_home(account)  # never another login (§14.115)
    if home is None:
        return _unavailable("logged_out", "this Antigravity account is not signed in on this VPS")
    message_id = p.get("message_id")
    if message_id is not None and (not isinstance(message_id, str) or not message_id):
        return {"ok": False, "reason": "error", "error": "message_id must be a non-empty string"}
    cwd = p.get("cwd") if isinstance(p.get("cwd"), str) and Path(p["cwd"]).is_dir() else str(home)
    peer = _Peer(home, cwd)
    request: dict[str, Any] = {"sessionId": native, "cwd": cwd, "mcpServers": []}
    if message_id:
        request["_meta"] = {"jetbrains": {"air": {"fork": {"messageId": message_id}}}}
    try:
        async with peer as client:
            session_caps = peer.capabilities.get("sessionCapabilities")
            if not isinstance(session_caps, dict) or "fork" not in session_caps:
                return _unavailable("unsupported", "this Antigravity CLI cannot fork a conversation")
            result = await client.request("session/fork", request, timeout=120.0) or {}
    except AcpError as e:
        if e.code == -32002:
            return {"ok": False, "reason": "not_found", "error": "Antigravity no longer has this conversation"}
        if message_id and e.code == -32602:
            # An agy before 1.5.28, or a step it no longer knows: the hub
            # hands the history over instead.
            return _unavailable("unsupported", f"Antigravity cannot fork at this message ({str(e)[:200]})")
        return _failure(e)
    except Exception as e:
        return _failure(e)
    forked = result.get("sessionId") if isinstance(result, dict) else None
    if not isinstance(forked, str) or not forked:
        return {"ok": False, "reason": "error", "error": "session/fork returned no session id"}
    return {"ok": True, "session_id": forked, **({"message_id": message_id} if message_id else {})}
