"""Claude's auto-memory of a project, for the hub's Memory tab (agent >= 0.163.0).

Claude Code keeps, per project, a folder of Markdown notes it writes itself:
`<CLAUDE_CONFIG_DIR>/projects/<key>/memory/`, one fact per file (a frontmatter
with name, description and type), plus `MEMORY.md`, the index loaded into
every session (its first 200 lines / 25 000 bytes; the notes themselves are
read on demand). Mirrored from the CLI (`defaultKey`/`autoMemoryDirectory`):

- the project is the CANONICAL git root of the session folder (a linked
  worktree counts as its main checkout), else the folder itself;
- `<key>` is that path with every non-alphanumeric character turned into `-`;
- `autoMemoryDirectory` in managed or user settings replaces the whole path.

Computed here rather than asked of a live CLI so a sleeping session, or a
folder with no session at all, answers the same.

Three RPCs:
- `claude_memory {cwd, account?}`: that folder, as the CLI spells it and
  resolved, its notes with their frontmatter, the index's size and links, and
  the instruction files (CLAUDE.md) a session there can load.
- `claude_memory_forget {cwd, account?, file}`: delete one note AND the index
  lines linking to it, so MEMORY.md never points at nothing. The folder is
  recomputed from `cwd`, never taken from the caller.
- `claude_memory_search {cwd, account?, query, scope}` (agent >= 0.164.0):
  every word of `query`, in any order, case and accents ignored, across the
  notes of this project's folder or of every project's (`scope: "all"`).
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
import unicodedata
from typing import Any
from urllib.parse import unquote

from . import account_profiles

INDEX = "MEMORY.md"
# The CLI's cut of the index (what a session actually reads).
INDEX_MAX_LINES = 200
INDEX_MAX_BYTES = 25_000
TYPES = ("user", "feedback", "project", "reference")
MANAGED_DIR = "/etc/claude-code"
_KEY_MAX = 200
_MAX_NOTES = 500
_MAX_DEPTH = 3
_HEAD_BYTES = 16_384
_LINK = re.compile(r"\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")


def _read_json(path: str) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _config_dir(account: Any) -> str:
    return str(account_profiles.config_dir("claude", account))


def _git_root(path: str) -> tuple[str | None, str | None]:
    cur = path
    while True:
        dot = os.path.join(cur, ".git")
        if os.path.lexists(dot):
            return cur, dot
        parent = os.path.dirname(cur)
        if parent == cur:
            return None, None
        cur = parent


def canonical_root(path: str) -> tuple[str, str]:
    """(project root, how it was found): the main checkout of the git repo
    holding `path` ('git'), else `path` itself ('folder')."""
    root, dot = _git_root(path)
    if root is None or dot is None:
        return path, "folder"
    if not os.path.isfile(dot):
        return root, "git"
    # A `.git` FILE: a linked worktree (its gitdir has a `commondir`, the main
    # repo's .git) or a submodule (no commondir: its own root).
    try:
        with open(dot, encoding="utf-8", errors="replace") as f:
            line = f.readline(4096).strip()
        if not line.startswith("gitdir:"):
            return root, "git"
        gitdir = line[len("gitdir:"):].strip()
        gitdir = gitdir if os.path.isabs(gitdir) else os.path.join(root, gitdir)
        common_file = os.path.join(gitdir, "commondir")
        if not os.path.isfile(common_file):
            return root, "git"
        with open(common_file, encoding="utf-8", errors="replace") as f:
            rel = f.readline(4096).strip()
        common = os.path.realpath(rel if os.path.isabs(rel) else os.path.join(gitdir, rel))
        if os.path.basename(common) == ".git":
            return os.path.dirname(common), "git"
    except OSError:
        pass
    return root, "git"


def _djb2_36(text: str) -> str:
    h = 0
    for ch in text:
        h = ((h << 5) - h + ord(ch)) & 0xFFFFFFFF
    if h & 0x80000000:
        h -= 1 << 32
    h = abs(h)
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while True:
        h, r = divmod(h, 36)
        out = digits[r] + out
        if not h:
            return out


def project_key(base: str, projects_dir: str | None = None) -> str:
    key = re.sub(r"[^a-zA-Z0-9]", "-", base)
    if len(key) <= _KEY_MAX:
        return key
    # Past 200 characters the CLI appends a hash of the path; an existing
    # folder with the same prefix is the one it made.
    prefix = key[:_KEY_MAX] + "-"
    if projects_dir:
        try:
            for name in sorted(os.listdir(projects_dir)):
                if name.startswith(prefix):
                    return name
        except OSError:
            pass
    return prefix + _djb2_36(base)


def _setting(config_dir: str, cwd: str, name: str) -> tuple[Any, str | None]:
    """First value of `name` along managed > local > project > user."""
    layers = (
        ("managed", os.path.join(MANAGED_DIR, "managed-settings.json")),
        ("local", os.path.join(cwd, ".claude", "settings.local.json")),
        ("project", os.path.join(cwd, ".claude", "settings.json")),
        ("user", os.path.join(config_dir, "settings.json")),
    )
    for source, path in layers:
        value = _read_json(path).get(name)
        if value is not None:
            return value, source
    return None, None


def locate(cwd: str, account: Any = None) -> dict[str, Any]:
    """Where the auto-memory of a session in `cwd` lives. Raises ValueError."""
    if not isinstance(cwd, str) or not cwd.strip() or "\0" in cwd:
        raise ValueError("cwd required")
    real_cwd = os.path.realpath(os.path.expanduser(cwd))
    config_dir = _config_dir(account)
    enabled_value, _ = _setting(config_dir, real_cwd, "autoMemoryEnabled")
    enabled = enabled_value is not False and os.environ.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "") not in ("1", "true")
    base, via = canonical_root(real_cwd)
    spelled: str | None = None
    # Only managed and user settings may move it: the CLI ignores a checked-in
    # project's `autoMemoryDirectory` (a repo must not redirect writes).
    for source, path in (("managed", os.path.join(MANAGED_DIR, "managed-settings.json")),
                         ("user", os.path.join(config_dir, "settings.json"))):
        custom = _read_json(path).get("autoMemoryDirectory")
        if isinstance(custom, str) and custom.strip():
            custom = os.path.expanduser(custom.strip())
            if os.path.isabs(custom) and "\0" not in custom:
                spelled, via = os.path.normpath(custom), f"setting:{source}"
                break
    key = None
    if spelled is None:
        projects = os.path.join(config_dir, "projects")
        key = project_key(base, projects)
        spelled = os.path.join(projects, key, "memory")
    return {
        "dir": spelled,
        "real_dir": os.path.realpath(spelled),
        "project": base,
        "key": key,
        "via": via,
        "enabled": enabled,
        "config_dir": config_dir,
    }


def _frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Top-level `key: value` pairs (nested ones as `parent.key`) and the body."""
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return {}, text
    out: dict[str, str] = {}
    parent: str | None = None
    end = None
    i = 1
    while i < len(lines):
        line = lines[i]
        if line.strip() == "---":
            end = i
            break
        stripped = line.strip()
        i += 1
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        key, sep, value = stripped.partition(":")
        if not sep:
            continue
        key, value = key.strip(), value.strip()
        if value in (">", "|", ">-", "|-", ">+", "|+"):
            block: list[str] = []
            while i < len(lines) and lines[i].strip() != "---" and (
                    not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > indent):
                block.append(lines[i].strip())
                i += 1
            value = (" " if value.startswith(">") else "\n").join(b for b in block if b)
        elif len(value) >= 2 and value[0] == value[-1] == '"':
            try:
                value = str(json.loads(value))
            except ValueError:
                value = value[1:-1]
        elif len(value) >= 2 and value[0] == value[-1] == "'":
            value = value[1:-1].replace("''", "'")
        if indent == 0:
            parent = key if value == "" else None
            if value:
                out.setdefault(key, value)
        elif parent:
            out.setdefault(f"{parent}.{key}", value)
    if end is None:
        return {}, text
    return out, "\n".join(lines[end + 1:])


