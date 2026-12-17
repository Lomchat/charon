"""Token usage of this box, read from the CLIs' own transcripts
(CLAUDE.md §14.141): the hub's Usage view.

One RPC, `usage_scan`: read what the Claude and Codex transcripts gained since
the last call and answer ONE compact row per API request — sub-agents and
sessions the hub never knew included. Counters only: ids, times, models, token
counts, the folder and the title. No message text ever leaves the file.

- Work is bounded per call (bytes, rows, seconds) and runs in a niced child
  process (`--usage-scan-worker`): a first pass over tens of GB never holds
  the daemon's GIL. `more` = call again.
- Cursors are committed by the NEXT call (`ack`): a lost answer is read again.
  Rows carry a stable key, so the hub drops what it already has; losing the
  cursor file only costs a re-read.
- The newest files go first. Once a pass completes, files untouched for
  KEEP_S leave the cursor file; one that grows again later is re-read whole.
- A Claude message is written as several lines whose counters grow: the group
  at the end of a file still being written waits for the next call.

Stdlib only.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator

from .sqlite_compat import sqlite3

MAX_BYTES = 256 * 1024 * 1024
#: One file's share of a call, so one cannot blow the row budget.
MAX_SLICE = 128 * 1024 * 1024
MAX_ROWS = 6000
MAX_SECONDS = 20.0
#: A line past this holds an image or a huge tool result, never counters.
MAX_LINE = 64 * 1024 * 1024
#: A file written this recently may still be growing its last message.
SETTLE_S = 600
KEEP_S = 14 * 86400
CALL_TIMEOUT_S = 110
STATE_VERSION = 1
#: A prompt this small costs too little to call its cache miss a restart.
MISS_FLOOR = 50_000

_lock = threading.Lock()


def _home() -> Path:
    return Path(os.environ.get("CHARON_AGENT_HOME") or str(Path.home() / ".charon"))


def _root(kind: str) -> Path:
    var = "CLAUDE_CONFIG_DIR" if kind == "claude" else "CODEX_HOME"
    raw = os.environ.get(var)
    return Path(raw) if raw else Path.home() / f".{kind}"


def _n(v: Any) -> int:
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 0


def _ms(v: Any) -> int | None:
    if not isinstance(v, str):
        return None
    try:
        return int(datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def row_key(s: str) -> int:
    """52 bits of a request's identity: exact in a JSON number."""
    return int(hashlib.sha1(s.encode()).hexdigest()[:13], 16)


def claude_owner(account: Any, org: Any) -> str | None:
    """The hub's `account_key` of a Claude login (accounts/store.ts)."""
    if not account or not org:
        return None
    return hashlib.sha256(json.dumps(["claude", str(account), str(org)],
                                     separators=(",", ":")).encode()).hexdigest()


def codex_owner(account: Any) -> str | None:
    return f"codex:{hashlib.sha256(str(account).encode()).hexdigest()[:32]}" if account else None


# ── One file ─────────────────────────────────────────────────────────────────

def _lines(path: str, offset: int, limit: int) -> Iterator[tuple[int, int, bytes]]:
    """(start, end, line) of the COMPLETE lines from `offset`, about `limit`
    bytes of them."""
    with open(path, "rb") as f:
        if offset:
            f.seek(offset - 1)
            if f.read(1) != b"\n":  # rewritten under us: the caller restarts
                raise ValueError("cursor is not at a line start")
        pos = offset
        while pos - offset < limit:
            line = f.readline(MAX_LINE)
            if not line:
                return
            if not line.endswith(b"\n"):
                if len(line) < MAX_LINE:
                    return  # still being written
                while line and not line.endswith(b"\n"):
                    pos += len(line)
                    line = f.readline(MAX_LINE)
                pos += len(line)
                continue
            yield pos, pos + len(line), line
            pos += len(line)


def _miss(st: dict, i: int, r: int, w: int) -> int:
    """Tokens a request had to write again because the cache was gone."""
    prev, ctx = int(st.get("ctx") or 0), i + r + w
    st["ctx"] = ctx
    if w + i > r and prev > MISS_FLOOR and ctx > 0.6 * prev:
        return min(w + i, prev)
    return 0


