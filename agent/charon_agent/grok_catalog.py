"""Box-level Grok Build reads over a SHORT-LIVED `grok agent stdio`: the model
catalog (picker), the plan's usage, the conversations on this box (import tab),
one conversation's prose (import), a native fork.

RPCs:
    grok_list_models      {account_profile?}                  → {ok, models, default_model}
    grok_usage            {account_profile}                   → {ok, plan, period, used_percent, resets_at, …}
    grok_list_sessions    {account_profile?}                  → {ok, sessions}
    grok_session_messages {session_id, cwd, account_profile?} → {ok, messages}
    grok_fork             {session_id, cwd, account_profile, message_id?} → {ok, session_id, message_id?}
                          {capability: true} → {ok, cut: true}
"""
from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any, Optional

from .acp_client import AcpClient, AcpError
from . import grok_runtime as rt


def _unavailable(reason: str, error: str) -> dict[str, Any]:
    return {"ok": False, "reason": reason, "error": error}


def _auth(params: dict[str, Any]) -> Optional[Path]:
    account = params.get("account_profile")
    if isinstance(account, str) and account:
        return rt.account_auth(account)
    return rt.any_account_auth()


class Peer:
    """`async with` an initialized, signed-in grok that answers requests only."""

    def __init__(self, auth: Path, cwd: str) -> None:
        self.auth = auth
        self.cwd = cwd
        self.updates: list[dict[str, Any]] = []
        self.client: Optional[AcpClient] = None

    async def _refuse(self, method: str, params: Any) -> Any:
        # Nothing here runs a tool: any gate is refused rather than left open.
        if method == "session/request_permission":
            return {"outcome": {"outcome": "cancelled"}}
        raise AcpError(-32601, f"unsupported: {method}")

    def _note(self, method: str, params: Any) -> None:
        if method == "session/update" and isinstance(params, dict) and isinstance(params.get("update"), dict):
            self.updates.append(params["update"])

    async def __aenter__(self) -> "Peer":
        self.client = AcpClient(rt.acp_argv(), env=rt.process_env(self.auth), cwd=self.cwd,
                                on_request=self._refuse, on_notification=self._note)
        await self.client.start()
        await self.client.request("initialize", rt.INITIALIZE_PARAMS, timeout=60.0)
        await self.client.request("authenticate", rt.AUTHENTICATE_PARAMS, timeout=60.0)
        return self

    async def request(self, method: str, params: dict[str, Any], timeout: float = 60.0) -> dict[str, Any]:
        assert self.client is not None
        result = await self.client.request(method, params, timeout=timeout)
        # Some extension answers wrap theirs once more.
        if isinstance(result, dict) and set(result) == {"result"} and isinstance(result["result"], dict):
            result = result["result"]
        return result if isinstance(result, dict) else {}

    async def __aexit__(self, *exc: Any) -> None:
        if self.client is not None:
            await self.client.close(grace=3.0)


def _failure(e: Exception) -> dict[str, Any]:
    if isinstance(e, AcpError) and e.code == -32000:
        return _unavailable("logged_out", "the Grok Build account on this VPS is signed out")
    return {"ok": False, "reason": "error", "error": f"{type(e).__name__}: {e}"[:500]}


def _ready(params: dict[str, Any]) -> "tuple[Optional[Path], Optional[dict[str, Any]]]":
    ok, why = rt.availability()
    if not ok:
        return None, _unavailable("unavailable", why)
    auth = _auth(params)
    if auth is None:
        return None, _unavailable("logged_out", "no Grok Build account is signed in on this VPS")
    return auth, None


def _size(tokens: int) -> str:
    """A context window as grok's own `model[context=…]` names it."""
    return f"{tokens // 1_000_000}m" if tokens % 1_000_000 == 0 else f"{tokens // 1000}k"


