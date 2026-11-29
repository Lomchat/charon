"""Antigravity runtime: the managed `agy` binary, account homes, process env.

Google's Antigravity CLI is one native executable (`antigravity`, a.k.a.
`agy`) that speaks the Agent Client Protocol on stdio (`agy acp`). The hub
installs it below the shared venv (`bootstrap.ts § INSTALL_ANTIGRAVITY`):

    <venv>/antigravity/<version>/antigravity
    <venv>/antigravity/current          ← the active version, one line

Nothing here downloads anything: an absent binary only makes the backend
unavailable, and the next agent update installs it.

Account homes (§14.115). agy keeps its Google sign-in in a token file inside
its GEMINI_HOME and holds the token in memory once started (it never re-reads
the file), so the hub cannot refresh for it: each account home carries the
FULL token the hub pushed, and agy refreshes it locally. Google refresh tokens
do not rotate, so two boxes refreshing the same login never invalidate each
other — the race that made Claude's hub-only refresh necessary does not exist.

Conversations are SHARED between every account home and the human's own CLI:
the store directories are links into `~/.gemini/antigravity-cli/`, so any
account resumes any conversation and `agy --resume` in a terminal sees what
Charon ran — the same rule as Claude's history (`global_accounts.CLAUDE_HISTORY`).
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Optional

APP_DIR = "antigravity-cli"
BINARY_NAME = "antigravity"
TOKEN_FILE = "antigravity-oauth-token"

# Store entries every account home shares with the human's ~/.gemini. Only
# what a conversation needs to list, resume and replay — measured: a home
# holding these four as links resumes a conversation another home started.
# Never the token, the auth cache or the installation id.
SHARED_STORE = ("conversations", "annotations", "brain", "implicit")
# The human's own customizations, read (never written) by every session, like
# Claude's settings and CLAUDE.md: global rules and skills.
SHARED_CONFIG = (
    ("GEMINI.md",), ("AGENTS.md",), ("config", "skills"), ("config", "skills.json"),
    (APP_DIR, "skills"),
)

# Credentials that must never leak into an agy process from the daemon's own
# environment: with any of them set, agy signs in as THAT instead of the account
# the session chose, silently.
_SCRUBBED_ENV = (
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH", "AGY_ADC_AUTH", "GEMINI_HOME", "BROWSER",
)
_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


class AntigravityRuntimeError(RuntimeError):
    """The Antigravity runtime is not usable on this box."""


def managed_root() -> Path:
    """Below the SHARED venv (§14.70): one install serves every hub instance."""
    override = os.environ.get("CHARON_ANTIGRAVITY_ROOT")
    return Path(override) if override else Path(sys.prefix) / "antigravity"


def installed_version() -> Optional[str]:
    try:
        value = (managed_root() / "current").read_text().strip()
    except OSError:
        return None
    return value if _VERSION.fullmatch(value) else None


def binary_path() -> Optional[Path]:
    """The active executable, or None. Read on every call: the update flow
    installs a new version under a running daemon and its runtimes."""
    override = os.environ.get("CHARON_ANTIGRAVITY_BIN")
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
    return False, "the Antigravity CLI is not installed on this VPS (run the agent update)"


def runtime_version() -> Optional[str]:
    return installed_version() if binary_path() is not None else None


def require_binary() -> Path:
    p = binary_path()
    if p is None:
        raise AntigravityRuntimeError(availability()[1])
    return p


# ── homes ────────────────────────────────────────────────────────────────────

def user_gemini() -> Path:
    return Path.home() / ".gemini"


def shared_store() -> Path:
    return user_gemini() / APP_DIR


def _link(target: Path, source: Path) -> None:
    """`target` → `source`, repairing a link that points elsewhere. A REAL
    entry at `target` is left alone: it may hold conversations agy created
    before the link existed, and deleting it would lose them."""
    try:
        if target.is_symlink():
            if os.readlink(target) == str(source):
                return
            target.unlink()
        elif target.exists():
            return
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        target.symlink_to(source)
    except OSError:
        pass


def prepare_home(home: Path) -> Path:
    """Make `home` (a GEMINI_HOME) share the conversation store and the human's
    rules/skills. Re-run before every use, like `prepare_claude`: an entry the
    human creates later reaches every account."""
    app = home / APP_DIR
    for sub in (app, app / "cache", app / "tmp"):
        sub.mkdir(parents=True, exist_ok=True, mode=0o700)
    store = shared_store()
    for name in SHARED_STORE:
        source = store / name
        try:
            source.mkdir(parents=True, exist_ok=True, mode=0o700)
        except OSError:
            continue
        _link(app / name, source)
    for parts in SHARED_CONFIG:
        source = user_gemini().joinpath(*parts)
        target = home.joinpath(*parts)
        if source.exists():
            _link(target, source)
        elif target.is_symlink():
            try:
                target.unlink()  # a dangling link makes agy's own mkdir fail
            except OSError:
                pass
    # The sign-in method agy reads back at start; never a credential.
    state = app / "cache" / "acp-auth-state.json"
    if not state.exists():
        _write_private(state, json.dumps({"methodId": "oauth-personal"}))
    return home


def _write_private(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + f".tmp{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data.encode())
    finally:
        os.close(fd)
    os.replace(tmp, path)


def token_path(home: Path) -> Path:
    return home / APP_DIR / TOKEN_FILE


def write_token(home: Path, token: dict[str, Any]) -> None:
    _write_private(token_path(home), json.dumps(token))


def read_token(home: Path) -> Optional[dict[str, Any]]:
    try:
        data = json.loads(token_path(home).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("token"), dict):
        return None
    tok = data["token"]
    if not (isinstance(tok.get("refresh_token"), str) or isinstance(tok.get("access_token"), str)):
        return None
    return data


def account_home(account_id: Optional[str]) -> Optional[Path]:
    """The prepared GEMINI_HOME of a hub account, or None when this box holds
    no credentials for it. Never a fallback to another login (§14.115)."""
    from . import global_accounts
    if not account_id or not global_accounts.is_global("antigravity", account_id):
        return None
    home = global_accounts.account_dir("antigravity", account_id)
    if read_token(home) is None:
        return None
    return prepare_home(home)


def any_account_home() -> Optional[Path]:
    """A signed-in account home, for box-level reads (catalog, import)."""
    from . import global_accounts
    base = global_accounts.account_dir("antigravity", "0" * 16).parent
    try:
        entries = sorted(base.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return None
    for entry in entries:
        home = account_home(entry.name) if global_accounts.valid_id(entry.name) else None
        if home is not None:
            return home
    return None


# ── process ──────────────────────────────────────────────────────────────────

def process_env(home: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in _SCRUBBED_ENV}
    env.update({
        "GEMINI_HOME": str(home),
        # File storage instead of the OS keyring (one entry shared by every
        # profile on the box). agy honours it only when it believes it runs
        # over SSH, hence the placeholder connection when there is none.
        "AGY_ACP_FORCE_FILE_STORAGE": "1",
        "SSH_CONNECTION": os.environ.get("SSH_CONNECTION") or "127.0.0.1 0 127.0.0.1 0",
        # Charon owns the version (it is on the fleet update axis).
        "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        # Never a browser on a server: a login the session did not ask for
        # must fail, not hang on xdg-open.
        "BROWSER": "/bin/false",
        "TMPDIR": str(home / APP_DIR / "tmp"),
    })
    return env


def acp_argv(home: Path) -> list[str]:
    return [str(require_binary()), "acp", "--gemini-dir", str(home),
            "--app-data-dir", APP_DIR, "--disable-telemetry"]


INITIALIZE_PARAMS: dict[str, Any] = {
    "protocolVersion": 1,
    "clientCapabilities": {
        # Advertising writes swaps agy's diff edits for whole-file client
        # writes, and Charon has no editor to host them: the agent keeps its
        # own file tools, and its diffs reach Charon in the tool updates.
        "fs": {"readTextFile": False, "writeTextFile": False},
        "terminal": False,
        # agy's `ask_question` arrives as an MCP-style form elicitation.
        "elicitation": {"form": {}},
    },
    "clientInfo": {"name": "charon", "version": "1"},
}