def scan_claude(path: str, offset: int, limit: int, st: dict, settled: bool) -> dict:
    """Rows of one Claude transcript from `offset`. `st` (owner, last prompt
    size) carries over between calls; mutated in place."""
    rows: list[list] = []
    meta: dict[str, str] = {}
    cur: dict[str, Any] | None = None  # the message being written, line by line
    end = offset
    held: tuple[int, dict] | None = None

    def close() -> None:
        if not cur:
            return
        u = cur["u"]
        cc = u.get("cache_creation") if isinstance(u.get("cache_creation"), dict) else {}
        h1 = _n(cc.get("ephemeral_1h_input_tokens"))
        w = _n(u.get("cache_creation_input_tokens")) or h1 + _n(cc.get("ephemeral_5m_input_tokens"))
        i, r = _n(u.get("input_tokens")), _n(u.get("cache_read_input_tokens"))
        rows.append([cur["id"], cur["m"], cur["o"], cur["t"], 1 if u.get("speed") == "fast" else 0,
                     i, _n(u.get("output_tokens")), r, max(0, w - h1), h1, _miss(st, i, r, w), cur["from"]])
        # Calls the API made inside this one (the advisor) name their own model.
        for k, it in enumerate(u.get("iterations") or []):
            if isinstance(it, dict) and it.get("type") not in (None, "message") and it.get("model"):
                c2 = it.get("cache_creation") if isinstance(it.get("cache_creation"), dict) else {}
                h2, w2 = _n(c2.get("ephemeral_1h_input_tokens")), _n(it.get("cache_creation_input_tokens"))
                rows.append([f'{cur["id"]}#{k}', str(it["model"]), cur["o"], cur["t"], 0,
                             _n(it.get("input_tokens")), _n(it.get("output_tokens")),
                             _n(it.get("cache_read_input_tokens")), max(0, w2 - h2), h2, 0, cur["from"]])

    for start, stop, line in _lines(path, offset, limit):
        end = stop
        if b'"usage"' in line and b'"assistant"' in line:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            m = e.get("message") if isinstance(e, dict) and e.get("type") == "assistant" else None
            u = m.get("usage") if isinstance(m, dict) else None
            t = _ms(e.get("timestamp")) if isinstance(u, dict) else None
            if not t or m.get("model") in (None, "<synthetic>"):
                continue
            if e.get("cwd"):
                meta.setdefault("cwd", str(e["cwd"]))
            mid = str(m.get("id") or e.get("requestId") or e.get("uuid"))
            if cur and cur["id"] == mid:
                if _n(u.get("output_tokens")) >= _n(cur["u"].get("output_tokens")):
                    cur["u"] = u
                continue
            close()
            held = (start, dict(st))
            # A fork copies its source's lines and says so: they are the source's.
            origin = e.get("forkedFrom")
            cur = {"id": mid, "m": str(m["model"]), "o": st.get("o"), "t": t, "u": u,
                   "from": str(origin.get("sessionId") or "") if isinstance(origin, dict) else ""}
        elif line.startswith(b'{"type":"session-owner"'):
            with contextlib.suppress(ValueError):
                d = json.loads(line)
                st["o"] = claude_owner(d.get("accountUuid"), d.get("organizationUuid")) or st.get("o")
        elif line.startswith((b'{"type":"custom-title"', b'{"type":"ai-title"')):
            with contextlib.suppress(ValueError):
                d = json.loads(line)
                if d.get("customTitle"):
                    meta["title"] = str(d["customTitle"])
                elif d.get("aiTitle"):
                    meta.setdefault("title", str(d["aiTitle"]))
    whole = end - offset < limit
    if cur and held and ((whole and not settled) or (not whole and held[0] > offset)):
        # It may still grow, or the slice cut it: read it again next time.
        end = held[0]
        owner = st.get("o")
        st.clear()
        st.update(held[1])
        if owner:
            st["o"] = owner
    else:
        close()
    return {"rows": rows, "end": end, "whole": whole, "meta": meta, "gauges": []}


