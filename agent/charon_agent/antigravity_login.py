"""Antigravity sign-in: `agy acp --login`, driven for the hub (§14.115).

agy's own terminal sign-in is a Google OAuth link whose landing page on
antigravity.google SHOWS a code to paste back — the Claude shape (§14.64),
with the verifier held by the agy process that printed the link. So the
attempt keeps that process alive between the two RPCs, in a throwaway
GEMINI_HOME; once it says "Logged in", the hub takes the token file and the
box keeps nothing.

RPCs (no session binding):
    antigravity_login_start  {}                → {ok, login_id, url}
    antigravity_login_submit {login_id, code}  → {ok, status: 'success'|'error', credentials?, email?, error?}
    antigravity_login_cancel {login_id}        → {ok}
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from . import antigravity_runtime as rt

# The link is a PKCE challenge only this process can redeem; reap it well
# before Google's code would expire anyway.
_TTL_S = 15 * 60
_URL = re.compile(r"https://accounts\.google\.com/o/oauth2/[^\s]+")
_LOGGED_IN = re.compile(r"Logged in as (\S+?)\.?\s*$", re.M)
# What agy reads after its link: the code the page shows, or that page's URL.
_CODE = re.compile(r"[\w./~-]{1,2048}")


class _Attempt:
    def __init__(self, login_id: str, proc: asyncio.subprocess.Process, home: str) -> None:
        self.login_id = login_id
        self.proc = proc
        self.home = home
        self.url: Optional[str] = None
        self.output = ""
        self.started_at = time.time()
        self.reader: Optional[asyncio.Task] = None
        self.watchdog: Optional[asyncio.Task] = None
        self.url_seen = asyncio.Event()


_current: Optional[_Attempt] = None


async def _read(attempt: _Attempt) -> None:
    assert attempt.proc.stdout is not None
    try:
        while True:
            chunk = await attempt.proc.stdout.read(4096)
            if not chunk:
                break
            attempt.output = (attempt.output + chunk.decode("utf-8", "replace"))[-20_000:]
            if attempt.url is None:
                m = _URL.search(attempt.output)
                if m:
                    attempt.url = m.group(0)
                    attempt.url_seen.set()
    except asyncio.CancelledError:
        raise
    except Exception:
        pass
    finally:
        attempt.url_seen.set()


async def _reap(attempt: Optional[_Attempt]) -> None:
    if attempt is None:
        return
    for task in (attempt.watchdog,):
        if task is not None and not task.done():
            task.cancel()
    try:
        if attempt.proc.returncode is None:
            attempt.proc.kill()
            await asyncio.wait_for(attempt.proc.wait(), timeout=5.0)
    except Exception:
        pass
    if attempt.reader is not None and not attempt.reader.done():
        attempt.reader.cancel()
    shutil.rmtree(attempt.home, ignore_errors=True)


async def _expire(attempt: _Attempt) -> None:
    global _current
    try:
        await asyncio.sleep(_TTL_S)
    except asyncio.CancelledError:
        return
    if _current is attempt:
        _current = None
    attempt.watchdog = None
    await _reap(attempt)


async def login_start(_params: dict[str, Any] | None = None) -> dict[str, Any]:
    global _current
    if _current is not None:
        await _reap(_current)
        _current = None
    binary = rt.require_binary()
    root = os.environ.get("CHARON_AGENT_HOME") or os.path.expanduser("~/.charon")
    os.makedirs(root, mode=0o700, exist_ok=True)
    home = tempfile.mkdtemp(prefix="agy-login-", dir=root)
    for sub in (rt.APP_DIR, f"{rt.APP_DIR}/tmp", f"{rt.APP_DIR}/cache"):
        os.makedirs(os.path.join(home, sub), mode=0o700, exist_ok=True)
    proc = await asyncio.create_subprocess_exec(
        str(binary), "acp", "--login", "--gemini-dir", home, "--app-data-dir", rt.APP_DIR,
        "--disable-telemetry",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, env=rt.process_env(Path(home)), cwd=home,
    )
    attempt = _Attempt(uuid.uuid4().hex, proc, home)
    attempt.reader = asyncio.create_task(_read(attempt))
    attempt.watchdog = asyncio.create_task(_expire(attempt))
    _current = attempt
    try:
        await asyncio.wait_for(attempt.url_seen.wait(), timeout=60.0)
    except asyncio.TimeoutError:
        pass
    if attempt.url is None:
        detail = attempt.output.strip()[-300:]
        _current = None
        await _reap(attempt)
        raise rt.AntigravityRuntimeError("agy printed no Google sign-in link"
                                         + (f": {detail}" if detail else ""))
    return {"ok": True, "login_id": attempt.login_id, "url": attempt.url}


async def login_submit(params: dict[str, Any]) -> dict[str, Any]:
    global _current
    login_id = str((params or {}).get("login_id") or "")
    code = str((params or {}).get("code") or "").strip()
    attempt = _current
    if attempt is None or attempt.login_id != login_id:
        return {"ok": False, "status": "error", "error": "this sign-in expired — start again"}
    if not _CODE.fullmatch(code) and not code.startswith("https://antigravity.google/"):
        return {"ok": False, "status": "error", "error": "paste the code the Google page shows"}
    if "\n" in code or "\r" in code or len(code) > 4096:
        return {"ok": False, "status": "error", "error": "invalid code"}
    assert attempt.proc.stdin is not None
    try:
        attempt.proc.stdin.write((code + "\n").encode())
        await attempt.proc.stdin.drain()
        attempt.proc.stdin.close()
    except Exception as e:
        _current = None
        await _reap(attempt)
        return {"ok": False, "status": "error", "error": f"the sign-in process went away: {e}"}
    try:
        await asyncio.wait_for(attempt.proc.wait(), timeout=90.0)
    except asyncio.TimeoutError:
        pass
    if attempt.reader is not None:
        try:
            await asyncio.wait_for(attempt.reader, timeout=5.0)
        except Exception:
            pass
    _current = None
    out: dict[str, Any]
    token = rt.read_token(Path(attempt.home))
    m = _LOGGED_IN.search(attempt.output)
    if attempt.proc.returncode == 0 and token is not None:
        email = token.get("id_token_email") or (m.group(1) if m else None)
        out = {"ok": True, "status": "success", "credentials": token,
               **({"email": email} if isinstance(email, str) and email else {})}
    else:
        tail = [l for l in attempt.output.strip().splitlines() if l.strip() and "accounts.google.com" not in l]
        out = {"ok": False, "status": "error",
               "error": (tail[-1] if tail else "Google refused the code").strip()[:300]}
    await _reap(attempt)
    return out


async def login_cancel(params: dict[str, Any]) -> dict[str, Any]:
    global _current
    login_id = str((params or {}).get("login_id") or "")
    attempt = _current
    if attempt is not None and (not login_id or attempt.login_id == login_id):
        _current = None
        await _reap(attempt)
    return {"ok": True}

