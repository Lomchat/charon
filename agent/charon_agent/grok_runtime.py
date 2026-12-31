"""Grok Build runtime: the managed `grok` binary, account credentials, process env.

Grok Build is one native executable that speaks the Agent Client Protocol on
stdio (`grok agent stdio`). The hub installs it below the shared venv
(`bootstrap.ts § INSTALL_GROK`):

    <venv>/grok/<version>/grok
    <venv>/grok/current          ← the active version, one line

Nothing here downloads anything: an absent binary only makes the backend
unavailable, and the next agent update installs it.

Accounts (§14.115). `~/.grok` (GROK_HOME) is the human's own and is shared by
every account: conversations, skills, settings, so any account resumes any
conversation. Only the sign-in is per account: `GROK_AUTH_PATH` names a file
holding the ACCESS token alone (60 days). The hub keeps the refresh token and
no box can rotate a login behind it.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

BINARY_NAME = "grok"
AUTH_FILE = "auth.json"
# The one entry `grok login` writes in its credential file.
AUTH_KEY = "cursor::session"

# Credentials that must never leak into grok from the daemon's own environment:
# with any of them set it signs in as THAT instead of the session's account.
_SCRUBBED_ENV = (
    "XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "GROK_AUTH_PROVIDER_COMMAND",
    "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_AUTH_TOKEN_FILE", "CURSOR_SERVICE_ACCOUNT_KEY",
    "GROK_CONFIG", "GROK_CONFIG_PATH", "GROK_MODELS_BASE_URL", "GROK_AGENT",
)
_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


class GrokRuntimeError(RuntimeError):
    """The Grok Build runtime is not usable on this box."""


def managed_root() -> Path:
    """Below the SHARED venv (§14.70): one install serves every hub instance."""
    override = os.environ.get("CHARON_GROK_ROOT")
    return Path(override) if override else Path(sys.prefix) / "grok"


def installed_version() -> Optional[str]:
    try:
        value = (managed_root() / "current").read_text().strip()
    except OSError:
        return None
    return value if _VERSION.fullmatch(value) else None


def binary_path() -> Optional[Path]:
    """The active executable, or None. Read on every call: the update flow
    installs a new version under a running daemon and its runtimes."""
    override = os.environ.get("CHARON_GROK_BIN")
    if override:
        p = Path(override)
        return p if p.is_file() and os.access(p, os.X_OK) else None
    version = installed_version()
    if version is None:
        return None
    p = managed_root() / version / BINARY_NAME
    return p if p.is_file() and os.access(p, os.X_OK) else None


def availability() -> "tuple[bool, str]":
    if binary_path() is not None:
        return True, ""
    return False, "the Grok Build CLI is not installed on this VPS (run the agent update)"


def runtime_version() -> Optional[str]:
    return installed_version() if binary_path() is not None else None


def require_binary() -> Path:
    p = binary_path()
    if p is None:
        raise GrokRuntimeError(availability()[1])
    return p


# ── credentials ──────────────────────────────────────────────────────────────

def _write_private(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + f".tmp{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data.encode())
    finally:
        os.close(fd)
    os.replace(tmp, path)


def _iso(ms: Any) -> Optional[str]:
    if not isinstance(ms, (int, float)) or ms <= 0:
        return None
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_auth(directory: Path, creds: dict[str, Any]) -> None:
    """The hub's pushed login as grok's own credential file."""
    token = creds.get("accessToken")
    if not isinstance(token, str) or not token:
        raise ValueError("grok credentials need accessToken")
    entry: dict[str, Any] = {
        "key": token, "auth_mode": "oidc", "email": None,
        "create_time": _iso(creds.get("createdAt")) or _iso(time.time() * 1000),
        "user_id": creds.get("userId"), "coding_data_retention_opt_out": True,
        "oidc_issuer": "https://cursor.com", "api_origin": "https://api2.cursor.sh",
        "expires_at": _iso(creds.get("expiresAt")),
    }
    _write_private(directory / AUTH_FILE, json.dumps({AUTH_KEY: entry}))


def read_auth(directory: Path) -> Optional[dict[str, Any]]:
    """`{accessToken, …}` of a credential file, or None."""
    try:
        entry = json.loads((directory / AUTH_FILE).read_text())[AUTH_KEY]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(entry, dict) or not isinstance(entry.get("key"), str) or not entry["key"]:
        return None
    return {"accessToken": entry["key"], "refreshToken": entry.get("refresh_token"),
            "userId": entry.get("user_id"), "expiresAt": entry.get("expires_at")}


def account_auth(account_id: Optional[str]) -> Optional[Path]:
    """The credential file of a hub account, or None when this box holds none.
    Never a fallback to another login (§14.115)."""
    from . import global_accounts
    if not account_id or not global_accounts.is_global("grok", account_id):
        return None
    directory = global_accounts.account_dir("grok", account_id)
    return directory / AUTH_FILE if read_auth(directory) else None


def any_account_auth() -> Optional[Path]:
    """A signed-in account, for box-level reads (catalog, import)."""
    from . import global_accounts
    base = global_accounts.account_dir("grok", "0" * 16).parent
    try:
        entries = sorted(base.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return None
    for entry in entries:
        found = account_auth(entry.name) if global_accounts.valid_id(entry.name) else None
        if found is not None:
            return found
    return None


# ── process ──────────────────────────────────────────────────────────────────

def process_env(auth: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in _SCRUBBED_ENV}
    env.update({
        "GROK_AUTH_PATH": str(auth),
        # Charon owns the version (it is on the fleet update axis).
        "GROK_DISABLE_AUTOUPDATER": "1",
        # The rules and skills other tools leave on the box are read; their
        # hooks and MCP servers are not Grok's to run.
        "GROK_CLAUDE_HOOKS_ENABLED": "false", "GROK_CURSOR_HOOKS_ENABLED": "false",
        "GROK_CLAUDE_MCPS_ENABLED": "false", "GROK_CURSOR_MCPS_ENABLED": "false",
        # Never a browser on a server: a login the session did not ask for
        # must fail, not hang on xdg-open.
        "BROWSER": "/bin/false",
        "TERM": env.get("TERM") or "dumb",
    })
    return env


def acp_argv() -> list[str]:
    return [str(require_binary()), "--no-auto-update", "agent", "--no-leader", "stdio"]


INITIALIZE_PARAMS: dict[str, Any] = {
    "protocolVersion": 1,
    # Charon has no editor to host file writes: the agent keeps its own tools
    # and its diffs reach Charon in the tool updates.
    "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
    "clientInfo": {"name": "charon", "version": "1"},
}
# A rewind that drops prompts and never touches a file (`force`: do it, not preview it).
REWIND = {"mode": "conversation_only", "force": True}
AUTHENTICATE_PARAMS: dict[str, Any] = {"methodId": "cached_token", "_meta": {"headless": True}}
