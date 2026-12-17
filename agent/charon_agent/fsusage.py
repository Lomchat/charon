"""Disk usage of a folder, for the explorer's size line and its map (agent >= 0.166.0).

One RPC, `fs_usage`: walk ONE folder under the tree's root and answer its
total, its subtree (largest first), its largest files and its extensions —
everything the hub's disk-usage modal draws, in one pass.

PARALLEL. The walk starts in the daemon; past `TASK_CAP` entries, the
subfolders it has not entered yet come back as placeholders (`_p`) and worker
processes (the same pyz, `--usage-worker`, niced) walk them in batches,
handing back again past the cap — so no single huge subtree keeps the others
waiting. The daemon grafts each answer into its placeholder and recomputes the
totals once, at the end.

Symlinks are never followed below the folder asked for (the folder itself may
be a link the explorer follows) and a file with several hard links counts once
— across workers too (`links`, settled after the graft). A folder on another
filesystem is entered when it holds real data (a disk, a bind mount of one: a
project's `data/` on its own volume is exactly what someone looks for here),
marked `x`, and entered ONCE whatever the number of places it is mounted at;
pseudo (/proc, tmpfs…) and network or FUSE filesystems (NFS, rclone…) are
skipped and counted. Sizes are the APPARENT bytes (what `ls` says) plus the
allocated ones (`st_blocks`, what fills the disk).

What the answer keeps: EVERY node of `KEEP_BYTES` or more, wherever it is,
then the largest smaller ones (`CHILD_KEEP` per folder while walking,
`SMALL_BUDGET` under a finished folder); the rest of a folder folds into one
remainder node, and a folder whose children were all cut carries `m` (the hub
asks again for it when someone opens it). The whole answer is capped at
`NODE_CAP` nodes, largest first: `capped` says that cap cut a node of
`KEEP_BYTES` or more, and `complete_above` the size above which every node
is still there. Wall clock is bounded too: `partial` says so.

Node shape (short keys: thousands of them per answer):
  n name · s apparent bytes · a allocated bytes · f files under it (a file: 1)
  d 1 = folder · l 1 = symlink · x 1 = another filesystem's folder
  c children, largest first · m 1 = folder whose children were not kept
  r count of entries folded into this remainder node (no name)
"""
from __future__ import annotations

import contextlib
import heapq
import json
import math
import os
import queue
import re
import stat
import subprocess
import sys
import threading
import time
from typing import Any, Callable

from .fsnav import contained_path

TIME_BUDGET_S = 120.0
KEEP_BYTES = 1 << 20
NODE_CAP = 20_000
CHILD_KEEP = 32
SMALL_BUDGET = 400
TASK_CAP = 50_000
MAX_WORKERS = 8
BATCH_MAX = 64
TOP_FILES = 100
TOP_EXTS = 40
# Keys only the walk uses; stripped before answering.
_INTERNAL = ("_k", "_pin", "_p", "_x", "_skip")

# A scan is CPU and IO for seconds: two at a time per agent, the rest wait.
_SLOTS = threading.BoundedSemaphore(2)

# Filesystems a size walk never enters: no disk behind them (pseudo, memory)
# or a network behind them (slow, often huge, sometimes billed).
_SKIP_FS = frozenset({
    "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "ramfs", "cgroup", "cgroup2",
    "securityfs", "debugfs", "tracefs", "pstore", "bpf", "mqueue", "hugetlbfs",
    "fusectl", "configfs", "autofs", "binfmt_misc", "nsfs", "efivarfs",
    "rpc_pipefs", "nfsd", "selinuxfs", "squashfs", "devfs",
    "nfs", "nfs4", "cifs", "smb3", "smbfs", "9p", "ceph", "glusterfs", "davfs",
    "afs", "lustre", "gpfs", "sshfs", "afpfs", "webdav",
})
# Asked for directly, a tmpfs or a network share is still measured (someone
# asked); these never are — their sizes are not bytes anywhere (/proc/kcore).
_NEVER_FS = frozenset({
    "proc", "sysfs", "debugfs", "tracefs", "securityfs", "cgroup", "cgroup2",
    "devpts", "bpf", "configfs", "efivarfs", "pstore", "binfmt_misc", "nsfs",
})