def _note(real_dir: str, rel: str) -> dict[str, Any] | None:
    path = os.path.join(real_dir, rel)
    try:
        st = os.stat(path)
        with open(path, "rb") as f:
            head = f.read(_HEAD_BYTES)
    except OSError:
        return None
    text = head.decode("utf-8", "replace")
    meta, body = _frontmatter(text)
    kind = meta.get("type") or meta.get("metadata.type")
    excerpt = " ".join(body.split())[:200]
    return {
        "file": rel,
        "size": st.st_size,
        "mtime": int(st.st_mtime),
        "name": (meta.get("name") or "")[:200] or None,
        "description": (meta.get("description") or "")[:600] or None,
        "type": kind if kind in TYPES else None,
        "origin_session": (meta.get("metadata.originSessionId") or meta.get("originSessionId") or "")[:80] or None,
        "excerpt": excerpt or None,
    }


def _link_target(raw: str) -> str | None:
    target = unquote(raw.split("#", 1)[0].split("?", 1)[0]).strip()
    if not target or re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("/"):
        return None
    norm = os.path.normpath(target)
    if norm.startswith(".."):
        return None
    return norm


def _index(real_dir: str) -> dict[str, Any]:
    path = os.path.join(real_dir, INDEX)
    try:
        with open(path, "rb") as f:
            raw = f.read(1024 * 1024)
    except OSError:
        return {"exists": False, "lines": 0, "bytes": 0, "links": []}
    trimmed = raw.decode("utf-8", "replace").strip()
    links: list[str] = []
    for m in _LINK.finditer(trimmed):
        t = _link_target(m.group(1))
        if t and t not in links:
            links.append(t)
    return {
        "exists": True,
        "lines": trimmed.count("\n") + 1 if trimmed else 0,
        "bytes": len(trimmed),
        "links": links,
    }


