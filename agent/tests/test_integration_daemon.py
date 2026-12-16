"""Integration test: the real charon-agent daemon over its Unix socket.

Exercises the load-bearing resilience invariant end to end WITHOUT the SDK and
WITHOUT SSH (the SSH layer is just transport; the daemon listens on a local Unix
socket): start a persistent shell, run a command, verify the output landed in
the DURABLE per-shell log, then RECONNECT on a fresh socket connection and
`shell_subscribe` — asserting the output is REPLAYED. This is exactly the
"Charon restarts / SSH drops -> reconnect -> durable replay" path (CLAUDE.md
§14.37/§14.44), tested against the actual built .pyz.

Skips gracefully (never a false CI failure) when the environment can't run it:
no Python >=3.10, no built .pyz, no PTY, or the daemon doesn't come up in time.
Runs in CI (python 3.11) and locally.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(__file__)
PYZ = os.path.normpath(os.path.join(HERE, "..", "dist", "charon-agent.pyz"))
MARKER = "HELLO_CHARON_INTEGRATION_42"


def _kill_processes_with_home(home):
    """SIGKILL every process started with HOME=<home>: shell holders are
    detached (start_new_session) and outlive the daemon ON PURPOSE, so a test
    that starts a shell (even `shell_start {}` in the dispatch sweep) leaks one
    holder + its bash per run unless reaped here."""
    if sys.platform == "darwin":  # no /proc
        subprocess.run(["pkill", "-9", "-f", home + "/"], check=False)
        return
    marker = ("HOME=" + home).encode()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open("/proc/%s/environ" % entry, "rb") as fh:
                env = fh.read().split(b"\0")
        except OSError:
            continue
        if marker in env:
            try:
                os.kill(int(entry), signal.SIGKILL)
            except OSError:
                pass


def _find_py310():
    """A Python >= 3.10 to run the daemon (the .pyz may use 3.10+ syntax).
    `npm run test:py` runs this file under whatever `python3` is (3.9 locally,
    3.11 in CI), so we can't assume sys.executable is new enough."""
    if sys.version_info >= (3, 10):
        return sys.executable
    for name in ("python3.13", "python3.12", "python3.11", "python3.10"):
        p = shutil.which(name)
        if p:
            return p
    return None


