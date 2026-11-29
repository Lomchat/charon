"""A Codex sub-agent's own work, for the background-work reader (§14.91).

Codex reports a sub-agent to its parent only as activity (`SubAgentActivity`):
no output file, no result. Its thread holds what it did — commands and their
output, file changes, tool calls, its messages — so this projects the thread
into the hub's `AgentActivity` entries (lib/subagentActivity.ts).

Two native histories. A PAGINATED thread (current CLIs) lives in
`$CODEX_HOME/thread_history_<n>.sqlite`, projected live by the app-server;
`thread/read` returns NO turns for it, and `thread/items/list` hides the
cursor at the end of the list, so a reader could never poll. It is read
here read-only: ids `<rollout_ordinal>:<n>`, `before` = an ordinal, `after`
= a watermark over created AND updated ordinals (an item updated in place
is re-sent). A LEGACY thread has no rows there (`thread/items/list` is
-32601): its `thread/read` turns are projected whole, ids by item index.

Reasoning never leaves, and tool arguments pass a public key vocabulary only
(never opaque inputs). Messages between agents are encrypted by Codex: there
is nothing to show of them.
"""
from __future__ import annotations

import datetime
import glob
import json
import os
import re
import shlex
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py
from typing import Any

PAGE_ITEMS = 120
TEXT_CAP = 8000
_SAFE_ARGS = ("description", "command", "cmd", "file_path", "path", "pattern",
              "query", "url", "task_id", "target")
_FAILED = ("failed", "declined", "error", "cancelled", "interrupted")


def _iso(value: Any) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    seconds = value / 1000 if value > 1e11 else value
    try:
        return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc) \
            .isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


def _head(text: str, cap: int = TEXT_CAP) -> str:
    return text if len(text) <= cap else text[:cap] + "\n…"


def _tail(text: str, cap: int = TEXT_CAP) -> str:
    """A command's verdict is at the END of its output."""
    return text if len(text) <= cap else "…\n" + text[-cap:]


def _str(v: Any) -> str:
    return v if isinstance(v, str) else ""


def _text(v: Any) -> str:
    """Content blocks → text. Binary blocks (images…) are named, never dumped."""
    if v is None:
        return ""
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        return "\n".join(t for t in (_text(x) for x in v) if t)
    if isinstance(v, dict):
        if isinstance(v.get("text"), str):
            return v["text"]
        if "data" in v or "blob" in v:
            return f"[{v.get('type') or 'binary'}]"
        return json.dumps(v, ensure_ascii=False, default=str)
    return str(v)


def _safe_args(args: Any) -> tuple[str | None, str | None]:
    if not isinstance(args, dict):
        return None, None
    safe = {k: args[k] for k in _SAFE_ARGS if isinstance(args.get(k), str)}
    if not safe:
        return None, None
    return next(iter(safe.values())), json.dumps(safe, indent=2, ensure_ascii=False)


def _shell_body(command: str) -> str:
    """`/bin/bash -lc '<script>'` → `<script>`: what the agent typed."""
    try:
        argv = shlex.split(command)
    except ValueError:
        return command
    if len(argv) == 3 and argv[0].rsplit("/", 1)[-1] in ("bash", "sh", "zsh") \
            and argv[1] in ("-lc", "-c"):
        return argv[2]
    return command


