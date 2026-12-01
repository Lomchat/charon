"""Edit a session's NATIVE history — the edit modal's source and its save (§14.133).

Daemon RPCs, pure file work on the CLI's own transcript: Claude
`<home>/projects/<slug>/<id>.jsonl`, Codex `<home>/sessions/**/rollout-…-<id>.jsonl`.
The CLI re-reads that file on resume, so an edit there IS an edit of what the
model reads next. The hub puts the session to sleep before `history_edit_apply`:
a live CLI holds its history in memory and would write over the edit.

- `history_edit_read`   → what the model reads on resume (every message since
  the last compaction) as items with ids, plus the file `version`.
- `history_edit_apply`  → rewrites the file in ONE streamed pass into a temp
  file, then renames it over the old one (the old inode stays as a hard-link
  backup), or writes a NEW session from it (`as_new`).
- `history_edit_finish` → drops that backup, or restores it (resume failed).

Invariants:
- Transcripts reach gigabytes: both RPCs STREAM the file, never load it.
- Ids are BYTE OFFSETS of lines. A transcript only grows between read and
  apply (the CLI appends; going to sleep appends too), so `version` pins the
  inode, the size read and a hash of the bytes before it: unchanged ⇒ every
  offset still names the same line, and appended lines are copied as they are.
- Claude: a deleted line's children are re-parented to its parent (the CLI
  walks `parentUuid` from the leaf). A thinking block is never EDITED (its
  signature covers it), only deleted — so is Codex's encrypted reasoning.
- A tool call and its result go together: an orphan is an API error.
- Codex: the app-server's paginated projection (`thread_history_<n>.sqlite`)
  holds BYTE OFFSETS into the old file: the thread's rows are dropped and
  Codex rebuilds them from the new file on the next read.
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import re
import secrets
import time
import uuid as uuid_mod
from pathlib import Path
from typing import Any, Iterator

from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py

TAIL_HASH_BYTES = 64 * 1024
SCAN_CHUNK = 8 * 1024 * 1024
PRESERVED_SCAN_MAX = 64 * 1024 * 1024
EDITABLE_TEXT_MAX = 200_000
PREVIEW_MAX = 4_000
TOOL_INPUT_MAX = 2_000
TOOL_RESULT_MAX = 64_000
RESPONSE_BUDGET = 8 * 1024 * 1024
OLD_TEXT_MAX = 1 << 20
BACKUP_SUFFIX = ".charon-edit-backup"
LIVE_STATUSES = ("thinking", "starting", "active", "failed", "background")

_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_CLAUDE_BOUNDARY = b'"subtype":"compact_boundary"'
# Escaped quotes inside strings never match: only real `parentUuid` keys do.
_PARENT_RE = re.compile(rb'"parentUuid":"([0-9a-fA-F-]{36})"')
_CLAUDE_NOT_TRANSCRIPT = (b'{"type":"api-request', b'{"type":"queue-operation', b'{"type":"cost-state')
_CODEX_COMPACTED = b'"type":"compacted"'
# Harness-written Codex user turns the user never typed.
_CODEX_INJECTIONS = ("<environment_context>", "<user_instructions>", "# AGENTS.md instructions")
# Claude's own echoes of a local slash command (`/compact`…): not typed text.
_CLAUDE_ECHOES = ("<command-name>", "<command-message>", "<local-command-stdout>",
                  "<local-command-stderr>", "<local-command-caveat>")


class EditError(Exception):
    """A refusal the hub shows as is (`reason` is machine-readable)."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


# ── Locating the transcript ─────────────────────────────────────────────────