def _rules(real_cwd: str, config_dir: str) -> list[dict[str, Any]]:
    """Instruction files a session in `real_cwd` can load, outermost first."""
    found: list[tuple[str, str]] = [
        ("managed", os.path.join(MANAGED_DIR, "CLAUDE.md")),
        ("user", os.path.join(config_dir, "CLAUDE.md")),
    ]
    parts = [p for p in real_cwd.split(os.sep) if p]
    dirs = [os.sep] + [os.sep + os.sep.join(parts[:i]) for i in range(1, len(parts) + 1)]
    for d in dirs:
        found.append(("project", os.path.join(d, "CLAUDE.md")))
        found.append(("project", os.path.join(d, ".claude", "CLAUDE.md")))
        found.append(("local", os.path.join(d, "CLAUDE.local.md")))
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for scope, path in found:
        try:
            if not os.path.isfile(path):
                continue
            real = os.path.realpath(path)
            if real in seen:
                continue
            seen.add(real)
            st = os.stat(real)
        except OSError:
            continue
        out.append({"scope": scope, "path": real, "size": st.st_size, "mtime": int(st.st_mtime)})
    return out


def listing(params: dict[str, Any]) -> dict[str, Any]:
    try:
        where = locate(str(params.get("cwd") or ""), params.get("account"))
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    real_dir = where["real_dir"]
    real_cwd = os.path.realpath(os.path.expanduser(str(params.get("cwd"))))
    out: dict[str, Any] = {"ok": True, **where, "rules": _rules(real_cwd, where["config_dir"])}
    out.pop("config_dir", None)
    if not os.path.isdir(real_dir):
        return {**out, "exists": False, "notes": [], "index": _index(real_dir), "truncated": False}
    notes: list[dict[str, Any]] = []
    truncated = False
    for dirpath, dirnames, filenames in os.walk(real_dir):
        rel_dir = os.path.relpath(dirpath, real_dir)
        depth = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".")) if depth < _MAX_DEPTH else []
        for name in sorted(filenames):
            if name.startswith(".") or not name.lower().endswith(".md"):
                continue
            rel = name if rel_dir == "." else os.path.join(rel_dir, name)
            if rel == INDEX:
                continue
            if len(notes) >= _MAX_NOTES:
                truncated = True
                break
            note = _note(real_dir, rel)
            if note:
                notes.append(note)
    index = _index(real_dir)
    linked = set(index["links"])
    for note in notes:
        note["in_index"] = note["file"] in linked
    present = {n["file"] for n in notes}
    index["dangling"] = [l for l in index["links"] if l.lower().endswith(".md") and l not in present
                         and not os.path.exists(os.path.join(real_dir, l))]
    index["max_lines"] = INDEX_MAX_LINES
    index["max_bytes"] = INDEX_MAX_BYTES
    notes.sort(key=lambda n: -n["mtime"])
    return {**out, "exists": True, "notes": notes, "index": index, "truncated": truncated}


def _valid_note(file: Any) -> str | None:
    if not isinstance(file, str) or not file or "\0" in file or len(file) > 1024:
        return None
    norm = os.path.normpath(file)
    if os.path.isabs(norm) or norm.startswith("..") or norm == ".":
        return None
    if any(part.startswith(".") for part in norm.split(os.sep)):
        return None
    if not norm.lower().endswith(".md") or norm == INDEX:
        return None
    return norm