def project_item(key: int, item: dict[str, Any], started_ms: Any = None,
                 completed_ms: Any = None) -> list[dict[str, Any]]:
    """One thread item (v2 JSON, camelCase) → public entries `<key>:<n>`."""
    kind = item.get("type")
    status = _str(item.get("status"))
    at = _iso(item.get("startedAtMs") or started_ms)
    end_at = _iso(item.get("completedAtMs") or completed_ms) or at
    done = status != "inProgress"
    item_id = _str(item.get("id")) or f"item-{key}"

    def call(sub: int, tool_id: str, **fields: Any) -> dict[str, Any]:
        return {"id": f"{key}:{sub}", "kind": "tool", "at": at, "toolId": tool_id,
                **{k: v for k, v in fields.items() if v}}

    def result(sub: int, tool_id: str, content: str, error: bool) -> dict[str, Any]:
        return {"id": f"{key}:{sub}", "kind": "tool_result", "at": end_at,
                "toolId": tool_id, "content": content, "error": error}

    if kind == "commandExecution":
        script = _shell_body(_str(item.get("command")))
        actions = [a for a in (item.get("commandActions") or []) if isinstance(a, dict)]
        file = _str(actions[0].get("path")) if len(actions) == 1 and actions[0].get("type") == "read" else ""
        out = [call(0, item_id, name="Bash", target=_head(script, 300), detail=_head(script),
                    file=file, operation="read" if file else None)]
        if done:
            code = item.get("exitCode")
            code = code if isinstance(code, int) and not isinstance(code, bool) else None
            body = _tail(_str(item.get("aggregatedOutput")))
            if code:
                body = f"{body}\n[exit {code}]" if body else f"[exit {code}]"
            out.append(result(1, item_id, body, status in _FAILED or bool(code)))
        return out

    if kind == "fileChange":
        out = []
        for i, change in enumerate(c for c in (item.get("changes") or []) if isinstance(c, dict)):
            path = _str(change.get("path"))
            tool_id = f"{item_id}#{i}"
            out.append(call(2 * i, tool_id, name="Edit", target=path, file=path,
                            operation="write" if path else None, detail=_head(_str(change.get("diff")))))
            if done:
                change_kind = change.get("kind")
                change_kind = change_kind.get("type") if isinstance(change_kind, dict) else change_kind
                out.append(result(2 * i + 1, tool_id, _str(change_kind) or "update", status in _FAILED))
        return out

    if kind in ("mcpToolCall", "dynamicToolCall"):
        if kind == "mcpToolCall":
            name = f"{_str(item.get('server'))}/{_str(item.get('tool'))}".strip("/")
        else:
            space = _str(item.get("namespace"))
            name = f"{space}/{_str(item.get('tool'))}" if space else _str(item.get("tool"))
        target, detail = _safe_args(item.get("arguments"))
        out = [call(0, item_id, name=name or "tool", target=target, detail=detail)]
        if done:
            if kind == "mcpToolCall":
                err = item.get("error")
                res = item.get("result")
                content = _str(err.get("message")) or "error" if isinstance(err, dict) else \
                    _text(res.get("content") if isinstance(res, dict) else res)
                failed = isinstance(err, dict) or status in _FAILED
            else:
                content = _text(item.get("contentItems"))
                failed = item.get("success") is False or status in _FAILED
            out.append(result(1, item_id, _head(content), failed))
        return out

    if kind == "webSearch":
        action = item.get("action") if isinstance(item.get("action"), dict) else {}
        query = _str(item.get("query")) or _str(action.get("url")) or _str(action.get("query"))
        found = []
        for r in item.get("results") or []:
            if isinstance(r, dict):
                line = " — ".join(str(r[k]) for k in ("title", "url") if r.get(k))
                if line:
                    found.append(line)
        return [call(0, item_id, name="WebSearch", target=query, detail=query),
                result(1, item_id, _head("\n".join(found)), False)]

    if kind == "imageView":
        path = _str(item.get("path"))
        return [call(0, item_id, name="view_image", target=path, file=path,
                     operation="read" if path else None),
                result(1, item_id, path, False)]

    if kind in ("agentMessage", "plan"):
        text = _str(item.get("text"))
        return [{"id": f"{key}:0", "kind": "text", "at": end_at, "content": _head(text)}] if text.strip() else []

    # Reasoning, inter-agent messages (encrypted), lifecycle markers: nothing public.
    return []


# ── Paginated history: the app-server's own SQLite projection ──────────────

def history_db(codex_home: str) -> str | None:
    """The newest `thread_history_<n>.sqlite` (the suffix is its schema line)."""
    found = []
    for path in glob.glob(os.path.join(codex_home, "thread_history_*.sqlite")):
        m = re.search(r"thread_history_(\d+)\.sqlite$", path)
        if m:
            found.append((int(m.group(1)), path))
    return max(found)[1] if found else None


