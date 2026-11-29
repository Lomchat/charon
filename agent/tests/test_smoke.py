"""Harness smoke test for the Python agent (stdlib unittest, no deps).

Run all agent tests with:  python3 -m unittest discover -s agent/tests -v
The agent package is stdlib-only, so the tests are too.
"""
import os
import subprocess
import sys
import unittest

AGENT_ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")


class TestHarness(unittest.TestCase):
    def test_boots_without_sqlite3(self):
        # Source-built Pythons often lack `_sqlite3`. Everything the daemon and
        # its runtimes import at boot must still load (sqlite_compat.py), or
        # the unit crash-loops and never answers the hub again.
        code = ("import sys; sys.modules.update({'_sqlite3': None, 'sqlite3': None,"
                " 'sqlite3.dbapi2': None}); import charon_agent.server, charon_agent.runtime")
        env = {**os.environ, "PYTHONPATH": AGENT_ROOT}
        r = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True,
                           text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr[-2000:])


if __name__ == "__main__":
    unittest.main()