def _atomic_write(path: str, text: str) -> None:
    directory = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".memory-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
            f.write(text)
        try:
            os.chmod(tmp, os.stat(path).st_mode & 0o7777)
        except OSError:
            pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def forget(params: dict[str, Any]) -> dict[str, Any]:
    try:
        where = locate(str(params.get("cwd") or ""), params.get("account"))
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    rel = _valid_note(params.get("file"))
    if rel is None:
        return {"ok": False, "error": "not a memory note"}
    real_dir = where["real_dir"]
    target = os.path.join(real_dir, rel)
    if os.path.islink(target) or not os.path.isfile(target):
        return {"ok": False, "error": "no such note"}
    try:
        os.unlink(target)
    except OSError as e:
        return {"ok": False, "error": str(e)}
    removed = 0
    index = os.path.join(real_dir, INDEX)
    try:
        with open(index, encoding="utf-8", errors="surrogateescape", newline="") as f:
            text = f.read()
    except OSError:
        return {"ok": True, "removed_lines": 0}
    kept: list[str] = []
    for line in text.splitlines(keepends=True):
        if any(_link_target(m.group(1)) == rel for m in _LINK.finditer(line)):
            removed += 1
            continue
        kept.append(line)
    if removed:
        try:
            _atomic_write(index, "".join(kept))
        except OSError as e:
            return {"ok": True, "removed_lines": 0, "index_error": str(e)}
    return {"ok": True, "removed_lines": removed}


# ── Search (agent >= 0.164.0) ───────────────────────────────────────────────
_SEARCH_MAX_FILES = 3000
_SEARCH_MAX_HITS = 200
_SEARCH_BUDGET_S = 5.0
_SEARCH_READ_BYTES = 256 * 1024
_SNIPPETS = 3
_SNIPPET_CHARS = 220
_FOLD_CACHE: dict[str, str] = {}


def _fold_char(ch: str) -> str:
    """One character, lowercased and without its accent: always ONE
    character, so an offset in the folded text is an offset in the original."""
    out = _FOLD_CACHE.get(ch)
    if out is None:
        base = "".join(c for c in unicodedata.normalize("NFD", ch) if not unicodedata.combining(c))
        out = (base or ch).lower()
        if len(out) != 1:
            out = ch.lower() if len(ch.lower()) == 1 else ch
        if ch in "’‘`´":
            out = "'"
        _FOLD_CACHE[ch] = out
    return out


def fold(text: str) -> str:
    return "".join(_fold_char(c) for c in text)


def _terms(query: str) -> list[str]:
    """Words of the query, and "quoted phrases" kept whole; folded, deduped."""
    out: list[str] = []
    for m in re.finditer(r'"([^"]+)"|(\S+)', query):
        term = fold((m.group(1) or m.group(2) or "").strip())
        if term and term not in out:
            out.append(term)
    return out[:12]


def _ranges(folded_line: str, terms: list[str]) -> list[list[int]]:
    spans: list[list[int]] = []
    for t in terms:
        start = folded_line.find(t)
        while start >= 0:
            spans.append([start, start + len(t)])
            start = folded_line.find(t, start + len(t))
    spans.sort()
    merged: list[list[int]] = []
    for s, e in spans:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return merged


def _snippet(line: str, ranges: list[list[int]]) -> dict[str, Any]:
    """The line, cut around its first match when it is long."""
    text = line.strip()
    lead = len(line) - len(line.lstrip())
    ranges = [[s - lead, e - lead] for s, e in ranges if e - lead > 0 and s - lead < len(text)]
    if len(text) > _SNIPPET_CHARS and ranges:
        start = max(0, ranges[0][0] - 60)
        end = min(len(text), start + _SNIPPET_CHARS)
        prefix = "…" if start else ""
        cut = prefix + text[start:end] + ("…" if end < len(text) else "")
        shift = len(prefix) - start
        ranges = [[max(len(prefix), s + shift), min(len(cut), e + shift)] for s, e in ranges
                  if s + shift < len(cut) and e + shift > len(prefix)]
        return {"text": cut, "ranges": ranges}
    return {"text": text[:_SNIPPET_CHARS], "ranges": [[s, min(e, _SNIPPET_CHARS)] for s, e in ranges if s < _SNIPPET_CHARS]}


_PROJECT_NAMES: dict[str, str | None] = {}


def project_of_key(key: str) -> str | None:
    """The folder a key was made from, when it still exists: each `-` was a
    `/`, `-`, `_`, `.` or space. Bounded search; None when nothing fits."""
    if key in _PROJECT_NAMES:
        return _PROJECT_NAMES[key]
    parts = key.lstrip("-").split("-")
    found: str | None = None
    budget = [400]

    def walk(base: str, i: int) -> str | None:
        if i == len(parts):
            return base
        for j in range(i + 1, min(len(parts), i + 5) + 1):
            chunk = parts[i:j]
            names = {"-".join(chunk), "_".join(chunk), ".".join(chunk), " ".join(chunk)} if len(chunk) > 1 else {chunk[0]}
            for name in sorted(names):
                budget[0] -= 1
                if budget[0] < 0:
                    return None
                path = os.path.join(base, name)
                if os.path.isdir(path):
                    hit = walk(path, j)
                    if hit:
                        return hit
        return None

    if key.startswith("-") and parts and parts[0]:
        found = walk(os.sep, 0)
    _PROJECT_NAMES[key] = found
    return found