def scan_codex(path: str, offset: int, limit: int, st: dict, settled: bool) -> dict:
    """Rows and limit readings of one Codex rollout from `offset`."""
    del settled  # each record is complete when written
    rows: list[list] = []
    gauges: list[list] = []
    end = offset
    for _start, stop, line in _lines(path, offset, limit):
        end = stop
        head = line[:260]
        if b'"session_meta"' in head:
            if st.get("id"):
                continue
            try:
                m = json.loads(line)["payload"]
            except (ValueError, KeyError, TypeError):
                continue
            src = m.get("source")
            st["id"] = str(m.get("id") or "")
            st["sid"] = str(m.get("session_id") or m.get("id") or "")
            st["cwd"] = str(m.get("cwd") or "")
            st["sub"] = 1 if m.get("parent_thread_id") or (isinstance(src, dict) and "subagent" in src) else 0
            # A custom endpoint bills its own key, whatever login was in use.
            st["o"] = ("endpoint" if m.get("model_provider") not in (None, "openai")
                       else codex_owner(m.get("creator_account_id")))
            if m.get("forked_from_id"):
                st["born"] = _ms(m.get("timestamp"))
        elif b'"turn_context"' in head:
            with contextlib.suppress(ValueError, KeyError, TypeError, AttributeError):
                st["m"] = json.loads(line)["payload"].get("model") or st.get("m")
        elif b'"token_usage_record"' in head:
            try:
                e = json.loads(line)
                p, t = e["payload"], _ms(e["timestamp"])
                u = p["usage"]
            except (ValueError, KeyError, TypeError):
                continue
            if not t or not isinstance(u, dict):
                continue
            st["rec"] = 1
            c, w = _n(u.get("cached_input_tokens")), _n(u.get("cache_write_input_tokens"))
            i = max(0, _n(u.get("input_tokens")) - c - w)
            rows.append([str(p.get("response_id") or f'{st.get("id")}:{t}'), str(p.get("model") or st.get("m") or "?"),
                         st.get("o"), t, 0, i, _n(u.get("output_tokens")), c, w, 0, _miss(st, i, c, w), ""])
        elif b'"token_count"' in head:
            try:
                e = json.loads(line)
                p, t = e["payload"], _ms(e["timestamp"])
            except (ValueError, KeyError, TypeError):
                continue
            if not t or not isinstance(p, dict):
                continue
            rl = p.get("rate_limits")
            if isinstance(rl, dict) and rl.get("limit_id") in (None, "codex") and st.get("o") != "endpoint":
                for slot in ("primary", "secondary"):
                    w_ = rl.get(slot)
                    if not isinstance(w_, dict) or not isinstance(w_.get("used_percent"), (int, float)):
                        continue
                    reset = w_.get("resets_at")
                    if not isinstance(reset, (int, float)):
                        rel = w_.get("resets_in_seconds")
                        reset = t / 1000 + rel if isinstance(rel, (int, float)) else None
                    if reset is None:
                        continue
                    g = [_n(w_.get("window_minutes")), float(w_["used_percent"]), int(reset) // 600]
                    if st.get(slot) != g:
                        st[slot] = g
                        gauges.append([st.get("o"), t, g[0], g[1], int(reset)])
            info = p.get("info")
            if st.get("rec") or not isinstance(info, dict):
                continue
            # Older CLIs: the running total and the last round trip. The same
            # total again is a limits update, not a request.
            tot = _n((info.get("total_token_usage") or {}).get("total_tokens"))
            u = info.get("last_token_usage") or {}
            if not tot or tot == st.get("tot"):
                continue
            st["tot"] = tot
            if st.get("born") and t - st["born"] < 1500:
                continue  # a fork's copy of its parent's history
            c, w = _n(u.get("cached_input_tokens")), _n(u.get("cache_write_input_tokens"))
            i = max(0, _n(u.get("input_tokens")) - c - w)
            rows.append([f'{st.get("id")}:{t}:{tot}', str(st.get("m") or "?"), st.get("o"), t, 0,
                         i, _n(u.get("output_tokens")), c, w, 0, _miss(st, i, c, w), ""])
    return {"rows": rows, "end": end, "whole": end - offset < limit,
            "meta": {"cwd": st.get("cwd") or ""}, "gauges": gauges}


# ── The pass ─────────────────────────────────────────────────────────────────

def _walk() -> list[tuple[float, int, str, str]]:
    """(mtime, size, kind, path) of every transcript."""
    out: list[tuple[float, int, str, str]] = []
    for kind, root in (("c", _root("claude") / "projects"), ("x", _root("codex") / "sessions"),
                       ("x", _root("codex") / "archived_sessions")):
        for base, _dirs, files in os.walk(root, onerror=lambda _e: None):
            for name in files:
                if not name.endswith(".jsonl") or name == "journal.jsonl":
                    continue
                path = os.path.join(base, name)
                with contextlib.suppress(OSError):
                    s = os.stat(path)
                    out.append((s.st_mtime, s.st_size, kind, path))
    return out


def _claude_ids(path: str) -> tuple[str, bool]:
    """(session id, is a sub-agent's file): `<project>/<sid>.jsonl`, or
    `<project>/<sid>/subagents/**/agent-<id>.jsonl`."""
    rel = os.path.relpath(path, _root("claude") / "projects").split(os.sep)
    return (rel[1][:-6], False) if len(rel) == 2 else (rel[1] if len(rel) > 2 else rel[0][:-6], True)


def _owner_of(path: str, sid: str, owners: dict[str, str | None]) -> str | None:
    """A sub-agent's file names no login: its session's does, though a fork's
    only after the whole history it copied."""
    if sid not in owners:
        owners[sid] = None
        main = os.path.join(os.sep.join(path.split(os.sep + sid + os.sep)[:1]), sid + ".jsonl")
        with contextlib.suppress(OSError), open(main, "rb") as f:
            for line in f:
                if line.startswith(b'{"type":"session-owner"'):
                    with contextlib.suppress(ValueError):
                        d = json.loads(line)
                        owners[sid] = claude_owner(d.get("accountUuid"), d.get("organizationUuid"))
                        break
    return owners[sid]


def _codex_titles(ids: set[str]) -> dict[str, str]:
    """Titles Codex keeps beside its rollouts (its thread index, then names)."""
    out: dict[str, str] = {}
    if not ids:
        return out
    home = _root("codex")
    for db in sorted(home.glob("state_*.sqlite"))[-1:]:
        con = None
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            for tid, title in con.execute("select id, substr(title, 1, 400) from threads where title != ''"):
                if tid in ids:
                    out[tid] = title
        except sqlite3.Error:
            pass
        finally:
            if con is not None:
                con.close()
    with contextlib.suppress(OSError), open(home / "session_index.jsonl", encoding="utf-8", errors="replace") as f:
        for line in f:
            with contextlib.suppress(ValueError):
                d = json.loads(line)
                if isinstance(d, dict) and d.get("id") in ids and d.get("thread_name"):
                    out[d["id"]] = str(d["thread_name"])
    return out


def _load(path: Path) -> dict:
    try:
        d = json.loads(path.read_text("utf-8"))
        if isinstance(d, dict) and d.get("v") == STATE_VERSION and isinstance(d.get("files"), dict):
            return d
    except (OSError, ValueError):
        pass
    return {"v": STATE_VERSION, "files": {}, "floor": 0.0, "pending": None}


def _save(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")), "utf-8")
    os.replace(tmp, path)


def scan(params: dict, *, max_bytes: int = MAX_BYTES, max_rows: int = MAX_ROWS,
         max_seconds: float = MAX_SECONDS, max_slice: int = MAX_SLICE, now: float | None = None) -> dict:
    state_path = _home() / "usage-scan.json"
    state = _load(state_path)
    files: dict[str, list] = state["files"]
    pending = state.get("pending")
    acked = False
    if pending and params.get("ack") and params["ack"] == pending.get("token"):
        acked = True
        files.update(pending["files"])
        if pending.get("floor"):
            floor = float(pending["floor"])
            state["floor"] = floor
            state["files"] = files = {p: c for p, c in files.items() if c[1] > floor}
    t0, now = time.monotonic(), time.time() if now is None else now
    floor = float(state.get("floor") or 0)
    todo = []
    for mtime, size, kind, path in _walk():
        c = files.get(path)
        if (c is None and mtime <= floor) or (c is not None and c[0] == size and c[1] == mtime):
            continue
        todo.append((mtime, size, kind, path, c))
    # Newest first; a session's own file before its sub-agents'.
    todo.sort(key=lambda x: (-x[0], len(x[3])))

    out_rows: list[list] = []
    gauges: list[list] = []
    sessions: list[list] = []
    s_ix: dict[str, int] = {}
    m_ix: dict[str, int] = {}
    o_ix: dict[str, int] = {}
    owners: dict[str, str | None] = {}
    moved: dict[str, list] = {}
    read = 0
    more = False

    def index(d: dict[str, int], v: str) -> int:
        return d.setdefault(v, len(d))

    for mtime, size, kind, path, c in todo:
        if read >= max_bytes or len(out_rows) >= max_rows or time.monotonic() - t0 > max_seconds:
            more = True
            break
        offset, st = (int(c[2]), dict(c[3])) if c is not None and size >= int(c[2]) else (0, {})
        settled = now - mtime > SETTLE_S
        fn = scan_claude if kind == "c" else scan_codex
        if kind == "c":
            sid, sub = _claude_ids(path)
            if sub and not st.get("o"):
                st["o"] = _owner_of(path, sid, owners)
        budget = min(max_bytes - read, max_slice)
        try:
            try:
                r = fn(path, offset, budget, st, settled)
            except ValueError:
                offset, st = 0, {}
                r = fn(path, 0, budget, st, settled)
        except OSError:
            continue
        read += max(r["end"] - offset, 4096)
        whole = r["whole"]
        # Not at the end yet: keep the size out of the cursor, so the next call
        # sees a difference and goes on. A held last message waits for the file
        # to change or to settle.
        moved[path] = [size if whole and settled else (size if r["end"] >= size else -1), mtime, r["end"], st]
        if not whole:
            more = True
        if kind == "x":
            sid, sub = st.get("sid") or os.path.basename(path)[:-6], bool(st.get("sub"))
        elif st.get("o") and not sub:
            owners[sid] = st["o"]
        for g in r["gauges"]:
            gauges.append([index(o_ix, g[0]) if g[0] else -1, *g[1:]])
        if not r["rows"] and not (r["meta"].get("title") and not sub):
            continue
        prov = "claude" if kind == "c" else "codex"

        def session(native: str) -> int:
            key = f"{prov}:{native}"
            if key not in s_ix:
                s_ix[key] = len(sessions)
                sessions.append([prov, native, "", ""])
            return s_ix[key]

        own = session(sid)
        s = sessions[own]
        if not sub or not s[2]:
            s[2] = r["meta"].get("cwd") or s[2]
        if not sub:
            s[3] = (r["meta"].get("title") or s[3])[:400]
        for k, model, owner, t, fast, *counts, origin in r["rows"]:
            out_rows.append([row_key(f"{kind}:{k}"), session(origin) if origin else own, index(m_ix, model[:120]),
                             index(o_ix, owner) if owner else -1, t, 1 if sub else 0, fast, *counts])

    titles = _codex_titles({s[1] for s in sessions if s[0] == "codex" and not s[3]})
    for s in sessions:
        if s[0] == "codex" and not s[3]:
            s[3] = titles.get(s[1], "")
    token = None
    # A finished pass: old files leave the cursors (moved at most daily).
    new_floor = now - KEEP_S if not more and now - KEEP_S - floor > 86400 else None
    state["pending"] = None
    if moved or new_floor:
        token = os.urandom(8).hex()
        state["pending"] = {"token": token, "files": moved, "floor": new_floor}
    if acked or token:
        _save(state_path, state)
    return {"ok": True, "token": token, "more": more, "left": len(todo) - len(moved), "bytes": read,
            "sessions": sessions, "models": list(m_ix), "owners": list(o_ix), "rows": out_rows, "gauges": gauges}


# ── Child process ────────────────────────────────────────────────────────────

def worker_main() -> int:
    """`--usage-scan-worker`: the params on stdin, the answer on stdout."""
    with contextlib.suppress(OSError):
        os.nice(15)
    try:
        res = scan(json.loads(sys.stdin.read() or "{}"))
    except Exception as e:  # noqa: BLE001 — an answer, never a traceback
        res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write(json.dumps(res, separators=(",", ":")))
    sys.stdout.flush()
    return 0


def _worker_cmd() -> tuple[list[str], dict[str, str] | None]:
    pyz = os.path.abspath(sys.argv[0]) if sys.argv and sys.argv[0] else ""
    if pyz.endswith(".pyz") and os.path.isfile(pyz):
        return [sys.executable, pyz, "--usage-scan-worker"], None
    env = dict(os.environ)
    src = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env["PYTHONPATH"] = src + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    return [sys.executable, "-m", "charon_agent", "--usage-scan-worker"], env


def usage_scan(params: dict) -> dict:
    """One bounded step, in a child process; one at a time per agent."""
    if not _lock.acquire(blocking=False):
        return {"ok": True, "busy": True}
    try:
        cmd, env = _worker_cmd()
        p = subprocess.run(cmd, input=json.dumps({"ack": params.get("ack")}).encode(), env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=CALL_TIMEOUT_S, check=False)
        d = json.loads(p.stdout or b"null")
        return d if isinstance(d, dict) else {"ok": False, "error": f"usage scan worker exited {p.returncode}"}
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
    finally:
        _lock.release()