def model_catalog(state: Any) -> list[dict[str, Any]]:
    """grok's `models` state → the catalog rows the hub's picker reads: each
    model with its own knobs (`lib/modelParams.ts`), effort first."""
    out = []
    for m in (state or {}).get("availableModels") or [] if isinstance(state, dict) else []:
        if not isinstance(m, dict) or not isinstance(m.get("modelId"), str) or not m["modelId"]:
            continue
        meta = m.get("_meta") if isinstance(m.get("_meta"), dict) else {}
        parameters, defaults = [], {}
        efforts = [e for e in meta.get("reasoningEfforts") or [] if isinstance(e, dict) and e.get("value")]
        if efforts:
            parameters.append({"id": "effort", "label": "Effort", "values": [
                {"value": str(e["value"]), "label": str(e.get("label") or "")} for e in efforts]})
            default = next((e for e in efforts if e.get("default")), None)
            if default:
                defaults["effort"] = str(default["value"])
        for o in meta.get("modelOptions") or []:
            values = [v for v in (o.get("values") if isinstance(o, dict) else None) or []
                      if isinstance(v, dict) and v.get("value") is not None]
            if not values or not isinstance(o.get("id"), str):
                continue
            parameters.append({"id": o["id"], "label": str(o.get("name") or o["id"]), "values": [
                {"value": str(v["value"]), "label": str(v.get("name") or "")} for v in values]})
            if o.get("currentValue") is not None:
                defaults[o["id"]] = str(o["currentValue"])
        window = meta.get("totalContextTokens")
        windows = [w for w in meta.get("contextWindows") or [] if isinstance(w, int) and w > 0]
        if len(windows) > 1:
            parameters.append({"id": "context", "label": "Context", "values": [
                {"value": _size(w), "label": _size(w)} for w in windows]})
            if window in windows:
                defaults["context"] = _size(window)
        out.append({
            "id": m["modelId"], "label": str(m.get("name") or m["modelId"]),
            "description": str(m.get("description") or ""), "parameters": parameters,
            "variants": [{"params": defaults, "label": "", "description": "", "isDefault": True}] if defaults else [],
            **({"contextWindow": window} if isinstance(window, int) else {}),
        })
    return out


async def list_models(params: dict[str, Any] | None = None) -> dict[str, Any]:
    auth, refused = _ready(params or {})
    if auth is None:
        return refused or {}
    try:
        with tempfile.TemporaryDirectory(prefix="charon-grok-") as scratch:
            async with Peer(auth, scratch) as peer:
                result = await peer.request("session/new", {"cwd": scratch, "mcpServers": []})
                native = result.get("sessionId")
                if native:  # a scratch conversation, never left in the human's list
                    await peer.request("_x.ai/session/delete", {"sessionId": native}, timeout=15.0)
    except Exception as e:
        return _failure(e)
    state = result.get("models")
    current = state.get("currentModelId") if isinstance(state, dict) else None
    return {"ok": True, "models": model_catalog(state),
            "default_model": current if isinstance(current, str) else None}


async def usage(params: dict[str, Any] | None = None) -> dict[str, Any]:
    """The plan's own limit, as `grok usage --json` prints it."""
    auth, refused = _ready(params or {})
    if auth is None:
        return refused or {}
    try:
        with tempfile.TemporaryDirectory(prefix="charon-grok-") as scratch:
            async with Peer(auth, scratch) as peer:
                r = await peer.request("_x.ai/account/usage", {}, timeout=45.0)
    except Exception as e:
        return _failure(e)
    used = r.get("usedPercent")
    if r.get("kind") != "planUsage" or not isinstance(used, (int, float)):
        return {"ok": False, "reason": "error", "error": str(r.get("partialFailure") or "no plan usage")[:300]}
    extra = r.get("onDemand") if isinstance(r.get("onDemand"), dict) else {}
    return {"ok": True, "plan": r.get("plan"), "period": r.get("period"), "used_percent": float(used),
            "resets_at_ms": r.get("resetsAtMs"), "on_demand": extra.get("mode"), "on_demand_cents": extra.get("usedCents")}