def _folders(where: dict[str, Any], scope: str) -> list[tuple[str, str]]:
    """(resolved memory folder, project it belongs to), the current one first."""
    out = [(where["real_dir"], where["project"])]
    if scope != "all":
        return out
    seen = {where["real_dir"]}
    projects = os.path.join(where["config_dir"], "projects")
    try:
        names = sorted(os.listdir(projects))
    except OSError:
        return out
    for name in names:
        mem = os.path.join(projects, name, "memory")
        if not os.path.isdir(mem):
            continue
        real = os.path.realpath(mem)
        if real in seen:
            continue
        seen.add(real)
        out.append((real, project_of_key(name) or name))
    return out


def _search_note(path: str, terms: list[str]) -> dict[str, Any] | None:
    try:
        st = os.stat(path)
        with open(path, "rb") as f:
            text = f.read(_SEARCH_READ_BYTES).decode("utf-8", "replace")
    except OSError:
        return None
    folded = fold(text)
    if not all(t in folded for t in terms):
        return None
    meta, _ = _frontmatter(text)
    name = (meta.get("name") or "")[:200] or None
    desc = (meta.get("description") or "")[:600] or None
    kind = meta.get("type") or meta.get("metadata.type")
    head = fold(f"{name or ''} {desc or ''}")
    score = 0
    for t in terms:
        score += 6 * head.count(t) + min(folded.count(t), 20)
    if len(terms) > 1 and fold(" ".join(terms)) in folded:
        score += 10
    snippets: list[dict[str, Any]] = []
    lines = text.split("\n")
    folded_lines = folded.split("\n")
    body_start = 0
    if lines and lines[0].strip() == "---":
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                body_start = i + 1
                break
    for i in range(body_start, len(lines)):
        if len(snippets) >= _SNIPPETS:
            break
        r = _ranges(folded_lines[i], terms)
        if r:
            snippets.append({"line": i + 1, **_snippet(lines[i], r)})
    return {
        "name": name, "description": desc, "type": kind if kind in TYPES else None,
        "mtime": int(st.st_mtime), "score": score, "snippets": snippets,
    }


def search(params: dict[str, Any]) -> dict[str, Any]:
    try:
        where = locate(str(params.get("cwd") or ""), params.get("account"))
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    terms = _terms(str(params.get("query") or "")[:300])
    scope = "all" if params.get("scope") == "all" else "project"
    out: dict[str, Any] = {"ok": True, "scope": scope, "hits": [], "scanned": 0, "folders": 0, "truncated": False}
    if not terms:
        return out
    deadline = time.monotonic() + _SEARCH_BUDGET_S
    hits: list[dict[str, Any]] = []
    for real_dir, project in _folders(where, scope):
        if not os.path.isdir(real_dir):
            continue
        out["folders"] += 1
        for dirpath, dirnames, filenames in os.walk(real_dir):
            rel_dir = os.path.relpath(dirpath, real_dir)
            depth = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
            dirnames[:] = sorted(d for d in dirnames if not d.startswith(".")) if depth < _MAX_DEPTH else []
            for name in sorted(filenames):
                if name.startswith(".") or not name.lower().endswith(".md"):
                    continue
                rel = name if rel_dir == "." else os.path.join(rel_dir, name)
                if rel == INDEX:
                    continue
                if out["scanned"] >= _SEARCH_MAX_FILES or time.monotonic() > deadline:
                    out["truncated"] = True
                    break
                out["scanned"] += 1
                hit = _search_note(os.path.join(real_dir, rel), terms)
                if hit:
                    hits.append({"dir": real_dir, "project": project,
                                 "current": real_dir == where["real_dir"], "file": rel, **hit})
            if out["truncated"]:
                break
        if out["truncated"]:
            break
    hits.sort(key=lambda h: (-h["score"], -h["mtime"]))
    if len(hits) > _SEARCH_MAX_HITS:
        out["truncated"] = True
    out["hits"] = hits[:_SEARCH_MAX_HITS]
    out["terms"] = terms
    return out