def _claude_homes(config: dict[str, Any]) -> list[Path]:
    from .account_profiles import config_dir
    homes: list[Path] = []
    env = config.get("env") if isinstance(config.get("env"), dict) else {}
    if isinstance(env.get("CLAUDE_CONFIG_DIR"), str) and env["CLAUDE_CONFIG_DIR"]:
        homes.append(Path(env["CLAUDE_CONFIG_DIR"]))
    try:
        homes.append(config_dir("claude", config.get("accountProfile")))
    except ValueError:
        pass
    homes.append(Path(os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")))
    homes.append(Path.home() / ".claude")
    return homes


def _codex_home(config: dict[str, Any]) -> str:
    from .codex_subagent_lifecycle import codex_home
    return codex_home(config)


def locate(kind: str, native_id: str, config: dict[str, Any]) -> str:
    if not isinstance(native_id, str) or not _UUID_RE.match(native_id):
        raise EditError("invalid", "this session has no native transcript id")
    if kind == "claude":
        seen: set[str] = set()
        for home in _claude_homes(config):
            for path in glob.glob(os.path.join(str(home), "projects", "*", f"{native_id}.jsonl")):
                real = os.path.realpath(path)
                if real not in seen and os.path.isfile(real):
                    return path
                seen.add(real)
        raise EditError("missing", "the Claude transcript of this session is not on the VPS")
    if kind == "codex":
        home = _codex_home(config)
        from .codex_subagent_lifecycle import state_db
        db_path = state_db(home)
        if db_path:
            try:
                db = sqlite3.connect("file:" + os.path.abspath(db_path) + "?mode=ro", uri=True, timeout=2)
                try:
                    row = db.execute("SELECT rollout_path FROM threads WHERE id=?", (native_id,)).fetchone()
                finally:
                    db.close()
                if row and isinstance(row[0], str) and os.path.isfile(row[0]):
                    return row[0]
            except sqlite3.Error:
                pass
        for sub in ("sessions", "archived_sessions"):
            for root, _dirs, names in os.walk(os.path.join(home, sub)):
                for name in names:
                    if name.endswith(f"{native_id}.jsonl"):
                        return os.path.join(root, name)
        raise EditError("missing", "the Codex rollout of this session is not on the VPS")
    raise EditError("invalid", f"{kind} sessions cannot be edited")


# ── File helpers ────────────────────────────────────────────────────────────

def _complete_size(path: str, size: int) -> int:
    """The offset just past the last complete line at or before `size`."""
    if size <= 0:
        return 0
    with open(path, "rb") as fh:
        pos = size
        while pos > 0:
            start = max(0, pos - 65536)
            fh.seek(start)
            chunk = fh.read(pos - start)
            i = chunk.rfind(b"\n")
            if i >= 0:
                return start + i + 1
            pos = start
    return 0


def _tail_hash(path: str, size: int) -> str:
    start = max(0, size - TAIL_HASH_BYTES)
    with open(path, "rb") as fh:
        fh.seek(start)
        return hashlib.sha256(fh.read(size - start)).hexdigest()


def _version(path: str) -> dict[str, Any]:
    st = os.stat(path)
    size = _complete_size(path, st.st_size)
    return {"ino": st.st_ino, "size": size, "tail": _tail_hash(path, size)}


def _check_version(path: str, version: Any) -> None:
    if not isinstance(version, dict):
        raise EditError("invalid", "version is required")
    st = os.stat(path)
    size = version.get("size")
    if (st.st_ino != version.get("ino") or not isinstance(size, int) or size < 0
            or st.st_size < size or _tail_hash(path, size) != version.get("tail")):
        raise EditError("stale", "the history changed since it was opened: reopen it")


def _lines(path: str, start: int = 0, end: int | None = None) -> Iterator[tuple[int, bytes]]:
    """(offset, raw line with its newline) from `start`; a last line with no
    newline is yielded too (only `history_edit_apply` copies it, verbatim)."""
    with open(path, "rb") as fh:
        fh.seek(start)
        off = start
        for raw in fh:
            if end is not None and off >= end:
                return
            yield off, raw
            off += len(raw)


def _find_last(path: str, size: int, marker: bytes, accept) -> int | None:
    """Offset of the last line containing `marker` that `accept(obj)` takes,
    scanning backwards in chunks (a transcript can be gigabytes)."""
    with open(path, "rb") as fh:
        pos = size
        carry = b""
        while pos > 0:
            start = max(0, pos - SCAN_CHUNK)
            fh.seek(start)
            buf = fh.read(pos - start) + carry
            idx = len(buf)
            while True:
                idx = buf.rfind(marker, 0, idx)
                if idx < 0:
                    break
                line_start = buf.rfind(b"\n", 0, idx) + 1
                if line_start == 0 and start > 0:
                    break  # cut line: the next chunk sees it whole
                line_end = buf.find(b"\n", idx)
                raw = buf[line_start:line_end if line_end >= 0 else len(buf)]
                try:
                    obj = json.loads(raw)
                except Exception:
                    obj = None
                if isinstance(obj, dict) and accept(obj):
                    return start + line_start
                idx = line_start
            # Keep the head of the chunk (a line cut at `start`) for the next one.
            first_nl = buf.find(b"\n")
            carry = buf[:first_nl + 1] if first_nl >= 0 and start > 0 else b""
            if start > 0 and first_nl < 0:
                carry = buf
            pos = start
    return None


def _write_line(fh, obj: Any) -> None:
    fh.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")


def _ms(ts: Any) -> int | None:
    if not isinstance(ts, str) or not ts:
        return None
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def _clip(text: str, n: int) -> tuple[str, bool]:
    return (text, False) if len(text) <= n else (text[:n], True)


def _blocks_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text") or "" for b in content
                       if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def _text_item(item_id: str, role: str, text: str, ts: int | None, *, editable: bool = True,
               deletable: bool = True) -> dict[str, Any]:
    if len(text) > EDITABLE_TEXT_MAX:
        shown, _ = _clip(text, PREVIEW_MAX)
        return {"id": item_id, "role": role, "text": shown, "clipped": True, "ts": ts,
                "editable": False, "deletable": deletable}
    return {"id": item_id, "role": role, "text": text, "ts": ts,
            "editable": editable, "deletable": deletable}


def _tool_input(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return _clip(text, TOOL_INPUT_MAX)[0]


def _budget(items: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], bool]:
    """Newest items within the response budget (the oldest go first)."""
    total = 0
    keep: list[dict[str, Any]] = []
    for item in reversed(items):
        total += len(item.get("text") or "") + len(item.get("result") or "") + len(item.get("input") or "") + 200
        if total > RESPONSE_BUDGET and keep:
            return list(reversed(keep)), True
        keep.append(item)
    return items, False


# ── Claude ──────────────────────────────────────────────────────────────────

def _claude_boundary(path: str, size: int) -> int | None:
    return _find_last(path, size, _CLAUDE_BOUNDARY,
                      lambda o: o.get("type") == "system" and o.get("subtype") == "compact_boundary"
                      and not o.get("isSidechain"))


def _claude_preserved(path: str, boundary_off: int, boundary: dict[str, Any]) -> list[tuple[int, dict]]:
    """The partial-compaction segment kept verbatim: written BEFORE its
    boundary, spliced after the summary by the CLI on load."""
    meta = boundary.get("compactMetadata") if isinstance(boundary.get("compactMetadata"), dict) else {}
    pm = meta.get("preservedMessages") if isinstance(meta.get("preservedMessages"), dict) else {}
    wanted = {u for u in (pm.get("uuids") or []) if isinstance(u, str) and _UUID_RE.match(u)}
    if not wanted:
        return []
    needles = [f'"uuid":"{u}"'.encode() for u in wanted]
    found: list[tuple[int, dict]] = []
    for off, raw in _lines(path, max(0, boundary_off - PRESERVED_SCAN_MAX), boundary_off):
        if not any(n in raw for n in needles):
            continue
        try:
            obj = json.loads(raw)
        except Exception:
            continue
        if isinstance(obj, dict) and obj.get("uuid") in wanted and obj.get("type") in ("user", "assistant"):
            found.append((off, obj))
    return found


def _claude_items(chain: list[tuple[int, dict]], preserved: set[int]) -> list[dict[str, Any]]:
    """Items in model order. Lines at `preserved` offsets are the partial
    compaction's kept segment: editable, never deleted (the boundary names them)."""
    items: list[dict[str, Any]] = []
    tools: dict[str, dict[str, Any]] = {}
    for off, rec in chain:
        kept = off in preserved
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        content = msg.get("content")
        ts = _ms(rec.get("timestamp"))
        if rec.get("type") == "user":
            if rec.get("isMeta"):
                continue
            if rec.get("isCompactSummary"):
                items.append(_text_item(f"c{off}.-1", "summary", _blocks_text(content), ts, deletable=False))
                continue
            if isinstance(content, str):
                if not content.lstrip().startswith(_CLAUDE_ECHOES):
                    items.append(_text_item(f"c{off}.-1", "user", content, ts, deletable=not kept))
                continue
            if not isinstance(content, list):
                continue
            for b, block in enumerate(content):
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and isinstance(block.get("text"), str):
                    items.append(_text_item(f"c{off}.{b}", "user", block["text"], ts, deletable=not kept))
                elif block.get("type") == "tool_result":
                    tool = tools.get(str(block.get("tool_use_id") or ""))
                    if tool is None or "res" in tool["_ref"]:
                        continue
                    text = _blocks_text(block.get("content"))
                    shown, clipped = _clip(text, TOOL_RESULT_MAX)
                    tool["_ref"]["res"] = (off, b)
                    tool["result"] = shown
                    tool["isError"] = bool(block.get("is_error"))
                    if clipped:
                        tool["resultClipped"] = True
                    tool["editable"] = not kept
            continue
        if rec.get("type") != "assistant" or not isinstance(content, list):
            continue
        for b, block in enumerate(content):
            if not isinstance(block, dict):
                continue
            t = block.get("type")
            if t == "text" and isinstance(block.get("text"), str):
                items.append(_text_item(f"c{off}.{b}", "assistant", block["text"], ts, deletable=not kept))
            elif t in ("thinking", "redacted_thinking"):
                text = block.get("thinking") if isinstance(block.get("thinking"), str) else ""
                shown, _ = _clip(text, PREVIEW_MAX * 4)
                items.append({"id": f"c{off}.{b}", "role": "thinking", "text": shown, "ts": ts,
                              "editable": False, "deletable": not kept})
            elif t == "tool_use" and isinstance(block.get("id"), str):
                tool = {"id": "", "role": "tool", "name": str(block.get("name") or "tool"),
                        "input": _tool_input(block.get("input")), "ts": ts,
                        "editable": False, "deletable": not kept, "_ref": {"call": (off, b)}}
                tools[block["id"]] = tool
                items.append(tool)
    for tool in tools.values():
        call = tool["_ref"]["call"]
        res = tool["_ref"].get("res", (-1, -1))
        tool["id"] = f"t{call[0]}.{call[1]}.{res[0]}.{res[1]}"
        if "res" not in tool["_ref"]:
            tool["editable"] = False
        del tool["_ref"]
    return items


def _claude_read(path: str) -> dict[str, Any]:
    version = _version(path)
    size = version["size"]
    boundary_off = _claude_boundary(path, size)
    start = boundary_off or 0
    recs: dict[str, tuple[int, Any, dict | None]] = {}
    leaf: str | None = None
    boundary: dict | None = None
    for off, raw in _lines(path, start, size):
        if raw.startswith(b'{"type":"api-request'):
            continue
        try:
            obj = json.loads(raw)
        except Exception:
            continue
        if not isinstance(obj, dict) or not isinstance(obj.get("uuid"), str) or obj.get("isSidechain"):
            continue
        t = obj.get("type")
        if off == boundary_off:
            boundary = obj
        keep = obj if t in ("user", "assistant") else None
        recs[obj["uuid"]] = (off, obj.get("parentUuid"), keep)
        if t in ("user", "assistant"):
            leaf = obj["uuid"]
    chain: list[tuple[int, dict]] = []
    seen: set[str] = set()
    cur = leaf
    while isinstance(cur, str) and cur in recs and cur not in seen:
        seen.add(cur)
        off, parent, obj = recs[cur]
        if obj is not None:
            chain.append((off, obj))
        cur = parent
    chain.reverse()
    preserved = _claude_preserved(path, boundary_off, boundary) if boundary_off is not None and boundary else []
    # After the summary (or first), like the CLI splices them on load.
    at = next((i + 1 for i, (_o, r) in enumerate(chain) if r.get("isCompactSummary")), 0) if preserved else 0
    items = _claude_items(chain[:at] + preserved + chain[at:], {off for off, _ in preserved})
    items, truncated = _budget(items)
    return {"ok": True, "kind": "claude", "version": version, "compacted": boundary_off is not None,
            "truncated": truncated, "items": items}


def _parse_ids(edits: list[Any], deletes: list[Any]) -> tuple[dict[str, str], set[str]]:
    edit_map: dict[str, str] = {}
    for e in edits or []:
        if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not isinstance(e.get("text"), str):
            raise EditError("invalid", "each edit needs an id and a text")
        edit_map[e["id"]] = e["text"]
    delete_set = {d for d in deletes or [] if isinstance(d, str)}
    if not edit_map and not delete_set:
        raise EditError("invalid", "nothing to change")
    if set(edit_map) & delete_set:
        raise EditError("invalid", "an item cannot be both edited and deleted")
    return edit_map, delete_set


def _claude_plan(edit_map: dict[str, str], delete_set: set[str]) -> dict[int, list[tuple]]:
    """offset → [(op, block, payload, item_id)], op ∈ edit|delete|edit_result."""
    plan: dict[int, list[tuple]] = {}

    def add(off: int, op: tuple) -> None:
        plan.setdefault(off, []).append(op)

    for item_id, text in edit_map.items():
        m = re.fullmatch(r"c(\d+)\.(-?\d+)", item_id)
        if m:
            add(int(m.group(1)), ("edit", int(m.group(2)), text, item_id))
            continue
        m = re.fullmatch(r"t(\d+)\.(\d+)\.(\d+)\.(\d+)", item_id)
        if m:
            add(int(m.group(3)), ("edit_result", int(m.group(4)), text, item_id))
            continue
        raise EditError("invalid", f"unknown item {item_id}")
    for item_id in delete_set:
        m = re.fullmatch(r"c(\d+)\.(-?\d+)", item_id)
        if m:
            add(int(m.group(1)), ("delete", int(m.group(2)), None, item_id))
            continue
        m = re.fullmatch(r"t(\d+)\.(\d+)\.(-?\d+)\.(-?\d+)", item_id)
        if m:
            add(int(m.group(1)), ("delete", int(m.group(2)), "tool_use", item_id))
            if int(m.group(3)) >= 0:
                add(int(m.group(3)), ("delete", int(m.group(4)), "tool_result", item_id))
            continue
        raise EditError("invalid", f"unknown item {item_id}")
    return plan


def _claude_apply_line(obj: dict, ops: list[tuple], changes: list[dict], pairs: dict[str, str]) -> bool:
    """Apply one line's ops in place; True = the line is now empty (drop it)."""
    msg = obj.get("message")
    if not isinstance(msg, dict):
        raise EditError("stale", "an edited line is not a message any more: reopen the history")
    role = "user" if obj.get("type") == "user" else "assistant"
    ts = _ms(obj.get("timestamp"))
    content = msg.get("content")
    drop_blocks: set[int] = set()
    for op, block, payload, item_id in ops:
        if block == -1:
            if not isinstance(content, str):
                raise EditError("stale", "an edited message changed shape: reopen the history")
            kind = "summary" if obj.get("isCompactSummary") else role
            if op == "edit":
                changes.append(_change("edit", kind, content, payload, ts, uuid=obj.get("uuid")))
                msg["content"] = payload
                content = payload
            elif op == "delete":
                if obj.get("isCompactSummary"):
                    raise EditError("invalid", "the compaction summary can be edited, not deleted")
                changes.append(_change("delete", kind, content, None, ts, uuid=obj.get("uuid")))
                return True
            continue
        if not isinstance(content, list) or not 0 <= block < len(content) or not isinstance(content[block], dict):
            raise EditError("stale", "an edited message changed shape: reopen the history")
        b = content[block]
        t = b.get("type")
        if op == "edit":
            if t != "text":
                raise EditError("invalid", "only text can be edited (reasoning can only be deleted)")
            changes.append(_change("edit", role, b.get("text") or "", payload, ts, uuid=obj.get("uuid")))
            b["text"] = payload
        elif op == "edit_result":
            if t != "tool_result":
                raise EditError("stale", "a tool result moved: reopen the history")
            old = _blocks_text(b.get("content"))
            if isinstance(b.get("content"), list):
                rest = [x for x in b["content"] if not (isinstance(x, dict) and x.get("type") == "text")]
                b["content"] = [{"type": "text", "text": payload}] + rest
            else:
                b["content"] = payload
            changes.append(_change("edit", "tool", old, payload, ts, tool_id=str(b.get("tool_use_id") or "")))
        elif op == "delete":
            expected = payload
            if expected == "tool_use":
                if t != "tool_use":
                    raise EditError("stale", "a tool call moved: reopen the history")
                pairs[item_id] = str(b.get("id") or "")
                changes.append(_change("delete", "tool", "", None, ts, tool_id=str(b.get("id") or "")))
            elif expected == "tool_result":
                if t != "tool_result":
                    raise EditError("stale", "a tool result moved: reopen the history")
                if pairs.get(item_id) not in (None, str(b.get("tool_use_id") or "")):
                    raise EditError("stale", "a tool result does not match its call: reopen the history")
            elif t in ("thinking", "redacted_thinking"):
                changes.append(_change("delete", "thinking", b.get("thinking") or "", None, ts, uuid=obj.get("uuid")))
            elif t == "text":
                changes.append(_change("delete", role, b.get("text") or "", None, ts, uuid=obj.get("uuid")))
            else:
                raise EditError("invalid", "this part of the message cannot be deleted")
            drop_blocks.add(block)
    if drop_blocks:
        msg["content"] = [b for i, b in enumerate(content) if i not in drop_blocks]
        if not msg["content"]:
            return True
    return False


def _change(op: str, role: str, old: str, new: str | None, ts: int | None, **ids: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"op": op, "role": role, "old_sha": _sha(old), "ts": ts}
    if len(old) <= OLD_TEXT_MAX:
        out["old"] = old
    if new is not None:
        out["new"] = new
    out.update({k: v for k, v in ids.items() if v})
    return out


def _claude_rewrite(path: str, version: dict, plan: dict[int, list[tuple]], out_fh,
                    start: int = 0, keep: set[int] | None = None,
                    transform=None) -> list[dict[str, Any]]:
    """Stream `path` from `start` into `out_fh` with `plan` applied. `keep`:
    extra offsets before `start` written first (the preserved segment);
    `transform(obj)` reshapes every written transcript line (as_new)."""
    changes: list[dict[str, Any]] = []
    pairs: dict[str, str] = {}
    removed: dict[str, Any] = {}
    seen_plan: set[int] = set()

    def resolve(parent: Any) -> Any:
        hops = 0
        while isinstance(parent, str) and parent in removed and hops < 100000:
            parent = removed[parent]
            hops += 1
        return parent

    def emit(off: int, raw: bytes) -> None:
        ops = plan.get(off)
        obj = None
        if ops is not None:
            seen_plan.add(off)
            obj = json.loads(raw)
            if _claude_apply_line(obj, ops, changes, pairs):
                if isinstance(obj.get("uuid"), str):
                    removed[obj["uuid"]] = obj.get("parentUuid")
                return
        elif removed and any(m.decode() in removed for m in _PARENT_RE.findall(raw)):
            # A child of a deleted line: the CLI walks parentUuid from the
            # leaf, so a dangling one would cut every message before it.
            obj = json.loads(raw)
        if obj is not None and obj.get("parentUuid") in removed:
            obj["parentUuid"] = resolve(obj["parentUuid"])
        if transform is not None:
            if raw.startswith(_CLAUDE_NOT_TRANSCRIPT):
                return  # request logs, never part of a fresh transcript
            if obj is None:
                try:
                    obj = json.loads(raw)
                except Exception:
                    return
            obj = transform(obj)
            if obj is not None:
                _write_line(out_fh, obj)
            return
        if obj is not None:
            _write_line(out_fh, obj)
        else:
            out_fh.write(raw if raw.endswith(b"\n") else raw + b"\n")

    if keep:
        for off, raw in _lines(path, max(0, min(keep)), start):
            if off in keep:
                emit(off, raw)
    for off, raw in _lines(path, start):
        emit(off, raw)
    missing = set(plan) - seen_plan
    if missing:
        raise EditError("stale", "an edited line is gone: reopen the history")
    return changes


def _claude_as_new(path: str, version: dict, plan: dict[int, list[tuple]], title: str) -> tuple[str, list[dict]]:
    """A NEW transcript next to the old one: the live context only (from the
    last compaction), every uuid remapped like the SDK's own fork."""
    size = version["size"]
    boundary_off = _claude_boundary(path, size)
    start = boundary_off or 0
    keep: set[int] = set()
    if boundary_off is not None:
        for off, raw in _lines(path, boundary_off, boundary_off + 1):
            boundary = json.loads(raw)
            keep = {off for off, _ in _claude_preserved(path, boundary_off, boundary)}
    if any(off < start and off not in keep for off in plan):
        raise EditError("stale", "an edited line is before the last compaction: reopen the history")
    new_id = str(uuid_mod.uuid4())
    mapping: dict[str, str] = {}
    kinds = ("user", "assistant", "attachment", "system")

    def remap(u: Any) -> Any:
        return mapping.get(u) if isinstance(u, str) else None

    def transform(obj: dict) -> dict | None:
        t = obj.get("type")
        if t == "content-replacement":
            obj["sessionId"] = new_id
            return obj
        if t not in kinds or not isinstance(obj.get("uuid"), str) or obj.get("isSidechain"):
            return None
        mapping[obj["uuid"]] = str(uuid_mod.uuid4())
        obj["uuid"] = mapping[obj["uuid"]]
        obj["parentUuid"] = remap(obj.get("parentUuid"))
        if "logicalParentUuid" in obj:
            obj["logicalParentUuid"] = remap(obj.get("logicalParentUuid"))
        obj["sessionId"] = new_id
        for key in ("teamName", "agentName", "slug", "sourceToolAssistantUUID"):
            obj.pop(key, None)
        meta = obj.get("compactMetadata")
        if isinstance(meta, dict):
            seg = meta.get("preservedSegment")
            if isinstance(seg, dict):
                for k in ("headUuid", "anchorUuid", "tailUuid"):
                    if isinstance(seg.get(k), str):
                        seg[k] = mapping.get(seg[k], seg[k])
            pm = meta.get("preservedMessages")
            if isinstance(pm, dict):
                if isinstance(pm.get("anchorUuid"), str):
                    pm["anchorUuid"] = mapping.get(pm["anchorUuid"], pm["anchorUuid"])
                if isinstance(pm.get("uuids"), list):
                    pm["uuids"] = [mapping.get(u, u) for u in pm["uuids"]]
        return obj

    target = os.path.join(os.path.dirname(path), f"{new_id}.jsonl")
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            changes = _claude_rewrite(path, version, plan, fh, start=start, keep=keep, transform=transform)
            now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
            _write_line(fh, {"type": "custom-title", "sessionId": new_id, "customTitle": title,
                             "uuid": str(uuid_mod.uuid4()), "timestamp": now})
            fh.flush()
            os.fsync(fh.fileno())
    except BaseException:
        try:
            os.unlink(target)
        except OSError:
            pass
        raise
    return new_id, changes


# ── Codex ───────────────────────────────────────────────────────────────────

def _codex_kind(d: dict) -> tuple[str | None, dict]:
    t = d.get("type")
    p = d.get("payload")
    if t and isinstance(p, dict):
        return t, p
    if t:
        return "response_item", d
    return None, {}


_CODEX_SKIP = (b'"type":"event_msg"', b'"type":"token_usage_record"', b'"type":"turn_context"',
               b'"type":"world_state"')
_CALL_TYPES = ("function_call", "custom_tool_call", "local_shell_call")
_OUTPUT_TYPES = ("function_call_output", "custom_tool_call_output", "local_shell_call_output")
_MESSAGE_EVENT_ITEMS = ("UserMessage", "AgentMessage", "Reasoning", "userMessage", "agentMessage", "reasoning")


def _codex_message_text(p: dict) -> str:
    return _blocks_text(p.get("content"))


def _codex_visible_user(text: str) -> bool:
    s = text.lstrip()
    return bool(s) and not s.startswith(_CODEX_INJECTIONS)


def _codex_items(entries: list[tuple[str, dict, int | None]]) -> list[dict[str, Any]]:
    """entries = (ref, response item payload, ts) in model order."""
    items: list[dict[str, Any]] = []
    tools: dict[str, dict[str, Any]] = {}
    for ref, p, ts in entries:
        t = p.get("type")
        if t == "message":
            role = p.get("role")
            text = _codex_message_text(p)
            if role == "assistant":
                items.append(_text_item(ref, "assistant", text, ts))
            elif role == "user" and _codex_visible_user(text):
                items.append(_text_item(ref, "user", text, ts))
        elif t == "reasoning":
            parts = [s.get("text") for s in (p.get("summary") or []) if isinstance(s, dict) and isinstance(s.get("text"), str)]
            parts += [c.get("text") for c in (p.get("content") or []) if isinstance(c, dict) and isinstance(c.get("text"), str)]
            shown, _ = _clip("\n\n".join(parts), PREVIEW_MAX * 4)
            items.append({"id": ref, "role": "thinking", "text": shown, "ts": ts,
                          "editable": False, "deletable": True})
        elif t == "compaction":
            items.append({"id": ref, "role": "summary", "text": "", "ts": ts, "encrypted": True,
                          "editable": False, "deletable": False})
        elif t in _CALL_TYPES and isinstance(p.get("call_id"), str):
            if t == "local_shell_call":
                inp: Any = p.get("action")
            else:
                inp = p.get("arguments") if t == "function_call" else p.get("input")
            tool = {"id": "", "role": "tool", "name": str(p.get("name") or t), "input": _tool_input(inp),
                    "ts": ts, "editable": False, "deletable": True, "_call": ref}
            tools[p["call_id"]] = tool
            items.append(tool)
        elif t in _OUTPUT_TYPES and isinstance(p.get("call_id"), str):
            tool = tools.get(p["call_id"])
            if tool is None or "_out" in tool:
                continue
            out = p.get("output")
            text = out if isinstance(out, str) else _blocks_text(out) if isinstance(out, list) else \
                (out.get("content") if isinstance(out, dict) and isinstance(out.get("content"), str) else "")
            shown, clipped = _clip(text or "", TOOL_RESULT_MAX)
            tool["_out"] = ref
            tool["result"] = shown
            tool["editable"] = True
            if clipped:
                tool["resultClipped"] = True
    for tool in tools.values():
        tool["id"] = f"t{tool.pop('_call')}~{tool.pop('_out', '')}"
    return items


def _codex_compacted(path: str, size: int) -> int | None:
    return _find_last(path, size, _CODEX_COMPACTED, lambda o: o.get("type") == "compacted")


def _codex_read(path: str) -> dict[str, Any]:
    version = _version(path)
    size = version["size"]
    comp_off = _codex_compacted(path, size)
    entries: list[tuple[str, dict, int | None]] = []
    for off, raw in _lines(path, comp_off or 0, size):
        # Events and usage records outnumber history items: skip them unparsed.
        if any(t in raw[:120] for t in _CODEX_SKIP):
            continue
        try:
            d = json.loads(raw)
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        kind, p = _codex_kind(d)
        ts = _ms(d.get("timestamp"))
        if kind == "compacted" and off == comp_off:
            for i, item in enumerate(p.get("replacement_history") or []):
                if isinstance(item, dict):
                    entries.append((f"r{off}.{i}", item, ts))
            if isinstance(p.get("message"), str) and p["message"].strip():
                entries.append((f"m{off}", {"type": "message", "role": "summary", "content": p["message"]}, ts))
        elif kind == "response_item":
            entries.append((f"x{off}", p, ts))
    items = _codex_items(entries)
    # A local compaction's own summary text (`message`): editable, not deletable.
    for ref, p, ts in entries:
        if p.get("role") == "summary":
            items.insert(0, _text_item(ref, "summary", p["content"], ts, deletable=False))
    items, truncated = _budget(items)
    return {"ok": True, "kind": "codex", "version": version, "compacted": comp_off is not None,
            "truncated": truncated, "items": items}


def _codex_plan(edit_map: dict[str, str], delete_set: set[str]) -> dict[int, list[tuple]]:
    """offset → [(op, index|None, payload, item_id)]: index = replacement
    history slot (`r` refs), None = the whole response item (`x` refs),
    -2 = the compacted record's own `message` (`m` refs)."""
    plan: dict[int, list[tuple]] = {}

    def ref(r: str) -> tuple[int, int | None]:
        m = re.fullmatch(r"x(\d+)", r)
        if m:
            return int(m.group(1)), None
        m = re.fullmatch(r"r(\d+)\.(\d+)", r)
        if m:
            return int(m.group(1)), int(m.group(2))
        m = re.fullmatch(r"m(\d+)", r)
        if m:
            return int(m.group(1)), -2
        raise EditError("invalid", f"unknown item {r}")

    for item_id, text in edit_map.items():
        if item_id.startswith("t"):
            m = re.fullmatch(r"t([^~]+)~(.+)", item_id)
            if not m:
                raise EditError("invalid", "this tool call has no result to edit")
            off, idx = ref(m.group(2))
            plan.setdefault(off, []).append(("edit_result", idx, text, item_id))
        else:
            off, idx = ref(item_id)
            plan.setdefault(off, []).append(("edit", idx, text, item_id))
    for item_id in delete_set:
        if item_id.startswith("t"):
            m = re.fullmatch(r"t([^~]+)~(.*)", item_id)
            if not m:
                raise EditError("invalid", f"unknown item {item_id}")
            off, idx = ref(m.group(1))
            plan.setdefault(off, []).append(("delete", idx, "call", item_id))
            if m.group(2):
                off, idx = ref(m.group(2))
                plan.setdefault(off, []).append(("delete", idx, "output", item_id))
        else:
            off, idx = ref(item_id)
            if idx == -2:
                raise EditError("invalid", "the compaction summary can be edited, not deleted")
            plan.setdefault(off, []).append(("delete", idx, None, item_id))
    return plan


def _set_codex_text(p: dict, text: str) -> None:
    content = p.get("content")
    if not isinstance(content, list):
        p["content"] = [{"type": "output_text" if p.get("role") == "assistant" else "input_text", "text": text}]
        return
    out: list[Any] = []
    placed = False
    for block in content:
        if isinstance(block, dict) and isinstance(block.get("text"), str):
            if not placed:
                out.append({**block, "text": text})
                placed = True
            continue
        out.append(block)
    if not placed:
        out.insert(0, {"type": "output_text" if p.get("role") == "assistant" else "input_text", "text": text})
    p["content"] = out


def _codex_apply_item(p: dict, ops: list[tuple], changes: list[dict], ts: int | None,
                      windows: dict[str, dict], turn_id: str | None) -> bool:
    """One response item (top level or replacement slot); True = drop it."""
    t = p.get("type")
    for op, _idx, payload, _item_id in ops:
        if op == "edit":
            if t != "message" or p.get("role") not in ("user", "assistant"):
                raise EditError("invalid", "only messages can be edited")
            old = _codex_message_text(p)
            _set_codex_text(p, payload)
            changes.append(_change("edit", p["role"], old, payload, ts, item_id=p.get("id"), turn_id=turn_id))
        elif op == "edit_result":
            if t not in _OUTPUT_TYPES:
                raise EditError("stale", "a tool result moved: reopen the history")
            out = p.get("output")
            old = out if isinstance(out, str) else _blocks_text(out) if isinstance(out, list) else ""
            if isinstance(out, list):
                rest = [x for x in out if not (isinstance(x, dict) and isinstance(x.get("text"), str))]
                p["output"] = [{"type": "input_text", "text": payload}] + rest
            elif isinstance(out, dict):
                p["output"] = {**out, "content": payload}
            else:
                p["output"] = payload
            changes.append(_change("edit", "tool", old or "", payload, ts, tool_id=p.get("call_id")))
        elif op == "delete":
            if payload == "call":
                if t not in _CALL_TYPES:
                    raise EditError("stale", "a tool call moved: reopen the history")
                changes.append(_change("delete", "tool", "", None, ts, tool_id=p.get("call_id")))
                windows[str(p.get("call_id"))] = changes[-1]
            elif payload == "output":
                if t not in _OUTPUT_TYPES:
                    raise EditError("stale", "a tool result moved: reopen the history")
                windows.pop(str(p.get("call_id")), None)
            elif t == "reasoning":
                changes.append(_change("delete", "thinking", _reasoning_text(p), None, ts, item_id=p.get("id")))
            elif t == "message" and p.get("role") in ("user", "assistant"):
                changes.append(_change("delete", p["role"], _codex_message_text(p), None, ts,
                                       item_id=p.get("id"), turn_id=turn_id))
            else:
                raise EditError("invalid", "this item cannot be deleted")
            return True
    return False


def _reasoning_text(p: dict) -> str:
    return "\n\n".join(s.get("text") for s in (p.get("summary") or [])
                       if isinstance(s, dict) and isinstance(s.get("text"), str))


def _turn_of(p: dict) -> str | None:
    meta = p.get("internal_chat_message_metadata_passthrough")
    tid = meta.get("turn_id") if isinstance(meta, dict) else None
    return tid if isinstance(tid, str) else None


def _read_at(path: str, off: int) -> dict:
    with open(path, "rb") as fh:
        fh.seek(off)
        raw = fh.readline()
    try:
        obj = json.loads(raw)
    except Exception:
        raise EditError("stale", "an edited line is not readable: reopen the history")
    if not isinstance(obj, dict):
        raise EditError("stale", "an edited line is not readable: reopen the history")
    return obj


def _codex_mirrors(path: str, plan: dict[int, list[tuple]]) -> dict[str, Any]:
    """What the event mirrors (thread/read's source) must follow, known BEFORE
    the pass: Codex logs an answer's event ahead of its response item.
    by_id: assistant message id → new text (None = deleted); by_text: user
    messages (role, old, new, turn); drop_ids: deleted reasoning ids."""
    mirrors: dict[str, Any] = {"by_id": {}, "by_text": [], "drop_ids": set()}
    for off, ops in plan.items():
        d = _read_at(path, off)
        kind, p = _codex_kind(d)
        hist = p.get("replacement_history") if kind == "compacted" and isinstance(p.get("replacement_history"), list) else []
        for op, idx, payload, _item_id in ops:
            item = hist[idx] if kind == "compacted" and isinstance(idx, int) and 0 <= idx < len(hist) else \
                p if kind == "response_item" else None
            if not isinstance(item, dict) or op not in ("edit", "delete"):
                continue
            new = payload if op == "edit" else None
            if item.get("type") == "reasoning" and op == "delete":
                if isinstance(item.get("id"), str):
                    mirrors["drop_ids"].add(item["id"])
            elif item.get("type") == "message" and item.get("role") in ("user", "assistant"):
                if item["role"] == "assistant" and isinstance(item.get("id"), str):
                    mirrors["by_id"][item["id"]] = new
                mirrors["by_text"].append((item["role"], _codex_message_text(item), new, _turn_of(item)))
    return mirrors


def _codex_event(obj: dict, mirrors: dict[str, Any]) -> bool | None:
    """Adjust one event_msg mirror. True = drop, False = rewrite, None = as is."""
    p = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
    pt = p.get("type")
    turn = p.get("turn_id")

    def by_text(role: str, text: str) -> tuple[bool, str | None]:
        for r, old, new, tid in mirrors["by_text"]:
            if r == role and text == old and (not tid or not turn or tid == turn):
                return True, new
        return False, None

    if pt in ("item_completed", "item_started", "item_updated") and isinstance(p.get("item"), dict):
        item = p["item"]
        iid = item.get("id")
        it = item.get("type")
        if iid in mirrors["drop_ids"]:
            return True
        if it in ("AgentMessage", "agentMessage") and iid in mirrors["by_id"]:
            new = mirrors["by_id"][iid]
            if new is None:
                return True
            if isinstance(item.get("content"), list):
                item["content"] = [{"type": "Text", "text": new}]
            if isinstance(item.get("text"), str):
                item["text"] = new
            return False
        if it in ("UserMessage", "userMessage"):
            hit, new = by_text("user", _blocks_text(item.get("content")))
            if hit:
                if new is None:
                    return True
                item["content"] = [{"type": "text", "text": new, "text_elements": []}]
                return False
        return None
    if pt in ("user_message", "agent_message") and isinstance(p.get("message"), str):
        hit, new = by_text("user" if pt == "user_message" else "assistant", p["message"])
        if hit:
            if new is None:
                return True
            p["message"] = new
            return False
        return None
    if pt == "task_complete" and isinstance(p.get("last_agent_message"), str):
        hit, new = by_text("assistant", p["last_agent_message"])
        if hit and new is not None:
            p["last_agent_message"] = new
            return False
    return None


_EVENT_MARKERS = (b"item_completed", b"item_started", b"item_updated", b'"user_message"',
                  b'"agent_message"', b'"task_complete"')


def _codex_rewrite(path: str, plan: dict[int, list[tuple]], out_fh, *, start: int = 0,
                   head_line: bool = False, replace_id: tuple[bytes, bytes] | None = None) -> list[dict]:
    changes: list[dict] = []
    mirrors = _codex_mirrors(path, plan)
    mirrored = bool(mirrors["by_id"] or mirrors["by_text"] or mirrors["drop_ids"])
    # Deleted calls whose output is still ahead: the app-server items they ran.
    windows: dict[str, dict] = {}
    seen_plan: set[int] = set()

    def write(raw: bytes, obj: Any = None) -> None:
        data = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
                if obj is not None else raw if raw.endswith(b"\n") else raw + b"\n")
        if replace_id is not None:
            data = data.replace(replace_id[0], replace_id[1])
        out_fh.write(data)

    if head_line:
        for _off, raw in _lines(path, 0):
            write(raw)
            break
    for off, raw in _lines(path, start):
        ops = plan.get(off)
        if ops is not None:
            seen_plan.add(off)
            d = json.loads(raw)
            kind, p = _codex_kind(d)
            ts = _ms(d.get("timestamp"))
            if kind == "compacted":
                _codex_apply_compacted(p, ops, changes, ts, windows)
                write(raw, d)
                continue
            if kind != "response_item":
                raise EditError("stale", "an edited line is not a history item any more: reopen the history")
            if not _codex_apply_item(p, ops, changes, ts, windows, _turn_of(p)):
                write(raw, d)
            continue
        head = raw[:400]
        if (mirrored or windows) and b'"event_msg"' in head[:120] and any(m in head for m in _EVENT_MARKERS):
            try:
                obj = json.loads(raw)
            except Exception:
                obj = None
            if isinstance(obj, dict):
                if windows:
                    _window_collect(obj, windows)
                verdict = _codex_event(obj, mirrors) if mirrored else None
                if verdict is True:
                    continue
                write(raw, obj if verdict is False else None)
                continue
        write(raw)
    if set(plan) - seen_plan:
        raise EditError("stale", "an edited line is gone: reopen the history")
    return changes


def _codex_apply_compacted(p: dict, ops: list[tuple], changes: list[dict], ts: int | None,
                           windows: dict[str, dict]) -> None:
    """Ops on a compaction record: its `message` (local summary) or the items
    of `replacement_history` — the whole context a resume restarts from.
    `replacement_history_metadata` is a PARALLEL array: it loses the same slots."""
    hist = p.get("replacement_history") if isinstance(p.get("replacement_history"), list) else []
    meta = p.get("replacement_history_metadata") if isinstance(p.get("replacement_history_metadata"), list) else None
    drop: set[int] = set()
    for op in ops:
        idx = op[1]
        if idx == -2:
            if op[0] != "edit":
                raise EditError("invalid", "the compaction summary can be edited, not deleted")
            old = p.get("message") if isinstance(p.get("message"), str) else ""
            p["message"] = op[2]
            changes.append(_change("edit", "summary", old, op[2], ts))
            continue
        if not isinstance(idx, int) or not 0 <= idx < len(hist) or not isinstance(hist[idx], dict):
            raise EditError("stale", "a compacted item moved: reopen the history")
        item = hist[idx]
        if _codex_apply_item(item, [op], changes, ts, windows, _turn_of(item)):
            drop.add(idx)
            if item.get("type") == "message":
                _retained_drop(p, item.get("id"))
        elif item.get("type") == "message" and item.get("role") == "user":
            _retained_text(p, item.get("id"), _codex_message_text(item))
    if drop:
        p["replacement_history"] = [x for i, x in enumerate(hist) if i not in drop]
        if meta is not None and len(meta) == len(hist):
            p["replacement_history_metadata"] = [x for i, x in enumerate(meta) if i not in drop]


def _window_collect(obj: dict, windows: dict[str, dict]) -> None:
    """While a deleted call's output is pending, the app-server items it ran
    (`exec-…`): Charon shows THOSE as tool rows, so the hub deletes them."""
    p = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
    if p.get("type") != "item_completed" or not isinstance(p.get("item"), dict):
        return
    item = p["item"]
    if item.get("type") in _MESSAGE_EVENT_ITEMS or not isinstance(item.get("id"), str):
        return
    for change in windows.values():
        change.setdefault("tool_item_ids", []).append(item["id"])


def _retained_text(p: dict, message_id: Any, text: str) -> None:
    rc = p.get("retained_context")
    if isinstance(rc, dict) and isinstance(rc.get("user_messages"), list):
        for m in rc["user_messages"]:
            if isinstance(m, dict) and m.get("message_id") == message_id:
                m["text"] = text


def _retained_drop(p: dict, message_id: Any) -> None:
    rc = p.get("retained_context")
    if isinstance(rc, dict) and isinstance(rc.get("user_messages"), list):
        rc["user_messages"] = [m for m in rc["user_messages"]
                               if not (isinstance(m, dict) and m.get("message_id") == message_id)]


def _codex_projection_drop(home: str, thread_id: str) -> None:
    """Drop the thread's rows from every paginated projection: they index byte
    offsets of the old file. Codex re-projects the thread from scratch."""
    paths = glob.glob(os.path.join(home, "thread_history_*.sqlite"))
    for path in paths:
        try:
            db = sqlite3.connect(path, timeout=10)
        except sqlite3.Error as e:
            raise EditError("error", f"cannot open Codex's history index: {e}")
        try:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            with db:
                for table in ("thread_items", "thread_turns", "thread_realtime_items",
                              "thread_history_projection_state"):
                    if table in tables:
                        db.execute(f'DELETE FROM "{table}" WHERE thread_id=?', (thread_id,))
        except sqlite3.Error as e:
            raise EditError("error", f"cannot update Codex's history index: {e}")
        finally:
            db.close()


def _uuid7() -> str:
    ms = int(time.time() * 1000)
    b = bytearray(ms.to_bytes(6, "big") + secrets.token_bytes(10))
    b[6] = (b[6] & 0x0F) | 0x70
    b[8] = (b[8] & 0x3F) | 0x80
    return str(uuid_mod.UUID(bytes=bytes(b)))


def _codex_as_new(path: str, version: dict, plan: dict[int, list[tuple]], home: str,
                  old_id: str) -> tuple[str, list[dict]]:
    """A NEW rollout: its session_meta, then everything from the last
    compaction (what a resume rebuilds), the thread id replaced throughout."""
    size = version["size"]
    comp_off = _codex_compacted(path, size)
    start = comp_off or 0
    if any(off < start for off in plan):
        raise EditError("stale", "an edited line is before the last compaction: reopen the history")
    new_id = _uuid7()
    lt = time.localtime()
    directory = os.path.join(home, "sessions", time.strftime("%Y/%m/%d", lt))
    os.makedirs(directory, mode=0o700, exist_ok=True)
    target = os.path.join(directory, time.strftime("rollout-%Y-%m-%dT%H-%M-%S-", lt) + new_id + ".jsonl")
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            changes = _codex_rewrite(path, plan, fh, start=start if start else 0,
                                     head_line=bool(start), replace_id=(old_id.encode(), new_id.encode()))
            fh.flush()
            os.fsync(fh.fileno())
    except BaseException:
        try:
            os.unlink(target)
        except OSError:
            pass
        raise
    return new_id, changes


# ── In-place swap + backup ──────────────────────────────────────────────────

def _backup_path(path: str) -> str:
    return path + BACKUP_SUFFIX


def _swap(path: str, write) -> list[dict]:
    """Write the new content to a temp file beside `path`, then rename it
    over `path`; the old inode survives as the hard-link backup."""
    directory, name = os.path.split(path)
    tmp = os.path.join(directory, f".{name}.charon-edit-tmp")
    st = os.stat(path)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, st.st_mode & 0o777 or 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            changes = write(fh)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chown(tmp, st.st_uid, st.st_gid)
        except OSError:
            pass
        backup = _backup_path(path)
        try:
            os.unlink(backup)
        except FileNotFoundError:
            pass
        os.link(path, backup)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return changes


# ── RPCs ────────────────────────────────────────────────────────────────────

def _params(params: dict) -> tuple[str, str, dict[str, Any]]:
    kind = str(params.get("kind") or "")
    native_id = str(params.get("native_id") or "")
    config = params.get("config") if isinstance(params.get("config"), dict) else {}
    if kind not in ("claude", "codex"):
        raise EditError("invalid", f"{kind or 'this'} sessions cannot be edited")
    return kind, native_id, config


def _guard(fn):
    def run(params: dict, *args: Any) -> dict[str, Any]:
        try:
            return fn(params, *args)
        except EditError as e:
            return {"ok": False, "reason": e.reason, "error": str(e)}
        except FileNotFoundError as e:
            return {"ok": False, "reason": "missing", "error": str(e)}
        except (OSError, ValueError) as e:
            return {"ok": False, "reason": "error", "error": str(e)}
    return run


@_guard
def read(params: dict) -> dict[str, Any]:
    """history_edit_read {kind, native_id, config} → {ok, version, items, compacted, truncated}."""
    kind, native_id, config = _params(params)
    path = locate(kind, native_id, config)
    return _claude_read(path) if kind == "claude" else _codex_read(path)


@_guard
def apply(params: dict, live_status: str | None = None) -> dict[str, Any]:
    """history_edit_apply {kind, native_id, config, version, edits, deletes, as_new?, title?}
    → {ok, native_id, changes, backup}."""
    kind, native_id, config = _params(params)
    as_new = params.get("as_new") is True
    if not as_new and live_status in LIVE_STATUSES:
        raise EditError("running", "put the session to sleep before editing its history")
    path = locate(kind, native_id, config)
    _check_version(path, params.get("version"))
    edit_map, delete_set = _parse_ids(params.get("edits") or [], params.get("deletes") or [])
    version = params["version"]
    if kind == "claude":
        plan = _claude_plan(edit_map, delete_set)
        if any(off >= version["size"] for off in plan):
            raise EditError("stale", "an edited line is not in the history read: reopen it")
        if as_new:
            title = str(params.get("title") or "Edited session")[:200]
            new_id, changes = _claude_as_new(path, version, plan, title)
            return {"ok": True, "native_id": new_id, "changes": changes, "as_new": True}
        changes = _swap(path, lambda fh: _claude_rewrite(path, version, plan, fh))
        return {"ok": True, "native_id": native_id, "changes": changes, "backup": True}
    plan = _codex_plan(edit_map, delete_set)
    if any(off >= version["size"] for off in plan):
        raise EditError("stale", "an edited line is not in the history read: reopen it")
    home = _codex_home(config)
    if as_new:
        new_id, changes = _codex_as_new(path, version, plan, home, native_id)
        return {"ok": True, "native_id": new_id, "changes": changes, "as_new": True}
    changes = _swap(path, lambda fh: _codex_rewrite(path, plan, fh))
    try:
        _codex_projection_drop(home, native_id)
    except EditError:
        # An index of the old offsets over the new file reads garbage: put
        # the old file back, the two agree again.
        os.replace(_backup_path(path), path)
        raise
    return {"ok": True, "native_id": native_id, "changes": changes, "backup": True}


@_guard
def finish(params: dict) -> dict[str, Any]:
    """history_edit_finish {kind, native_id, config, restore} → {ok, restored}."""
    kind, native_id, config = _params(params)
    path = locate(kind, native_id, config)
    backup = _backup_path(path)
    if not os.path.exists(backup):
        return {"ok": True, "restored": False, "missing": True}
    if params.get("restore") is True:
        os.replace(backup, path)
        if kind == "codex":
            _codex_projection_drop(_codex_home(config), native_id)
        return {"ok": True, "restored": True}
    os.unlink(backup)
    return {"ok": True, "restored": False}


__all__ = ["read", "apply", "finish", "locate", "EditError"]
