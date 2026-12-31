"""Whether a Codex sub-agent still works (§14.91, §14.93).

The parent's stream reports a sub-agent's end (`SubAgentActivity` kind
`completed`) only while the PARENT's turn runs: one that ends after that turn
is routed to a turn handle that no longer exists, and nothing says it. Its own
rollout is the durable receipt: the LAST lifecycle event it wrote
(`task_started` / `task_complete` / `turn_aborted`), the same evidence the hub
reads (lib/server/hub/codexBgState.ts). Missing, partial or changing evidence
is UNKNOWN (None), never "finished".
"""
from __future__ import annotations

import datetime
import glob
import json
import os
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py
from typing import Any

from .account_profiles import profile_env

TAIL_BYTES = 1024 * 1024
_STATUS = {"task_started": "running", "task_complete": "completed", "turn_aborted": "killed"}
_MARKERS = (b'"task_started"', b'"task_complete"', b'"turn_aborted"')


def codex_home(config: dict[str, Any] | None) -> str:
    """The CODEX_HOME a session with this provider config runs under."""
    config = config if isinstance(config, dict) else {}
    env = dict(config.get("env") or {})
    env.update(profile_env("codex", config.get("accountProfile")) or {})
    return str(env.get("CODEX_HOME") or os.environ.get("CODEX_HOME")
               or os.path.expanduser("~/.codex"))


def ended(seen: dict[str, dict[str, Any]]) -> set[str]:
    """The ids `observe()` found ended: their rollout's last word."""
    return {tid for tid, cache in seen.items()
            if cache.get("obs") is not None and cache["obs"][0] != "running"}


def state_db(codex_home: str) -> str | None:
    """The newest `state_<n>.sqlite`: the thread registry."""
    paths = glob.glob(os.path.join(codex_home, "state_*.sqlite"))
    try:
        return max(paths, key=os.path.getmtime) if paths else None
    except OSError:
        return None


def rollout_path(db_path: str, parent_id: str, task_id: str) -> str | None:
    """`task_id`'s rollout file, only if it descends from `parent_id`."""
    uri = "file:" + os.path.abspath(db_path) + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=2)
    try:
        tid, seen = task_id, set()
        while tid and tid not in seen and len(seen) < 32:
            seen.add(tid)
            row = db.execute("SELECT source FROM threads WHERE id=?", (tid,)).fetchone()
            if not row:
                return None
            try:
                tid = json.loads(row[0])["subagent"]["thread_spawn"]["parent_thread_id"]
            except (ValueError, TypeError, KeyError):
                return None
            if tid == parent_id:
                row = db.execute("SELECT rollout_path FROM threads WHERE id=?",
                                 (task_id,)).fetchone()
                return row[0] if row and isinstance(row[0], str) and row[0] else None
        return None
    finally:
        db.close()


def file_key(path: str) -> tuple[int, int, int] | None:
    """What changes whenever the rollout does (inode, size, mtime)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_ino, st.st_size, st.st_mtime_ns


def running_turn(path: str) -> str | None:
    """The id of the turn a sub-agent is in, else None. Read back to its last
    lifecycle event, however far (a long turn writes megabytes after it)."""
    try:
        with open(path, "rb") as f:
            end, carry = os.fstat(f.fileno()).st_size, b""
            while end > 0:
                start = max(0, end - TAIL_BYTES)
                f.seek(start)
                data = f.read(end - start) + carry
                lines = data.split(b"\n")
                # The first line may start in the previous block.
                carry = lines.pop(0) if start else b""
                for line in reversed(lines):
                    if not any(m in line for m in _MARKERS):
                        continue
                    try:
                        item = json.loads(line)
                        payload = item["payload"] if item.get("type") == "event_msg" else {}
                        kind = payload.get("type")
                    except (ValueError, TypeError, KeyError, AttributeError):
                        continue
                    if kind in _STATUS:
                        turn = payload.get("turn_id")
                        return turn if kind == "task_started" and isinstance(turn, str) and turn else None
                end = start
    except OSError:
        return None
    return None


def running_turns(codex_home: str, parent_id: str, task_ids: set[str]) -> dict[str, str]:
    """thread id → running turn id, for those of `task_ids` that descend from
    `parent_id` and work now. Blocking: run it in a thread."""
    db_path = state_db(codex_home)
    out: dict[str, str] = {}
    for task_id in task_ids if db_path else ():
        try:
            path = rollout_path(db_path, parent_id, task_id)
        except sqlite3.Error:
            continue
        turn = running_turn(path) if path else None
        if turn:
            out[task_id] = turn
    return out


def latest(path: str) -> tuple[str, float] | None:
    """(status, unix time) of the last lifecycle event in the rollout's tail:
    running / completed / killed; None when the tail does not say."""
    try:
        with open(path, "rb") as f:
            before = os.fstat(f.fileno())
            offset = max(0, before.st_size - TAIL_BYTES)
            f.seek(offset)
            data = f.read(TAIL_BYTES)
            after = os.fstat(f.fileno())
    except OSError:
        return None
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns) \
            or not data.endswith(b"\n"):
        return None  # being written: ask again
    found = None
    for line in data.splitlines()[1 if offset else 0:]:
        if not any(m in line for m in _MARKERS):
            continue
        try:
            item = json.loads(line)
            if item.get("type") != "event_msg":
                continue
            status = _STATUS.get((item.get("payload") or {}).get("type"))
            if status is None:
                continue
            stamp = datetime.datetime.fromisoformat(
                str(item["timestamp"]).replace("Z", "+00:00")).timestamp()
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
        found = (status, stamp)
    return found


def observe(codex_home: str, parent_id: str,
            caches: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Each sub-agent's `{path, key, obs}` (`obs` = `latest()`), re-reading
    only a rollout that changed since `caches`. Blocking: run it in a thread."""
    out: dict[str, dict[str, Any]] = {}
    db_path: str | None = None
    for task_id, cache in caches.items():
        path = cache.get("path")
        if not path:
            db_path = db_path or state_db(codex_home)
            try:
                path = rollout_path(db_path, parent_id, task_id) if db_path else None
            except sqlite3.Error:
                path = None
            if not path:
                out[task_id] = {"path": None, "key": None, "obs": None}
                continue
        key = file_key(path)
        if key is not None and key == cache.get("key"):
            out[task_id] = dict(cache)
            continue
        out[task_id] = {"path": path, "key": key, "obs": latest(path) if key else None}
    return out


def item_time(item: Any) -> float | None:
    """When a `SubAgentActivity` item happened, on Codex's clock (its rollout
    timestamps' clock), else None."""
    for key in ("started_at_ms", "completed_at_ms"):
        value = getattr(item, key, None)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return value / 1000
    return None


__all__ = ["codex_home", "ended", "file_key", "item_time", "latest", "observe",
           "rollout_path", "running_turn", "running_turns", "state_db"]