def read_paginated(db_path: str, thread_id: str, *, before: int | None = None,
                   after: int | None = None, limit: int = PAGE_ITEMS) -> dict[str, Any] | None:
    """A page of a paginated thread, or None when the thread has no projection
    here (a legacy thread). One read transaction: page and watermark agree."""
    limit = max(1, min(int(limit), PAGE_ITEMS))
    db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2, isolation_level=None)
    try:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM thread_history_projection_state WHERE thread_id=?",
                          (thread_id,)).fetchone():
            return None
        cols = "rollout_ordinal, updated_at_ordinal, item_json, started_at_ms, completed_at_ms"
        if after is not None:
            rows = db.execute(
                f"SELECT {cols} FROM thread_items WHERE thread_id=? "
                "AND (rollout_ordinal > ? OR updated_at_ordinal > ?) "
                "ORDER BY rollout_ordinal LIMIT ?", (thread_id, after, after, limit + 1)).fetchall()
            more = len(rows) > limit
            rows = rows[:limit]
            # A full page advances by creation only: the rest is read next.
            next_after = max([after] + [r[0] if more else max(r[0], r[1]) for r in rows])
            next_before = None
        else:
            rows = db.execute(
                f"SELECT {cols} FROM thread_items WHERE thread_id=? "
                + ("AND rollout_ordinal < ? " if before is not None else "")
                + "ORDER BY rollout_ordinal DESC LIMIT ?",
                (thread_id, before, limit) if before is not None else (thread_id, limit)).fetchall()
            rows.reverse()
            more = False
            older = rows and db.execute(
                "SELECT 1 FROM thread_items WHERE thread_id=? AND rollout_ordinal < ? LIMIT 1",
                (thread_id, rows[0][0])).fetchone()
            next_before = rows[0][0] if older else None
            mark = db.execute("SELECT max(rollout_ordinal), max(updated_at_ordinal) FROM thread_items "
                              "WHERE thread_id=?", (thread_id,)).fetchone()
            next_after = max(mark[0] or 0, mark[1] or 0)
        db.execute("COMMIT")
    finally:
        db.close()
    entries: list[dict[str, Any]] = []
    for ordinal, _updated, raw, started, completed in rows:
        try:
            item = json.loads(raw)
        except (TypeError, ValueError):
            continue
        if isinstance(item, dict):
            entries.extend(project_item(ordinal, item, started, completed))
    return {"ok": True, "entries": entries, "next_before": next_before,
            "next_after": next_after, "more_after": more, "source": "paginated"}


# ── Legacy history: thread/read turns ──────────────────────────────────────

def read_legacy(turns: list[Any], *, before: int | None = None, after: int | None = None,
                limit: int = PAGE_ITEMS) -> dict[str, Any]:
    """`turns` = thread/read turns as JSON dicts. Ids by item index; an
    unfinished item of a live turn holds `after` until it settles."""
    items: list[tuple[dict[str, Any], bool, Any, Any]] = []
    for turn in turns:
        if not isinstance(turn, dict):
            continue
        live = turn.get("status") == "inProgress"
        for item in turn.get("items") or []:
            if isinstance(item, dict):
                # Legacy items carry no clock: their turn's is the best known.
                items.append((item, live, turn.get("startedAt"), turn.get("completedAt")))
    total = len(items)
    limit = max(1, min(int(limit), PAGE_ITEMS))
    if after is not None:
        start, end = min(after, total), min(total, after + limit)
    else:
        end = total if before is None else max(0, min(before, total))
        start = max(0, end - limit)
    entries: list[dict[str, Any]] = []
    pending = None
    for n in range(start, end):
        item, live, started, completed = items[n]
        entries.extend(project_item(n, item, started, completed))
        if pending is None and live and item.get("status") == "inProgress":
            pending = n
    return {"ok": True, "entries": entries,
            "next_before": start if after is None and start > 0 else None,
            "next_after": end if pending is None else pending,
            "more_after": end < total and pending is None, "source": "legacy"}