def _mount_types() -> dict[str, str]:
    """Mount point → filesystem type, from /proc/self/mountinfo (macOS: mount)."""
    out: dict[str, str] = {}
    if sys.platform == "darwin":
        try:
            text = subprocess.run(["/sbin/mount"], capture_output=True, timeout=5).stdout.decode("utf-8", "replace")
        except (OSError, subprocess.SubprocessError):
            return out
        for m in re.finditer(r"^.* on (/.*) \((\w+)", text, re.M):
            out[m.group(1)] = m.group(2)
        return out
    try:
        with open("/proc/self/mountinfo", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                left, sep, right = line.partition(" - ")
                fields = left.split()
                if not sep or len(fields) < 5 or not right:
                    continue
                point = fields[4].replace("\\040", " ").replace("\\011", "\t").replace("\\134", "\\")
                out[point] = right.split()[0]
    except OSError:
        pass
    return out


def _fs_of(path: str, mounts: dict[str, str]) -> str | None:
    """Type of the filesystem holding `path`: its longest mount-point prefix."""
    best = ""
    for point in mounts:
        if (path == point or path.startswith(point.rstrip("/") + "/")) and len(point) > len(best):
            best = point
    return mounts.get(best) if best else None


def _skips(fstype: str | None) -> bool:
    if fstype is None:
        return False
    # FUSE is a network more often than not (rclone, sshfs, s3fs); `fuseblk`
    # is a local disk (ntfs-3g, exfat).
    return fstype in _SKIP_FS or (fstype.startswith("fuse") and fstype != "fuseblk")


Must = Callable[[dict[str, Any]], bool]


def _musts(keep: int) -> Must:
    """Nodes a small-node trim never cuts: big ones, and the way to a placeholder.
    Holds for a node's parent whenever it holds for the node (sizes, pins)."""
    return lambda c: bool(c.get("_pin")) or c["s"] >= keep


class _Dir:
    __slots__ = ("name", "it", "dev", "must", "s", "a", "f", "kept", "small", "seq",
                 "rest_s", "rest_a", "rest_f", "rest_n", "pinned")

    def __init__(self, name: str, it: Any, dev: int, must: Must) -> None:
        self.name = name
        self.it = it
        self.dev = dev
        self.must = must
        self.s = 0
        self.a = 0
        self.f = 0
        self.kept: list[dict[str, Any]] = []
        # min-heap of (size, seq, node): the CHILD_KEEP largest smaller ones.
        self.small: list[tuple[int, int, dict[str, Any]]] = []
        self.seq = 0
        self.rest_s = 0
        self.rest_a = 0
        self.rest_f = 0
        self.rest_n = 0
        self.pinned = False

    def add(self, node: dict[str, Any]) -> None:
        if self.must(node):
            self.kept.append(node)
            if node.get("_pin"):
                self.pinned = True
            return
        self.seq += 1
        item = (node["s"], self.seq, node)
        if len(self.small) < CHILD_KEEP:
            heapq.heappush(self.small, item)
            return
        if item[0] <= self.small[0][0]:
            self._fold(node)
            return
        self._fold(heapq.heapreplace(self.small, item)[2])

    def _fold(self, node: dict[str, Any]) -> None:
        self.rest_s += node["s"]
        self.rest_a += node["a"]
        self.rest_f += node.get("f", 1)  # a file node carries no `f`
        self.rest_n += node.get("r", 1)

    def node(self) -> dict[str, Any]:
        children = self.kept + [n for _s, _q, n in self.small]
        children.sort(key=lambda c: -c["s"])
        if self.rest_n:
            children.append({"s": self.rest_s, "a": self.rest_a, "f": self.rest_f, "r": self.rest_n})
        out: dict[str, Any] = {"n": self.name, "s": self.s, "a": self.a, "f": self.f, "d": 1}
        if self.pinned:
            out["_pin"] = 1
        if children:
            out["c"] = children
            # `_k` = smaller nodes below: a subtree within its budget is never
            # walked again to trim it.
            out["_k"] = sum((0 if self.must(c) else 1) + c.get("_k", 0) for c in children)
        return out


def _trim(root: dict[str, Any], budget: int, must: Must) -> int:
    """Keep every `must` node under `root` and `budget` others, largest first;
    fold the rest. Returns the size of the largest node dropped (0: none).

    A folder losing SOME children gets them folded into its remainder node;
    one losing ALL of them keeps its totals and gains `m`.
    """
    keep: set[int] = set()
    heap: list[tuple[int, int, int, dict[str, Any]]] = []
    seq = 0

    def push(c: dict[str, Any]) -> None:
        nonlocal seq
        seq += 1
        heapq.heappush(heap, (0 if must(c) else 1, -c["s"], seq, c))

    for child in root.get("c", ()):
        push(child)
    small = 0
    while heap:
        if heap[0][0] == 1 and small >= budget:
            break
        tier, _neg, _q, node = heapq.heappop(heap)
        if tier == 1:
            small += 1
        keep.add(id(node))
        for child in node.get("c", ()):
            push(child)
    if not heap:
        return 0  # everything fits
    dropped_max = 0
    stack = [root]
    while stack:
        node = stack.pop()
        children = node.get("c")
        if not children:
            continue
        kept = [c for c in children if id(c) in keep]
        if len(kept) == len(children):
            stack.extend(kept)
            continue
        dropped = [c for c in children if id(c) not in keep]
        dropped_max = max(dropped_max, max(c["s"] for c in dropped))
        if not kept:
            del node["c"]
            node["m"] = 1
            continue
        # The remainder already kept (if any) absorbs the dropped ones.
        rest = next((c for c in kept if "n" not in c), None)
        if rest is None:
            rest = {"s": 0, "a": 0, "f": 0, "r": 0}
            kept.append(rest)
        for c in dropped:
            rest["s"] += c["s"]
            rest["a"] += c["a"]
            rest["f"] += c.get("f", 1)
            rest["r"] += c.get("r", 1)
        kept.sort(key=lambda c: ("n" not in c, -c["s"]))
        node["c"] = kept
        stack.extend(c for c in kept if "n" in c)
    root["_k"] = small
    return dropped_max


def _walk_task(paths: list[str], cap: int, deadline: float, top_files: int,
               keep: int, small_budget: int) -> dict[str, Any]:
    """Walk the folders `paths`, depth first. Past `cap` entries, a subfolder
    not yet entered comes back as a placeholder (`_p`) instead; so does one on
    another filesystem (`_x` = its dev/ino), for the caller to decide on.
    """
    must = _musts(keep)
    roots: dict[str, dict[str, Any]] = {}
    files_heap: list[tuple[int, str]] = []
    exts: dict[str, list[int]] = {}
    links: list[list[Any]] = []
    seen_links: set[tuple[int, int]] = set()
    entries = errors = dirs = 0
    timed_out = False

    for path in paths:
        name = os.path.basename(path.rstrip(os.sep)) or path
        if time.time() > deadline:
            timed_out = True
            break
        try:
            dev = os.stat(path).st_dev
            first = os.scandir(path)
        except OSError:
            errors += 1
            roots[path] = {"n": name, "s": 0, "a": 0, "f": 0, "d": 1}
            continue
        dirs += 1
        stack: list[_Dir] = [_Dir(name, first, dev, must)]
        result: dict[str, Any] | None = None
        while stack:
            fr = stack[-1]
            if not timed_out and (entries & 1023) == 0 and time.time() > deadline:
                timed_out = True
            entry = None
            if not timed_out:
                try:
                    entry = next(fr.it, None)
                except OSError:
                    errors += 1
            if entry is None:
                # Done, or out of time: the folder closes with what it has.
                stack.pop()
                with contextlib.suppress(OSError):
                    fr.it.close()
                node = fr.node()
                if stack:
                    parent = stack[-1]
                    parent.s += fr.s
                    parent.a += fr.a
                    parent.f += fr.f
                    if node.get("_k", 0) > small_budget:
                        _trim(node, small_budget, must)
                    parent.add(node)
                else:
                    result = node
                continue
            entries += 1
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                errors += 1
                continue
            mode = st.st_mode
            if stat.S_ISDIR(mode):
                if st.st_dev != fr.dev:
                    fr.add({"n": entry.name, "s": 0, "a": 0, "f": 0, "d": 1, "x": 1,
                            "_pin": 1, "_p": entry.path, "_x": [st.st_dev, st.st_ino]})
                    continue
                if entries >= cap:
                    fr.add({"n": entry.name, "s": 0, "a": 0, "f": 0, "d": 1, "_pin": 1, "_p": entry.path})
                    continue
                try:
                    it = os.scandir(entry.path)
                except OSError:
                    errors += 1
                    fr.add({"n": entry.name, "s": 0, "a": 0, "f": 0, "d": 1})
                    continue
                dirs += 1
                stack.append(_Dir(entry.name, it, fr.dev, must))
                continue
            size = st.st_size
            alloc = getattr(st, "st_blocks", 0) * 512
            if st.st_nlink > 1:
                key = (st.st_dev, st.st_ino)
                if key in seen_links:
                    continue
                seen_links.add(key)
                links.append([st.st_dev, st.st_ino, size, alloc, entry.path])
            fr.s += size
            fr.a += alloc
            fr.f += 1
            fnode: dict[str, Any] = {"n": entry.name, "s": size, "a": alloc}
            if stat.S_ISLNK(mode):
                fnode["l"] = 1
            fr.add(fnode)
            dot = entry.name.rfind(".")
            ext = entry.name[dot + 1:].lower() if dot > 0 else ""
            if len(ext) > 16:
                ext = ""
            slot = exts.get(ext)
            if slot is None:
                exts[ext] = [size, 1]
            else:
                slot[0] += size
                slot[1] += 1
            if top_files > 0:
                if len(files_heap) < top_files:
                    heapq.heappush(files_heap, (size, entry.path))
                elif size > files_heap[0][0]:
                    heapq.heapreplace(files_heap, (size, entry.path))
        if result is not None and result.get("_k", 0) > small_budget:
            _trim(result, small_budget, must)
        roots[path] = result or {"n": name, "s": 0, "a": 0, "f": 0, "d": 1}

    return {
        "roots": roots, "top": [[s, p] for s, p in files_heap], "exts": exts, "links": links,
        "entries": entries, "errors": errors, "dirs": dirs, "timed_out": timed_out,
    }


def _run_task(task: dict[str, Any], paths: list[str], deadline: float) -> dict[str, Any]:
    return _walk_task(paths, int(task["cap"]), deadline, int(task["top"]),
                      int(task["keep"]), int(task["small"]))


def worker_main() -> int:
    """`--usage-worker`: one JSON task per stdin line, one JSON answer per line."""
    with contextlib.suppress(OSError):
        os.nice(10)
    while True:
        line = sys.stdin.readline()
        if not line:
            return 0
        try:
            task = json.loads(line)
            res = _run_task(task, list(task["paths"]), float(task["deadline"]))
        except Exception as e:  # noqa: BLE001 — this batch fails, the scan goes on
            res = {"error": f"{type(e).__name__}: {e}"}
        sys.stdout.write(json.dumps(res, separators=(",", ":")) + "\n")
        sys.stdout.flush()


def _worker_cmd() -> tuple[list[str], dict[str, str] | None]:
    """Same interpreter, same pyz (the shell holder's rule); `-m` from source."""
    pyz = os.path.abspath(sys.argv[0]) if sys.argv and sys.argv[0] else ""
    if pyz.endswith(".pyz") and os.path.isfile(pyz):
        return [sys.executable, pyz, "--usage-worker"], None
    env = dict(os.environ)
    src = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env["PYTHONPATH"] = src + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    return [sys.executable, "-m", "charon_agent", "--usage-worker"], env


def default_workers() -> int:
    return max(1, min(MAX_WORKERS, (os.cpu_count() or 2) // 2))


class _Scan:
    """One scan: grafts answers, decides on placeholders, settles the totals."""

    def __init__(self, target: str, keep: int, top_files: int, node_cap: int) -> None:
        self.target = target
        self.keep = keep
        self.top_files = top_files
        self.node_cap = node_cap
        # Smaller nodes grafted since the last trim (each root's `_k`): past
        # twice the cap, the tree is trimmed back to the cap's worth of them —
        # the final answer keeps no more, and memory stays flat on a huge walk.
        self.small_since = 0
        self.tree: dict[str, Any] | None = None
        # path → (placeholder node, entered as a mount)
        self.holes: dict[str, tuple[dict[str, Any], bool]] = {}
        self.mounts: dict[str, str] | None = None
        self.seen_mounts: set[tuple[int, int]] = set()
        self.seen_links: set[tuple[int, int]] = set()
        self.dup_links: list[tuple[int, int, str]] = []
        self.top: list[tuple[int, str]] = []
        self.exts: dict[str, list[int]] = {}
        self.errors = self.dirs = self.skipped_mounts = 0
        self.timed_out = False
        self.failed = False

    def absorb(self, res: dict[str, Any] | None) -> list[str]:
        """Fold one task's answer in; return the folders still to walk."""
        if not res or "roots" not in res:
            self.failed = True
            return []
        self.errors += res["errors"]
        self.dirs += res["dirs"]
        self.timed_out = self.timed_out or bool(res["timed_out"])
        for s, p in res["top"]:
            if len(self.top) < self.top_files:
                heapq.heappush(self.top, (s, p))
            elif s > self.top[0][0]:
                heapq.heapreplace(self.top, (s, p))
        for ext, (s, n) in res["exts"].items():
            slot = self.exts.setdefault(ext, [0, 0])
            slot[0] += s
            slot[1] += n
        for dev, ino, s, a, p in res["links"]:
            key = (dev, ino)
            if key in self.seen_links:
                self.dup_links.append((s, a, p))
            else:
                self.seen_links.add(key)
        todo: list[str] = []
        for path, node in res["roots"].items():
            self.small_since += node.get("_k", 0)
            hole = self.holes.pop(path, None)
            if hole is None:
                self.tree = node
                todo.extend(self._holes_in(node))
                continue
            placeholder, mount = hole
            placeholder.clear()
            placeholder.update(node)
            if mount:
                placeholder["x"] = 1
            todo.extend(self._holes_in(placeholder))
        if self.tree is not None and self.small_since > 8 * self.node_cap:
            _trim(self.tree, self.node_cap, _musts(self.keep))
            self.small_since = self.node_cap
        return todo

    def _holes_in(self, node: dict[str, Any]) -> list[str]:
        """Placeholders under `node` (they hang off pinned folders only)."""
        todo: list[str] = []
        stack = [node]
        while stack:
            n = stack.pop()
            for c in n.get("c", ()):
                if "_p" in c:
                    if "_x" in c and not self._enter_mount(c):
                        c["_skip"] = 1
                        self.skipped_mounts += 1
                        continue
                    self.holes[c["_p"]] = (c, "_x" in c)
                    todo.append(c["_p"])
                elif c.get("_pin"):
                    stack.append(c)
        return todo

    def _enter_mount(self, c: dict[str, Any]) -> bool:
        if self.mounts is None:
            self.mounts = _mount_types()
        path = c["_p"]
        # macOS shows the data volume twice: grafted into / (/Users, /Library…)
        # and whole under /System/Volumes. Count it where people see it.
        if (sys.platform == "darwin" and path.startswith("/System/Volumes/")
                and not self.target.startswith("/System/Volumes")):
            return False
        fstype = self.mounts.get(path)
        if fstype is None:
            with contextlib.suppress(OSError, ValueError):
                fstype = self.mounts.get(os.path.realpath(path))
        key = (c["_x"][0], c["_x"][1])
        if _skips(fstype) or key in self.seen_mounts:
            return False
        self.seen_mounts.add(key)
        return True

    def finish(self, node_cap: int) -> tuple[dict[str, Any], int]:
        """Holes left = out of time; totals from the leaves up; one final cap."""
        tree = self.tree or {"n": os.path.basename(self.target), "s": 0, "a": 0, "f": 0, "d": 1}
        for placeholder, _mount in self.holes.values():
            for k in ("_p", "_x", "_pin"):
                placeholder.pop(k, None)
            placeholder["m"] = 1
        # Post-order: skipped mounts out, then each folder = the sum of its children.
        stack: list[tuple[dict[str, Any], bool]] = [(tree, False)]
        while stack:
            node, done = stack.pop()
            if not done:
                kids = [c for c in node.get("c", ()) if not c.get("_skip")]
                if not kids:
                    node.pop("c", None)
                    continue
                node["c"] = kids
                stack.append((node, True))
                stack.extend((c, False) for c in kids if c.get("d"))
                continue
            kids = node["c"]
            node["s"] = sum(c["s"] for c in kids)
            node["a"] = sum(c["a"] for c in kids)
            node["f"] = sum(c.get("f", 1) for c in kids)
        # A hard link two workers both counted: the later copy comes off its
        # path, down to the node that holds it (the file, or a remainder).
        prefix = self.target.rstrip(os.sep) + os.sep
        for s, a, p in self.dup_links:
            if not p.startswith(prefix):
                continue
            node = tree
            parts = p[len(prefix):].split(os.sep)
            for i, part in enumerate(parts):
                node["s"] -= s
                node["a"] -= a
                node["f"] = node.get("f", 1) - 1
                kids = node.get("c")
                if not kids:
                    break
                nxt = next((c for c in kids if c.get("n") == part), None)
                if nxt is None or i == len(parts) - 1:
                    nxt = nxt if nxt is not None else next((c for c in kids if "n" not in c), None)
                    if nxt is not None:
                        nxt["s"] -= s
                        nxt["a"] -= a
                        nxt["f"] = nxt.get("f", 1) - 1
                    break
                node = nxt
        order = [tree]
        while order:
            node = order.pop()
            kids = node.get("c")
            if kids:
                kids.sort(key=lambda c: ("n" not in c, -c["s"]))
                order.extend(c for c in kids if c.get("c"))
        dropped = _trim(tree, max(1, node_cap), lambda c: False)
        strip = [tree]
        while strip:
            node = strip.pop()
            for k in _INTERNAL:
                node.pop(k, None)
            strip.extend(node.get("c", ()))
        return tree, dropped


def _run_workers(scan: _Scan, todo: list[str], n: int, task: dict[str, Any], deadline: float) -> int:
    """Hand `todo` to `n` worker processes in batches until nothing is left;
    with none to start, walk the batches here. Returns the processes started."""
    cmd, env = _worker_cmd()
    procs: list[subprocess.Popen[str]] = []
    for _ in range(n):
        try:
            procs.append(subprocess.Popen(
                cmd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, text=True, encoding="utf-8", close_fds=True,
            ))
        except OSError:
            break
    if not procs:
        pending = list(todo)
        while pending and time.time() < deadline:
            batch, pending = pending[:BATCH_MAX], pending[BATCH_MAX:]
            pending.extend(scan.absorb(_run_task(task, batch, deadline)))
        if pending:
            scan.timed_out = True
        return 0

    q: queue.Queue[list[str] | None] = queue.Queue()
    lock = threading.Lock()
    all_done = threading.Event()
    outstanding = 0

    def schedule(paths: list[str]) -> None:
        nonlocal outstanding
        if not paths:
            return
        idle = max(1, len(procs) - outstanding)
        size = max(1, min(BATCH_MAX, math.ceil(len(paths) / idle)))
        for i in range(0, len(paths), size):
            outstanding += 1
            q.put(paths[i:i + size])

    def runner(proc: subprocess.Popen[str]) -> None:
        nonlocal outstanding
        while True:
            batch = q.get()
            if batch is None:
                return
            res: dict[str, Any] | None = None
            late = time.time() >= deadline
            if not late:
                try:
                    assert proc.stdin is not None and proc.stdout is not None
                    proc.stdin.write(json.dumps({**task, "paths": batch, "deadline": deadline}) + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    res = json.loads(line) if line else None
                except (OSError, ValueError):
                    res = None
            with lock:
                if late:
                    scan.timed_out = True
                else:
                    schedule(scan.absorb(res))
                outstanding -= 1
                if outstanding == 0:
                    all_done.set()

    with lock:
        schedule(todo)
    threads = [threading.Thread(target=runner, args=(p,), daemon=True) for p in procs]
    for t in threads:
        t.start()
    try:
        if not all_done.wait(max(1.0, deadline - time.time()) + 15):
            scan.timed_out = True
    finally:
        for _ in procs:
            q.put(None)
        for p in procs:
            with contextlib.suppress(OSError):
                if p.stdin:
                    p.stdin.close()
        for p in procs:
            try:
                p.wait(timeout=2)
            except subprocess.TimeoutExpired:
                p.kill()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    p.wait(timeout=2)
        for t in threads:
            t.join(timeout=2)
        for p in procs:
            with contextlib.suppress(OSError):
                if p.stdout:
                    p.stdout.close()
    return len(procs)


def fs_usage(root: str, path: str = "", time_budget_s: float = TIME_BUDGET_S,
             workers: int | None = None, task_cap: int = TASK_CAP, node_cap: int = NODE_CAP,
             keep_bytes: int = KEEP_BYTES, small_budget: int = SMALL_BUDGET,
             top_files: int = TOP_FILES) -> dict[str, Any]:
    target = contained_path(root, path)
    if target is None:
        return {"ok": False, "error": "path outside the root"}
    try:
        real_root = os.path.realpath(os.path.expanduser(root))
        rel = os.path.relpath(target, real_root)
        rel = "" if rel == "." else rel
        top = os.stat(target)  # the folder asked for may be a link: followed
    except OSError as e:
        return {"ok": False, "error": e.strerror or str(e)}
    name = os.path.basename(target.rstrip(os.sep)) or target
    started = time.monotonic()

    if not stat.S_ISDIR(top.st_mode):
        alloc = getattr(top, "st_blocks", 0) * 512
        return {
            "ok": True, "path": rel, "size": top.st_size, "alloc": alloc, "files": 1, "dirs": 0,
            "tree": {"n": name, "s": top.st_size, "a": alloc, "f": 1},
            "top_files": [], "exts": [], "partial": False, "capped": False, "complete_above": 0, "errors": 0,
            "skipped_mounts": 0, "elapsed_ms": 0, "workers": 0,
        }
    if _fs_of(os.path.realpath(target), _mount_types()) in _NEVER_FS:
        return {"ok": False, "error": "not a disk: no sizes to measure here"}

    task = {"cap": max(1, int(task_cap)), "top": max(0, int(top_files)),
            "keep": max(1, int(keep_bytes)), "small": max(1, int(small_budget))}
    with _SLOTS:
        deadline = time.time() + max(0.5, float(time_budget_s))
        scan = _Scan(target, task["keep"], task["top"], max(1, int(node_cap)))
        # The first stretch runs here: a folder under the cap starts no process.
        todo = scan.absorb(_run_task(task, [target], deadline))
        n = default_workers() if workers is None else max(0, int(workers))
        used = 0
        if todo:
            used = _run_workers(scan, todo, min(n, len(todo)) if n > 1 else 0, task, deadline)
        tree, dropped = scan.finish(node_cap)

    partial = scan.timed_out or scan.failed or bool(scan.holes)
    top_ext = sorted(scan.exts.items(), key=lambda kv: -kv[1][0])
    ext_rows: list[dict[str, Any]] = [{"e": e, "s": v[0], "n": v[1]} for e, v in top_ext[:TOP_EXTS]]
    if len(top_ext) > TOP_EXTS:
        tail = top_ext[TOP_EXTS:]
        ext_rows.append({"e": None, "s": sum(v[0] for _e, v in tail),
                         "n": sum(v[1] for _e, v in tail), "r": len(tail)})
    base_len = len(target.rstrip(os.sep)) + 1
    out: dict[str, Any] = {
        "ok": True, "path": rel, "size": tree["s"], "alloc": tree["a"], "files": tree.get("f", 0),
        "dirs": max(0, scan.dirs - 1), "tree": tree,
        "top_files": [{"p": p[base_len:], "s": s} for s, p in sorted(scan.top, key=lambda x: -x[0])],
        "exts": ext_rows, "partial": partial, "errors": scan.errors,
        # Largest first: every node bigger than the largest one cut is here.
        "capped": dropped >= task["keep"], "complete_above": dropped,
        "skipped_mounts": scan.skipped_mounts,
        "elapsed_ms": int((time.monotonic() - started) * 1000), "workers": used,
    }
    if partial:
        out["partial_reason"] = "time" if scan.timed_out or scan.holes else "error"
    return out
