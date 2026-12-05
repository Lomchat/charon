"""Edit snapshots read at most SNAPSHOT_MAX of the file (§14.117) and still say
`truncated`: the revert route refuses a truncated snapshot, which would
otherwise rewrite the file with its first 256 KB."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import session as sm  # noqa: E402


class EditSnapshotTest(unittest.TestCase):
    def test_big_file_truncated_small_file_whole(self) -> None:
        s = sm.AgentSession.__new__(sm.AgentSession)
        seen: list[tuple[str, dict]] = []
        s._emit = lambda event, **kw: seen.append((event, kw))
        with tempfile.TemporaryDirectory() as d:
            big = Path(d, "big.txt")
            big.write_bytes(b"a" * (sm.SNAPSHOT_MAX * 3))
            small = Path(d, "small.txt")
            small.write_text("héllo\n", encoding="utf-8")
            s._snapshot_file(str(big), "before", "t1")
            s._snapshot_file(str(small), "after", "t2")
        (event, b), (_, sm_) = seen
        self.assertEqual(event, "edit_snapshot")
        self.assertTrue(b["truncated"])
        self.assertEqual(len(b["content"]), sm.SNAPSHOT_MAX)
        self.assertEqual(b["size"], sm.SNAPSHOT_MAX * 3)
        self.assertFalse(sm_["truncated"])
        self.assertEqual(sm_["content"], "héllo\n")


if __name__ == "__main__":
    unittest.main()
