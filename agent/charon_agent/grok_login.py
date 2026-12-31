"""Grok Build sign-in: `grok login --device-auth` in a throwaway home.

The CLI prints a link, then waits until the human finished on that page. The
process holds the verifier, so it stays alive for the whole attempt: one at a
time, reaped on success, cancel or TTL. The login it writes goes to the hub
(§14.115) and the throwaway home is deleted.

RPCs (the hub POLLS):
    grok_login_start  {}         → {ok, login_id, url}
    grok_login_status {login_id} → {ok, status: 'pending'|'success'|'error', credentials?, email?}
    grok_login_cancel {login_id} → {ok}
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile
import uuid
from pathlib import Path
from typing import Any, Optional

from . import grok_runtime as rt

_TTL_S = 20 * 60
_URL = re.compile(rb"https://[^\s\x1b]+")
_EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")


class _Attempt:
    def __init__(self, login_id: str, home: Path, proc: asyncio.subprocess.Process) -> None:
        self.login_id = login_id
        self.home = home
        self.proc = proc
        self.url: Optional[str] = None
        self.output = b""
        self.has_url = asyncio.Event()
        self.task: Optional[asyncio.Task] = None
        self.result: Optional[dict[str, Any]] = None


_current: Optional[_Attempt] = None


def _env(home: Path) -> dict[str, str]:
    env = rt.process_env(home / rt.AUTH_FILE)
    env["GROK_HOME"] = env["HOME"] = str(home)
    return env


async def _follow(a: _Attempt) -> None:
    try:
        async def read() -> int:
            assert a.proc.stdout is not None
            while chunk := await a.proc.stdout.read(4096):
                a.output = (a.output + chunk)[-65536:]
                if a.url is None and (m := _URL.search(a.output)) and (m.end() < len(a.output)):
                    a.url = m.group(0).decode()
                    a.has_url.set()
            return await a.proc.wait()
        code = await asyncio.wait_for(read(), timeout=_TTL_S)
        creds = rt.read_auth(a.home)
        if code == 0 and creds:
            a.result = {"status": "success", "credentials": creds, "email": await _whoami(a.home)}
        else:
            tail = _URL.sub(b"", a.output).decode("utf-8", "replace").strip().splitlines()
            a.result = {"status": "error", "error": (tail[-1] if tail else "the sign-in did not finish")[:300]}
    except asyncio.TimeoutError:
        a.result = {"status": "error", "error": "the sign-in link expired; start again"}
    except asyncio.CancelledError:
        raise
    except Exception as e:
        a.result = {"status": "error", "error": f"{type(e).__name__}: {e}"[:300]}
    finally:
        a.has_url.set()
        _reap(a)


async def _whoami(home: Path) -> Optional[str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            str(rt.require_binary()), "whoami", env=_env(home), cwd=str(home),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=20.0)
        m = _EMAIL.search(out.decode("utf-8", "replace"))
        return m.group(0) if m else None
    except Exception:
        return None


def _reap(a: _Attempt) -> None:
    if a.proc.returncode is None:
        try:
            a.proc.kill()
        except ProcessLookupError:
            pass
    shutil.rmtree(a.home, ignore_errors=True)


async def _drop(a: Optional[_Attempt]) -> None:
    if a is None:
        return
    if a.task is not None and not a.task.done():
        a.task.cancel()
    _reap(a)


async def login_start(_params: dict[str, Any] | None = None) -> dict[str, Any]:
    global _current
    binary = rt.require_binary()
    await _drop(_current)
    _current = None
    root = os.environ.get("CHARON_AGENT_HOME") or os.path.expanduser("~/.charon")
    os.makedirs(root, mode=0o700, exist_ok=True)
    home = Path(tempfile.mkdtemp(prefix="grok-login-", dir=root))
    proc = await asyncio.create_subprocess_exec(
        str(binary), "login", "--device-auth", env=_env(home), cwd=str(home),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    a = _Attempt(uuid.uuid4().hex, home, proc)
    a.task = asyncio.create_task(_follow(a))
    _current = a
    try:
        await asyncio.wait_for(a.has_url.wait(), timeout=40.0)
    except asyncio.TimeoutError:
        pass
    if a.url is None:
        error = (a.result or {}).get("error") or "timed out waiting for the sign-in link"
        await _drop(a)
        _current = None
        raise rt.GrokRuntimeError(str(error))
    return {"ok": True, "login_id": a.login_id, "url": a.url}


async def login_status(params: dict[str, Any]) -> dict[str, Any]:
    global _current
    a = _current
    if a is None or a.login_id != str((params or {}).get("login_id") or ""):
        return {"ok": False, "status": "error", "error": "no such login attempt"}
    if a.result is None:
        return {"ok": True, "status": "pending", "url": a.url}
    _current = None  # read once: the credentials live nowhere else on this box
    return {"ok": True, **a.result}


async def login_cancel(params: dict[str, Any]) -> dict[str, Any]:
    global _current
    wanted = str((params or {}).get("login_id") or "")
    if _current is not None and (not wanted or _current.login_id == wanted):
        await _drop(_current)
        _current = None
    return {"ok": True}
