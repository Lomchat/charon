"""$BROWSER shim: exact OSC bytes on the tty, http(s) only, no control chars."""
import os
import pty
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
from charon_agent.browser_shim import ensure_browser_script  # noqa: E402


def _run_in_pty(script: str, *args: str) -> bytes:
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(script, [script, *args])
    out = b""
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            out += chunk
    except OSError:
        pass
    os.waitpid(pid, 0)
    return out


class BrowserShimTest(unittest.TestCase):
    def test_emits_osc_for_http_only(self):
        with tempfile.TemporaryDirectory() as d:
            script = ensure_browser_script(Path(d))
            self.assertTrue(os.access(script, os.X_OK))
            self.assertEqual(ensure_browser_script(Path(d)), script)
            out = _run_in_pty(script, "https://example.com/a?b=1")
            self.assertEqual(out, b"\x1b]7707;open;https://example.com/a?b=1\x07")
            for bad in ("javascript:alert(1)", "file:///etc/passwd",
                        "https://x/\x1b]52;c;AA\x07"):
                self.assertEqual(_run_in_pty(script, bad), b"")
            r = subprocess.run([script, "ftp://x"], capture_output=True)
            self.assertNotEqual(r.returncode, 0)


if __name__ == "__main__":
    unittest.main()
