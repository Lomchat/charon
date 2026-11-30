"""The model provider a stored Codex thread is bound to (§14.131).

Codex refuses to resume a thread under another model provider ("Cannot change
this thread's model provider … on resume"): its history carries items only
that provider can read (encrypted reasoning, response ids). The thread
registry (`state_<n>.sqlite`, `threads.model_provider`) names the provider
BEFORE a resume is attempted, so a connection moving to or from a custom
endpoint opens a fresh thread instead of failing. Unreadable or absent
evidence = unknown (None): the resume goes ahead as before.
"""
from __future__ import annotations

import os
from typing import Any

from .codex_subagent_lifecycle import codex_home, state_db
from .endpoint_runtime import endpoint_of
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py

# The provider id every custom-endpoint session runs under (endpoint_runtime).
CUSTOM_PROVIDER = "charon_custom"


def asked_provider(config: dict[str, Any] | None) -> str | None:
    """The provider a session with this config asks Codex for; None = the
    box's default (its own config.toml)."""
    config = config if isinstance(config, dict) else {}
    if endpoint_of(config):
        return CUSTOM_PROVIDER
    value = config.get("modelProvider", config.get("model_provider"))
    return value if isinstance(value, str) and value else None


def bound_provider(home: str, thread_id: str) -> str | None:
    path = state_db(home)
    if not path or not thread_id:
        return None
    try:
        db = sqlite3.connect("file:" + os.path.abspath(path) + "?mode=ro", uri=True, timeout=2)
        try:
            row = db.execute("SELECT model_provider FROM threads WHERE id=?",
                             (thread_id,)).fetchone()
        finally:
            db.close()
    except sqlite3.Error:
        return None
    return row[0] if row and isinstance(row[0], str) and row[0] else None


def mismatch(config: dict[str, Any] | None, thread_id: str) -> tuple[str, str] | None:
    """(bound, asked) when Codex would refuse to resume `thread_id` under this
    config. The box's default provider is unknown here, but it is never
    Charon's custom one: only leaving that one is a known mismatch."""
    bound = bound_provider(codex_home(config), thread_id)
    if bound is None:
        return None
    asked = asked_provider(config)
    if asked is None:
        return (bound, "default") if bound == CUSTOM_PROVIDER else None
    return (bound, asked) if bound != asked else None


__all__ = ["CUSTOM_PROVIDER", "asked_provider", "bound_provider", "mismatch"]
