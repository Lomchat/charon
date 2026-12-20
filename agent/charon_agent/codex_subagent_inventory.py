"""A Codex session's sub-agent inventory from the thread registry (§14.91).

Paginated threads (CLI >= 0.172) are absent from `thread/list`, whatever its
filters, and `thread/metadata/list` carries no agent records for them. The
spawn edges live in the state DB (`thread_spawn_edges`): read them read-only,
then fetch each row with `thread/read` (no turns)."""
from __future__ import annotations

import asyncio
import os
from typing import Any

from .codex_subagent_lifecycle import state_db
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py

MAX_AGENTS = 200
_READ_CONCURRENCY = 8


def descendant_edges(codex_home: str, root_id: str,
                     limit: int = MAX_AGENTS) -> list[tuple[str, int]] | None:
    """`(thread id, depth)` of `root_id`'s spawned descendants in pre-order;
    None when the registry is missing or unreadable. Blocking: run in a thread."""
    path = state_db(codex_home)
    if not path:
        return None
    try:
        db = sqlite3.connect("file:" + os.path.abspath(path) + "?mode=ro",
                             uri=True, timeout=2)
    except sqlite3.Error:
        return None
    try:
        out: list[tuple[str, int]] = []
        seen = {root_id}
        stack = [(root_id, 0)]
        while stack and len(out) < limit:
            parent, depth = stack.pop()
            if parent != root_id:
                out.append((parent, depth))
            kids = [r[0] for r in db.execute(
                "SELECT child_thread_id FROM thread_spawn_edges"
                " WHERE parent_thread_id=? ORDER BY rowid", (parent,))
                if isinstance(r[0], str) and r[0] not in seen]
            seen.update(kids)
            stack.extend((kid, depth + 1) for kid in reversed(kids))
        return out
    except sqlite3.Error:
        return None
    finally:
        db.close()


async def inventory(client: Any, codex_home: str, root_id: str,
                    limit: int = MAX_AGENTS) -> list[tuple[Any, int]] | None:
    """`(Thread row, depth)` per descendant, or None when the registry gives
    nothing (the caller falls back to `thread/list`)."""
    entries = await asyncio.to_thread(descendant_edges, codex_home, root_id, limit)
    if not entries:
        return None
    sem = asyncio.Semaphore(_READ_CONCURRENCY)

    async def read(tid: str) -> Any:
        async with sem:
            try:
                response = await client.thread_read(tid, include_turns=False)
            except Exception:
                return None  # a vanished rollout must not hide its siblings
            return getattr(response, "thread", None)

    threads = await asyncio.gather(*(read(tid) for tid, _ in entries))
    return [(thread, depth) for thread, (_tid, depth) in zip(threads, entries)
            if thread is not None]
