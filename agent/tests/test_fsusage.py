"""Tests for the disk-usage walk (fsusage.fs_usage, agent >= 0.166.0).

Pinned: what would make the map LIE or wander.

  * containment: a path spelled outside the tree's root is refused;
  * a symlink is never followed below the folder asked for (a link to a huge
    or looping tree must not count it), a hard-linked file counts once —
    also when two worker processes each meet one of its names;
  * the parallel walk (placeholders grafted from worker answers) answers the
    same totals as one serial walk;
  * trimming keeps every total exact (a folder = the sum of its children, at
    every level) and every node above `complete_above`.

stdlib unittest only. Run with:
    python3 agent/tests/test_fsusage.py
"""
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import fsusage as U  # noqa: E402


def _write(path, size):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(b"x" * size)


def _nodes(n):
    yield n
    for c in n.get("c", ()):
        yield from _nodes(c)


class UsageTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="charon-usage-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def assertSumsExact(self, tree):
        for n in _nodes(tree):
            kids = n.get("c")
            if kids:
                self.assertEqual(n["s"], sum(c["s"] for c in kids), n.get("n"))
                self.assertEqual(n["f"], sum(c.get("f", 1) for c in kids), n.get("n"))

    def test_containment_links_and_hardlinks(self):
        _write(os.path.join(self.root, "a", "big.bin"), 5000)
        _write(os.path.join(self.root, "b", "one.txt"), 300)
        os.link(os.path.join(self.root, "b", "one.txt"), os.path.join(self.root, "b", "two.txt"))
        outside = tempfile.mkdtemp(prefix="charon-usage-out-")
        self.addCleanup(shutil.rmtree, outside, True)
        _write(os.path.join(outside, "huge.bin"), 100_000)
        os.symlink(outside, os.path.join(self.root, "link"))
        os.symlink(self.root, os.path.join(self.root, "a", "loop"))

        self.assertFalse(U.fs_usage(self.root, "../")["ok"])
        r = U.fs_usage(self.root, "", workers=0)
        self.assertTrue(r["ok"])
        self.assertFalse(r["partial"])
        # 5000 + 300 once + the two links' own (tiny) sizes; never the target.
        self.assertEqual(r["size"], 5300 + len(outside) + len(self.root))
        names = {c.get("n"): c for c in r["tree"]["c"]}
        self.assertEqual(names["link"].get("l"), 1)
        self.assertNotIn("d", names["link"])
        # The folder asked for may itself be the link: it is followed.
        self.assertEqual(U.fs_usage(self.root, "link")["size"], 100_000)

    def test_parallel_walk_matches_serial(self):
        for d in range(8):
            for s in range(3):
                for f in range(4):
                    _write(os.path.join(self.root, f"d{d}", f"s{s}", f"f{f}.dat"), 100 + d * 37 + s * 7 + f)
        # One file under two names far apart: two workers each meet one.
        os.link(os.path.join(self.root, "d0", "s0", "f0.dat"), os.path.join(self.root, "d7", "s2", "same.dat"))
        serial = U.fs_usage(self.root, "", workers=0, task_cap=10**9)
        parallel = U.fs_usage(self.root, "", workers=2, task_cap=3)
        self.assertEqual(parallel["workers"], 2)
        for r in (serial, parallel):
            self.assertFalse(r["partial"], r)
            self.assertSumsExact(r["tree"])
        expected = sum(100 + d * 37 + s * 7 + f for d in range(8) for s in range(3) for f in range(4))
        self.assertEqual(serial["size"], expected)
        self.assertEqual(parallel["size"], expected)
        self.assertEqual(parallel["files"], serial["files"])
        self.assertEqual(parallel["dirs"], serial["dirs"])
        self.assertFalse(any("_p" in n or "_pin" in n for n in _nodes(parallel["tree"])))

    def test_trim_keeps_totals_and_every_big_node(self):
        sizes = {}
        for d in range(6):
            for f in range(20):
                size = 50 + d * 13 + f * 3 + (5000 if f == 0 else 0)
                sizes[f"d{d}/f{f}.dat"] = size
                _write(os.path.join(self.root, f"d{d}", f"f{f}.dat"), size)
        r = U.fs_usage(self.root, "", workers=0, node_cap=12, keep_bytes=1000)
        self.assertEqual(r["size"], sum(sizes.values()))
        self.assertSumsExact(r["tree"])
        self.assertTrue(any(c.get("m") or "r" in c for c in _nodes(r["tree"])))
        kept = {f"{d['n']}/{f['n']}" for d in r["tree"]["c"] if d.get("d") for f in d.get("c", ()) if "n" in f}
        for rel, size in sizes.items():
            if size > r["complete_above"]:
                self.assertIn(rel, kept)


if __name__ == "__main__":
    unittest.main()