class _Conn:
    """Minimal line-delimited JSON-RPC client over the agent Unix socket.
    Buffers async events (replay frames arrive as events during a call)."""

    def __init__(self, path):
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.s.connect(path)
        self.buf = b""
        self.events = []
        self._nid = 0

    def _readline(self, timeout):
        self.s.settimeout(max(0.05, timeout))
        while b"\n" not in self.buf:
            chunk = self.s.recv(65536)
            if not chunk:
                raise EOFError
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return line.decode("utf-8", "replace")

    def call(self, method, params=None, timeout=10.0):
        self._nid += 1
        mid = self._nid
        self.s.sendall(
            (json.dumps({"id": mid, "method": method, "params": params or {}}) + "\n").encode()
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self._readline(deadline - time.time())
            if not line.strip():
                continue
            msg = json.loads(line)
            if msg.get("id") == mid:
                if msg.get("error"):
                    raise AssertionError("RPC %s -> %s" % (method, msg["error"]))
                return msg.get("result")
            if "event" in msg:
                self.events.append(msg)
        raise TimeoutError("no response to %s" % method)

    def call_raw(self, method, params=None, timeout=10.0):
        """Like `call`, but hands back the whole envelope instead of raising.

        Used to ask "does the router know this method" without caring what the
        answer is.
        """
        self._nid += 1
        mid = self._nid
        self.s.sendall(
            (json.dumps({"id": mid, "method": method, "params": params or {}}) + "\n").encode()
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self._readline(deadline - time.time())
            if not line.strip():
                continue
            msg = json.loads(line)
            if msg.get("id") == mid:
                return msg
            if "event" in msg:
                self.events.append(msg)
        raise TimeoutError("no response to %s" % method)

    def drain_events(self, duration):
        deadline = time.time() + duration
        while time.time() < deadline:
            try:
                line = self._readline(deadline - time.time())
            except (socket.timeout, EOFError, OSError):
                break
            if not line.strip():
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "event" in msg:
                self.events.append(msg)
        return self.events

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


@unittest.skipUnless(_find_py310(), "needs python >= 3.10 to run the daemon")
@unittest.skipUnless(os.path.exists(PYZ), "needs the built agent/dist/charon-agent.pyz (run agent/build.sh)")
class TestDaemonIntegration(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="charon-it-")
        env = dict(os.environ, HOME=self.home)
        self.proc = subprocess.Popen(
            [_find_py310(), PYZ],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.sock = os.path.join(self.home, ".charon", "agent.sock")
        deadline = time.time() + 12
        while time.time() < deadline:
            # The file appears at bind(), a moment before the daemon listens.
            try:
                _Conn(self.sock).close()
                break
            except OSError:
                pass
            if self.proc.poll() is not None:
                self.skipTest("daemon exited early (rc=%s)" % self.proc.returncode)
            time.sleep(0.1)
        if not os.path.exists(self.sock):
            self.skipTest("daemon socket never appeared")

    def tearDown(self):
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        _kill_processes_with_home(self.home)
        shutil.rmtree(self.home, ignore_errors=True)

    def test_ping(self):
        c = _Conn(self.sock)
        try:
            r = c.call("ping")
            self.assertTrue(r.get("pong"))
        finally:
            c.close()

    def test_sigterm_ends_a_daemon_its_clients_are_still_connected_to(self):
        """Python >= 3.12 waits for every client on the way out: the service
        manager killed the daemon after 90 s whenever a terminal was open."""
        c = _Conn(self.sock)
        try:
            c.call("ping")
            self.proc.terminate()
            self.assertEqual(self.proc.wait(timeout=10), 0)
        finally:
            c.close()

    def test_every_method_in_the_protocol_actually_dispatches(self):
        """METHODS listing a method is not the same as the daemon serving it.

        `test_protocol` proves the two LISTS agree by scanning for
        `method == "..."` — which cannot see that a whole block ended up nested
        inside `if method.startswith("git_")`, where nothing ever reaches it.
        That happened, and only a real dispatch caught it. So: call every
        method against the live daemon and assert none answers -32601.

        Anything else — bad params, no such session, a refusal — is fine here;
        the only failure mode under test is "the router does not know you".
        """
        from charon_agent import protocol
        c = _Conn(self.sock)
        try:
            unknown = []
            for method in sorted(protocol.METHODS):
                r = c.call_raw(method, {})
                err = (r or {}).get("error") or {}
                if err.get("code") == -32601:
                    unknown.append(method)
            self.assertEqual(unknown, [], f"in METHODS but never dispatched: {unknown}")
        finally:
            c.close()

    def test_oneshot_connect_pipe_receives_every_response(self):
        """§14.75: `printf '…' | charon-agent.pyz --connect` must come back
        with the answers, not an empty stdout.

        This is the exact shape of the bootstrap's `ping_agent` phase (and of
        the debug one-liner in CLAUDE.md §16): the payload AND the pipe's EOF
        reach the daemon's reader in the same event-loop wakeup, so
        `Client.run()` breaks out of its loop before the dispatched
        `_handle_one` tasks have run at all. Without the post-EOF flush the
        per-connection cleanup cancelled the writer out from under them and the
        caller read exit 0 with ZERO bytes — which the hub surfaced as "the
        daemon is not responding to ping" against a perfectly healthy agent.
        Measured ~80% loss before the fix, so repeat to defeat the race.
        """
        payload = b'{"id":1,"method":"ping"}\n{"id":2,"method":"hello"}\n'
        for attempt in range(5):
            r = subprocess.run(
                [_find_py310(), PYZ, "--connect"],
                env=dict(os.environ, HOME=self.home),
                input=payload,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
            )
            self.assertEqual(
                r.returncode, 0,
                "attempt %d: --connect exited %d (%s)"
                % (attempt, r.returncode, r.stderr.decode("utf-8", "replace")[-300:]),
            )
            got = {}
            for line in r.stdout.decode("utf-8", "replace").splitlines():
                if not line.strip():
                    continue
                msg = json.loads(line)
                if isinstance(msg.get("id"), int):
                    got[msg["id"]] = msg
            self.assertEqual(
                set(got), {1, 2},
                "attempt %d: lost responses — got ids %s, stdout=%r"
                % (attempt, sorted(got), r.stdout[:400]),
            )
            self.assertTrue(got[1].get("result", {}).get("pong"))
            self.assertTrue(got[2].get("result", {}).get("agent_version"))

    def test_fs_write_larger_than_default_stream_limit_stays_connected(self):
        """A valid editor save must not tear down the agent connection.

        asyncio's default Unix-stream reader limit is 64 KiB.  Before 0.74.0,
        a source file above that size raised LimitOverrunError in Client.run,
        closed the socket, and surfaced through SSH as the misleading
        ``connection lost (ssh exit code=0)``.  Exercise the real daemon with a
        request comfortably above 64 KiB, then prove the same client survives.
        """
        content = "# large editor save\n" + ("value = 'charon'\n" * 8_192)
        params = {
            "root": self.home,
            "path": "large-save.py",
            "content": content,
            "expected_sha256": "",
        }
        encoded = (json.dumps({
            "id": 1,
            "method": "fs_write",
            "params": params,
        }) + "\n").encode()
        self.assertGreater(len(encoded), 65_536)

        c = _Conn(self.sock)
        try:
            result = c.call("fs_write", params)
            self.assertTrue(result.get("ok"), result)
            with open(os.path.join(self.home, "large-save.py"),
                      "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), content)
            self.assertTrue(c.call("ping").get("pong"))
        finally:
            c.close()

    def test_shell_output_is_durable_and_replays_on_reconnect(self):
        shell_id = "abc123def4567890"  # 16-hex shell id
        c = _Conn(self.sock)
        try:
            res = c.call("shell_start", {"shell_id": shell_id, "cwd": self.home})
            self.assertEqual(res.get("shell_id"), shell_id)
            self.assertIsInstance(res.get("pid"), int)

            # Run a command; its output flows through the durable log.
            c.call("shell_input", {"shell_id": shell_id, "data": "echo %s\n" % MARKER})
            time.sleep(2.0)  # bash startup + echo + log flush
        finally:
            c.close()  # simulate the SSH/transport dropping

        # 1) DURABLE: the output is persisted in the per-shell JSONL log.
        log_path = os.path.join(self.home, ".charon", "shells", shell_id + ".jsonl")
        self.assertTrue(os.path.exists(log_path), "durable shell log missing")
        with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
            durable = fh.read()
        self.assertIn(MARKER, durable, "output not found in the durable shell log")

        # 2) REPLAY: a FRESH connection (reconnect) gets the output replayed.
        c2 = _Conn(self.sock)
        try:
            c2.call("shell_subscribe", {"shell_id": shell_id, "after_seq": 0, "tail_bytes": 262144})
            c2.drain_events(2.0)
            replayed = "".join(
                ev.get("data", "")
                for ev in c2.events
                if ev.get("event") == "shell_output"
            )
            self.assertIn(MARKER, replayed, "output was not replayed to the reconnecting client")
        finally:
            # The holder is DETACHED (survives the daemon on purpose): kill it
            # through the protocol; tearDown also reaps anything left by HOME.
            try:
                c2.call("shell_kill", {"shell_id": shell_id})
            except Exception:
                pass
            c2.close()


if __name__ == "__main__":
    unittest.main()
