"""Per-request cache counters of an agy turn, read from agy's own log.

ACP reports one total per turn (`usage` on the prompt's answer). The session
log `conversations/<id>.db` keeps one `gen_metadata` row per model request, a
protobuf whose shape is NOT documented: whatever does not parse, or counts more
than the total agy reported, yields None and the turn goes without
`turn_cache` (prompt_cache.py). Main thread only: a sub-agent has its own log.
The request of a compaction is in the total and never in the log.

agy >= 1.6 also sends `turnUsage` (`usage_update._meta.antigravity`): the
turn's counters SO FAR, one frame per model request. Their differences are the
requests (`from_turn_usage`), without reading the private log; the log stays
the fallback for older agy.
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Iterator, Optional

from . import prompt_cache
from .sqlite_compat import sqlite3  # never a bare import: see sqlite_compat.py

# gen_metadata.data: 1 = the request, 1.4 = its usage, 1.19 = its model id.
_REQUEST, _USAGE, _MODEL = 1, 4, 19
# 1.4: tokens neither read nor written, output (thoughts included), written, read.
_UNCACHED, _OUTPUT, _WRITTEN, _READ = 2, 3, 4, 5


def _varint(buf: bytes, i: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        byte = buf[i]
        i += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, i
        shift += 7
        if shift > 63:
            raise ValueError("varint too long")


def _fields(buf: bytes) -> Iterator[tuple[int, Any]]:
    i = 0
    while i < len(buf):
        key, i = _varint(buf, i)
        wire = key & 7
        if wire == 0:
            value, i = _varint(buf, i)
            yield key >> 3, value
            continue
        if wire == 2:
            size, i = _varint(buf, i)
        elif wire in (1, 5):
            size = 8 if wire == 1 else 4
        else:
            raise ValueError(f"wire type {wire}")
        if i + size > len(buf):
            raise ValueError("truncated")
        yield key >> 3, buf[i:i + size]
        i += size


def parse_request(data: bytes) -> dict[str, Any]:
    """{uncached, output, written, read, model} of one `gen_metadata` row."""
    request = next(v for f, v in _fields(data) if f == _REQUEST and isinstance(v, bytes))
    usage: Optional[bytes] = None
    model = ""
    for field, value in _fields(request):
        if field == _USAGE and isinstance(value, bytes):
            usage = value
        elif field == _MODEL and isinstance(value, bytes):
            model = value.decode("utf-8", "replace")
    if usage is None:
        raise ValueError("no usage")
    counts = {f: v for f, v in _fields(usage) if isinstance(v, int)}
    return {"uncached": counts.get(_UNCACHED, 0), "output": counts.get(_OUTPUT, 0),
            "written": counts.get(_WRITTEN, 0), "read": counts.get(_READ, 0), "model": model}


def _query(path: Path, sql: str, args: tuple = ()) -> list[tuple]:
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=0.2)
    try:
        return db.execute(sql, args).fetchall()
    finally:
        db.close()


def last_request(path: Optional[Path]) -> Optional[int]:
    """Index of the log's newest request: where a turn starts. -1 = none yet;
    None = unreadable (that turn must not count the whole history as its own)."""
    if path is None or not path.is_file():
        return -1
    try:
        newest = _query(path, "SELECT max(idx) FROM gen_metadata")[0][0]
    except sqlite3.Error:
        return None
    return newest if isinstance(newest, int) else -1


def turn_cache(path: Optional[Path], after: Optional[int], *,
               reported_input: int, reported_read: int) -> Optional[dict[str, Any]]:
    """The `turn_cache` of the requests logged past `after`."""
    if path is None or after is None or not path.is_file():
        return None
    try:
        rows = _query(path, "SELECT data FROM gen_metadata WHERE idx > ? ORDER BY idx", (after,))
        requests = [parse_request(bytes(r[0])) for r in rows]
    except (sqlite3.Error, ValueError, IndexError, StopIteration, TypeError):
        return None
    if (sum(r["uncached"] for r in requests) > reported_input
            or sum(r["read"] for r in requests) > reported_read):
        return None
    counted = prompt_cache.new_turn_cache()
    now_ms = int(time.time() * 1000)
    for r in requests:
        # Gemini caches the prompt implicitly up to its end: what was not read
        # from the cache is written to it (it reports no write), as Codex.
        prompt_cache.count_request(counted, read=r["read"], write=r["written"] + r["uncached"],
                                   uncached=0, output=r["output"], now_ms=now_ms)
    if requests and not requests[-1]["model"].startswith("gemini"):
        # agy also serves Claude and GPT-OSS: how long those stay cached is
        # unknown, so the turn is counted and no countdown starts.
        counted["last_request_at"] = None
    return prompt_cache.payload(counted)


_KEYS = ("inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens")


def from_turn_usage(frames: list[dict[str, Any]], *, model: str, reported_input: int,
                    reported_read: int, reported_output: int) -> Optional[dict[str, Any]]:
    """The `turn_cache` of a turn's cumulative `turnUsage` frames, or None
    unless they are consistent: whole counters that never decrease and whose
    last frame IS the total agy reported for the turn."""
    if not frames:
        return None
    prev = dict.fromkeys(_KEYS, 0)
    counted = prompt_cache.new_turn_cache()
    now_ms = int(time.time() * 1000)
    for frame in frames:
        if not isinstance(frame, dict):
            return None
        cur = {}
        for key in _KEYS:
            v = frame.get(key, 0)
            if not isinstance(v, int) or isinstance(v, bool) or v < prev[key]:
                return None
            cur[key] = v
        delta = {k: cur[k] - prev[k] for k in _KEYS}
        prev = cur
        if not any(delta.values()):
            continue  # a repeated frame
        # Same reading as the log: what was not read is written (implicit cache).
        prompt_cache.count_request(counted, read=delta["cachedReadTokens"],
                                   write=delta["cachedWriteTokens"] + delta["inputTokens"], uncached=0,
                                   output=delta["outputTokens"], now_ms=now_ms)
    if (prev["inputTokens"] != reported_input or prev["cachedReadTokens"] != reported_read
            or prev["outputTokens"] != reported_output):
        return None
    if counted["requests"] and not model.startswith("gemini"):
        counted["last_request_at"] = None
    return prompt_cache.payload(counted)
