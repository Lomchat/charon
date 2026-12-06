"""Antigravity quota windows: 5-hour and weekly, for Gemini and for the pool
the Claude and GPT models share.

agy serves them to no ACP client (google-antigravity/antigravity-cli#1968).
agy ≥ 1.5.22 has its own read-only command, `agy usage --json` (the request
`/usage` makes): run in a private HOME holding a COPY of the account's token,
since it reads `~/.gemini`, never GEMINI_HOME. An older agy: a hidden TUI in a
pseudo-terminal, whose `statusLine` hook saves the payload, stopped as soon as
a payload carries `quota`. Either way agy makes its own request, as it does
for the human at a terminal.

⚠ Never Google's internal endpoints directly (`cloudcode-pa…:retrieveUserQuota*`):
Google told T3 Code that calling them can get the account flagged.

RPC: antigravity_quota {account_profile} → {ok, plan?, email?, buckets: {id: {remaining_fraction, reset_time}}}
"""
from __future__ import annotations

import asyncio
import fcntl
import json
import os
import shlex
import shutil
import signal
import struct
import sys
import termios
import time
from pathlib import Path
from typing import Any, Optional

from . import antigravity_runtime as rt

PROBE_TIMEOUT_S = 45.0
USAGE_TIMEOUT_S = 25.0
USAGE_MIN_VERSION = (1, 5, 22)
_HOOK = '''import json, os, sys
try:
    data = json.loads(sys.stdin.read())
except Exception:
    data = None
quota = data.get("quota") if isinstance(data, dict) else None
if isinstance(quota, dict) and quota:
    out = sys.argv[1]
    with open(out + ".tmp", "w") as f:
        json.dump({"quota": quota, "plan_tier": data.get("plan_tier"), "email": data.get("email")}, f)
    os.replace(out + ".tmp", out)
print("")
'''
_locks: dict[str, asyncio.Lock] = {}
_last: dict[str, dict[str, Any]] = {}


def _probe_dir(account_id: str) -> Path:
    from . import global_accounts
    return global_accounts.account_dir("antigravity", account_id) / "quota-probe"


def _prepare(account_id: str, account_home: Path) -> tuple[Path, Path, Path]:
    """The probe's private HOME: the TUI reads `~/.gemini/antigravity-cli`, so
    it never touches the account home the ACP sessions run in (same app dir)."""
    probe = _probe_dir(account_id)
    app = probe / "home" / ".gemini" / rt.APP_DIR
    (app / "cache").mkdir(parents=True, exist_ok=True, mode=0o700)
    token = rt.token_path(account_home)
    shutil.copyfile(token, app / rt.TOKEN_FILE)
    os.chmod(app / rt.TOKEN_FILE, 0o600)
    state = account_home / rt.APP_DIR / "cache" / "acp-auth-state.json"
    if state.is_file():
        shutil.copyfile(state, app / "cache" / "acp-auth-state.json")
    hook = probe / "status_hook.py"
    if not hook.is_file() or hook.read_text() != _HOOK:
        hook.write_text(_HOOK)
    out = probe / "status.json"
    try:
        out.unlink()
    except FileNotFoundError:
        pass
    return probe, hook, out


def _env(probe: Path) -> dict[str, str]:
    env = rt.process_env(probe)  # scrubbed credentials, no browser, file storage
    env.pop("GEMINI_HOME", None)  # the TUI reads ~/.gemini: our private HOME
    env.update({"HOME": str(probe / "home"), "TERM": "xterm-256color",
                "TMPDIR": str(probe / "home" / ".gemini" / rt.APP_DIR / "cache")})
    return env


def _version_tuple(v: Any) -> tuple[int, ...]:
    try:
        return tuple(int(x) for x in str(v).split(".")[:3])
    except ValueError:
        return ()


def usage_buckets(doc: Any) -> dict[str, Any]:
    """`agy usage --json` → {bucket id: {remaining_fraction, reset_time}}, the
    ids the status line uses (`gemini-5h`, `3p-weekly`…). An untouched bucket
    keeps its `1970-…` reset: the hub reads it as no clock running."""
    command = doc.get("command") if isinstance(doc, dict) else None
    data = command.get("data") if isinstance(command, dict) else None
    groups = data.get("groups") if isinstance(data, dict) else None
    buckets: dict[str, Any] = {}
    for group in groups if isinstance(groups, list) else []:
        for b in (group.get("buckets") if isinstance(group, dict) else None) or []:
            if isinstance(b, dict) and isinstance(b.get("id"), str) and b["id"] \
                    and isinstance(b.get("remaining_fraction"), (int, float)):
                reset = b.get("reset_time")
                buckets[b["id"]] = {"remaining_fraction": float(b["remaining_fraction"]),
                                    "reset_time": reset if isinstance(reset, str) else None}
    return buckets