async def list_sessions(params: dict[str, Any] | None = None) -> dict[str, Any]:
    auth, refused = _ready(params or {})
    if auth is None:
        return refused or {}
    out: list[dict[str, Any]] = []
    try:
        async with Peer(auth, str(Path.home())) as peer:
            token: Optional[str] = None
            for _ in range(20):
                page = await peer.request("session/list", {"cursor": token} if token else {})
                for s in page.get("sessions") or []:
                    if isinstance(s, dict) and isinstance(s.get("sessionId"), str) and isinstance(s.get("cwd"), str):
                        out.append({"id": s["sessionId"], "cwd": s["cwd"],
                                    "title": str(s.get("title") or ""), "updated_at": s.get("updatedAt")})
                token = page.get("nextCursor")
                if not isinstance(token, str) or not token:
                    break
    except Exception as e:
        return _failure(e)
    return {"ok": True, "sessions": out}


async def session_messages(params: dict[str, Any]) -> dict[str, Any]:
    native, cwd = params.get("session_id"), params.get("cwd")
    if not isinstance(native, str) or not native or not isinstance(cwd, str) or not cwd:
        return {"ok": False, "error": "session_id and cwd required"}
    auth, refused = _ready(params)
    if auth is None:
        return refused or {}
    try:
        async with Peer(auth, cwd if Path(cwd).is_dir() else str(Path.home())) as peer:
            await peer.request("session/load", {"sessionId": native, "cwd": cwd, "mcpServers": []}, timeout=120.0)
            updates = list(peer.updates)
    except Exception as e:
        return _failure(e)
    messages: list[dict[str, str]] = []
    for u in updates:
        role = {"user_message_chunk": "user", "agent_message_chunk": "assistant"}.get(str(u.get("sessionUpdate")))
        content = u.get("content") if isinstance(u.get("content"), dict) else {}
        text = content.get("text")
        if role is None or not isinstance(text, str) or not text or text.startswith("<system-reminder>"):
            if u.get("sessionUpdate") == "tool_call" and messages:
                messages.append({"role": "", "content": ""})  # a tool cuts the answer
            continue
        if messages and messages[-1]["role"] == role:
            messages[-1]["content"] += text
        else:
            messages.append({"role": role, "content": text})
    return {"ok": True, "messages": [m for m in messages if m["role"]]}


async def fork_session(params: dict[str, Any]) -> dict[str, Any]:
    """A native copy; `message_id` (a prompt id, on every answer row) = the last
    prompt kept."""
    if params.get("capability"):
        return {"ok": True, "cut": True}
    native, cwd = params.get("session_id"), params.get("cwd")
    keep = params.get("message_id")
    if not isinstance(native, str) or not native or not isinstance(cwd, str) or not cwd:
        return {"ok": False, "error": "session_id and cwd required"}
    auth, refused = _ready(params)
    if auth is None:
        return refused or {}
    try:
        async with Peer(auth, cwd) as peer:
            r = await peer.request("_x.ai/session/fork",
                                   {"sourceSessionId": native, "sourceCwd": cwd, "newCwd": cwd}, timeout=120.0)
            fork = r.get("newSessionId")
            if not isinstance(fork, str) or not fork:
                return {"ok": False, "error": "grok returned no forked session"}
            if isinstance(keep, str) and keep:
                await peer.request("session/resume", {"sessionId": fork, "cwd": cwd, "mcpServers": []}, timeout=120.0)
                points = (await peer.request("_x.ai/rewind/points", {"sessionId": fork})).get("rewind_points") or []
                at = next((n for n, p in enumerate(points) if p.get("messageId") == keep), None)
                if at is None:
                    return {"ok": False, "error": "this answer is not in the copied conversation"}
                if at + 1 < len(points):
                    await peer.request("_x.ai/rewind/execute",
                                       {"sessionId": fork, "targetPromptIndex": points[at + 1]["prompt_index"], **rt.REWIND})
    except AcpError as e:
        # Not a conversation of this CLI (one Cursor held): the hub hands the
        # visible history over instead.
        return {"ok": False, "reason": "unsupported", "error": str(e)} if e.code == -32002 else _failure(e)
    except Exception as e:
        return _failure(e)
    return {"ok": True, "session_id": fork, **({"message_id": keep} if keep else {})}