def _json_doc(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        pass
    for line in reversed(text.splitlines()):   # a notice may precede the document
        if line.strip().startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


async def _run_usage(binary: Path, probe: Path) -> Optional[dict[str, Any]]:
    """`agy usage --json` (agy ≥ 1.5.22): the CLI's own quota command, the
    request `/usage` makes. It ignores GEMINI_HOME and reads the token under
    `$HOME/.gemini`: the probe's private HOME. None ⇒ this CLI has no such
    command (the TUI answers instead). Its output never reaches an error."""
    proc = await asyncio.create_subprocess_exec(
        str(binary), "usage", "--json",
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, cwd=str(probe), env=_env(probe),
        start_new_session=True,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=USAGE_TIMEOUT_S)
    except asyncio.TimeoutError:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        await proc.wait()
        return {"ok": False, "reason": "no_quota", "error": "agy usage timed out"}
    finally:
        _prune_logs(probe)
    said = (out + err).decode("utf-8", "replace")
    if proc.returncode != 0:
        low = said.lower()
        if "unexpected argument" in low or "unknown command" in low:
            return None
        if "sign in" in low:
            return {"ok": False, "reason": "logged_out", "error": "agy usage: not signed in"}
        return {"ok": False, "reason": "no_quota", "error": f"agy usage exited {proc.returncode}"}
    buckets = usage_buckets(_json_doc(out.decode("utf-8", "replace")))
    if not buckets:
        return {"ok": False, "reason": "no_quota", "error": "agy usage reported no quota"}
    return {"ok": True, "buckets": buckets, "checked_at": int(time.time() * 1000)}


async def _run_probe(account_id: str) -> dict[str, Any]:
    binary = rt.require_binary()
    home = rt.account_home(account_id)
    if home is None:
        return {"ok": False, "reason": "logged_out", "error": "no Antigravity login for this account on this VPS"}
    probe, hook, out = _prepare(account_id, home)
    if _version_tuple(rt.installed_version()) >= USAGE_MIN_VERSION:
        result = await _run_usage(binary, probe)
        if result is not None:
            return result
    return await _run_tui(probe, hook, out, binary)


async def _run_tui(probe: Path, hook: Path, out: Path, binary: Path) -> dict[str, Any]:
    """agy < 1.5.22: a hidden TUI hands its quota to a `statusLine` hook."""
    command = f"{shlex.quote(sys.executable)} -I {shlex.quote(str(hook))} {shlex.quote(str(out))}"
    settings = json.dumps({"statusLine": {"type": "command", "command": command}})
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    loop = asyncio.get_running_loop()

    def drain() -> None:
        try:
            if not os.read(master, 65536):
                loop.remove_reader(master)
        except OSError:
            loop.remove_reader(master)

    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            str(binary), "--settings", settings,
            stdin=slave, stdout=slave, stderr=slave, cwd=str(probe), env=_env(probe),
            start_new_session=True,  # its hook processes go down with it
        )
        os.close(slave)
        slave = -1
        loop.add_reader(master, drain)
        deadline = time.monotonic() + PROBE_TIMEOUT_S
        while time.monotonic() < deadline and proc.returncode is None:
            if out.is_file():
                try:
                    payload = json.loads(out.read_text())
                except ValueError:
                    payload = None
                if isinstance(payload, dict):
                    if not payload.get("plan_tier"):
                        # The plan joins the payload a refresh later.
                        await asyncio.sleep(1.0)
                        try:
                            payload = json.loads(out.read_text())
                        except ValueError:
                            pass
                    break
            await asyncio.sleep(0.25)
        else:
            payload = None
    finally:
        if proc is not None and proc.returncode is None:
            for sig, wait in ((signal.SIGTERM, 3.0), (signal.SIGKILL, 3.0)):
                try:
                    os.killpg(proc.pid, sig)
                except (ProcessLookupError, PermissionError):
                    break
                try:
                    await asyncio.wait_for(proc.wait(), timeout=wait)
                    break
                except asyncio.TimeoutError:
                    continue
        try:
            loop.remove_reader(master)
        except Exception:
            pass
        for fd in (master, slave):
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
    _prune_logs(probe)
    if not isinstance(payload, dict) or not isinstance(payload.get("quota"), dict):
        return {"ok": False, "reason": "no_quota", "error": "agy reported no quota (signed out, or no network)"}
    buckets: dict[str, Any] = {}
    for key, bucket in payload["quota"].items():
        if isinstance(bucket, dict) and isinstance(bucket.get("remaining_fraction"), (int, float)):
            buckets[str(key)] = {"remaining_fraction": float(bucket["remaining_fraction"]),
                                 "reset_time": bucket.get("reset_time")}
    result: dict[str, Any] = {"ok": True, "buckets": buckets, "checked_at": int(time.time() * 1000)}
    for src, dst in (("plan_tier", "plan"), ("email", "email")):
        if isinstance(payload.get(src), str) and payload[src]:
            result[dst] = payload[src]
    return result


def _prune_logs(probe: Path, keep: int = 5) -> None:
    """Each TUI run leaves a log (and maybe a crash report): keep the newest."""
    app = probe / "home" / ".gemini" / rt.APP_DIR
    for sub in ("log", "crashes"):
        try:
            files = sorted((p for p in (app / sub).iterdir() if p.is_file()),
                           key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            continue
        for old in files[keep:]:
            try:
                old.unlink()
            except OSError:
                pass


async def read_quota(params: dict[str, Any]) -> dict[str, Any]:
    account_id = (params or {}).get("account_profile")
    from . import global_accounts
    if not global_accounts.valid_id(account_id):
        return {"ok": False, "reason": "error", "error": "account_profile required"}
    ok, why = rt.availability()
    if not ok:
        return {"ok": False, "reason": "unavailable", "error": why}
    lock = _locks.setdefault(account_id, asyncio.Lock())
    if lock.locked():
        # One probe per account at a time: a second caller takes its answer.
        async with lock:
            return dict(_last.get(account_id) or {"ok": False, "reason": "busy", "error": "probe in progress"})
    async with lock:
        try:
            result = await _run_probe(account_id)
        except Exception as e:
            result = {"ok": False, "reason": "error", "error": f"{type(e).__name__}: {e}"[:300]}
        _last[account_id] = result
        return result
