"""Rewind/compact are DECLARED per backend, and the resume path resets the queue.

`_rewind_claude_session` swaps the live writer onto a native transcript fork —
a Claude mechanism. What the dispatch must NOT do is fall through to it for a
backend that never declared a rewind: it clears `claude_session_id`, which for
every backend but Claude is the ONLY resume handle there is.
"""
import asyncio
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent.server import Server  # noqa: E402
from charon_agent.protocol import ERR_INVALID_PARAMS, RpcError  # noqa: E402


class _Session:
    kind = "claude"

    def __init__(self):
        self.claude_session_id = "old-native-id"
        self.cwd = "/srv/project"
        self.name = "review me"
        self.status = "active"
        self._stdin_queue = asyncio.Queue()
        self._stopped = asyncio.Event()
        self._stopped.set()
        self._ready_evt = asyncio.Event()
        self._session_id_emitted = True
        self._main_task = object()
        self._client = object()
        self._client_ctx = object()
        self._cli_title_value = "old"
        self._error_msg = "old error"
        self.events = []
        self.stops = []
        self.starts = 0
        self.saves = 0

    async def stop(self, *, mark="sleeping"):
        self.stops.append(mark)

    async def start(self):
        self.starts += 1

    async def _save_state(self):
        self.saves += 1

    def _emit(self, event, **fields):
        self.events.append((event, fields))


class ClaudeRewindTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="charon-rewind-")
        root = Path(self.tmp.name)
        self.server = Server(socket_path=root / "agent.sock", state_path=root / "state.json")
        self.server.schedule_save = lambda: None

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def test_branches_at_the_kept_message_then_restarts_same_session(self):
        calls = []
        sdk = types.ModuleType("claude_agent_sdk")

        def fork_session(session_id, **kwargs):
            calls.append((session_id, kwargs))
            return {"session_id": "rewound-native-id"}

        sdk.fork_session = fork_session
        session = _Session()
        with patch.dict(sys.modules, {"claude_agent_sdk": sdk}):
            result = await self.server._rewind_claude_session(session, "kept-message-uuid")

        self.assertEqual(calls, [("old-native-id", {
            "directory": "/srv/project",
            "up_to_message_id": "kept-message-uuid",
            "title": "review me",
        })])
        self.assertEqual(session.stops, ["sleeping"])
        self.assertEqual(session.starts, 1)
        self.assertEqual(session.claude_session_id, "rewound-native-id")
        self.assertEqual(session.status, "starting")
        self.assertEqual(session.events, [
            ("session_id", {"claude_session_id": "rewound-native-id"}),
        ])
        self.assertEqual(result["strategy"], "fork")

    async def test_rewind_before_first_prompt_starts_fresh(self):
        session = _Session()
        result = await self.server._rewind_claude_session(session, None)

        self.assertIsNone(session.claude_session_id)
        self.assertEqual(session.events, [])
        self.assertEqual(session.starts, 1)
        self.assertEqual(result["strategy"], "fresh")
        self.assertIsNone(result["claude_session_id"])


class RewindPolicyTest(unittest.IsolatedAsyncioTestCase):
    """A backend that declares no rewind/compact gets -32602, not Claude's."""

    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="charon-policy-")
        root = Path(self.tmp.name)
        self.server = Server(socket_path=root / "agent.sock", state_path=root / "state.json")
        self.server.schedule_save = lambda: None
        self.session = _Session()
        self.session.kind = "cursor"
        self.session.send_inputs = []

        async def send_input(content, **_kw):
            self.session.send_inputs.append(content)
        self.session.send_input = send_input
        self.server.sessions["sid"] = self.session

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def test_rewind_is_refused_instead_of_destroying_the_handle(self):
        with self.assertRaises(RpcError) as ctx:
            await self.server._handle_session_rpc(
                "rollback_session", {"session_id": "sid"}, None)
        self.assertEqual(ctx.exception.code, ERR_INVALID_PARAMS)
        # THE point: the resume handle is untouched.
        self.assertEqual(self.session.claude_session_id, "old-native-id")
        self.assertEqual(self.session.starts, 0)

    async def test_compact_is_refused_instead_of_prompting_the_model(self):
        from charon_agent.providers import PROVIDERS, ProviderSpec
        self.session.kind = "nocompact"
        spec = ProviderSpec("nocompact", "session_config", lambda: None, lambda: (True, ""),
                            rewind=None, compact=None)
        with patch.dict(PROVIDERS, {"nocompact": spec}), self.assertRaises(RpcError) as ctx:
            await self.server._handle_session_rpc(
                "compact_session", {"session_id": "sid"}, None)
        self.assertEqual(ctx.exception.code, ERR_INVALID_PARAMS)
        # `/compact` would have reached the model as a literal prompt.
        self.assertEqual(self.session.send_inputs, [])

    async def test_native_compact_never_sends_the_command(self):
        calls = []

        async def compact():
            calls.append("compact")
            return {"ok": True}
        self.session.compact = compact
        await self.server._handle_session_rpc("compact_session", {"session_id": "sid"}, None)
        self.assertEqual((calls, self.session.send_inputs), (["compact"], []))


class ResumeQueueResetTest(unittest.IsolatedAsyncioTestCase):
    """`resume_session` must hand the new run loop an EMPTY queue.

    `stop()` pushes an EOF sentinel; when the loop has already exited (a failed
    start, or a stop that timed out and cancelled the task) that sentinel STAYS.
    The next loop then emits ready/active and immediately reads it — a session
    that reports itself alive and never executes another turn, with no error
    anywhere.
    """

    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="charon-resume-")
        root = Path(self.tmp.name)
        self.server = Server(socket_path=root / "agent.sock", state_path=root / "state.json")
        self.server.schedule_save = lambda: None

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def test_a_leftover_eof_sentinel_never_reaches_the_new_loop(self):
        session = _Session()
        session.status = "sleeping"
        session._main_task = None
        session._stdin_queue.put_nowait(None)          # the stale sentinel
        session._stdin_queue.put_nowait({"content": "x"})  # and stale input
        self.server.sessions["sid"] = session

        result = await self.server._handle_session_rpc(
            "resume_session", {"session_id": "sid"}, None)

        self.assertTrue(result["ok"])
        self.assertEqual(session.starts, 1)
        self.assertTrue(session._stdin_queue.empty())


class CompactingStatusTest(unittest.TestCase):
    """The CLI's `system/status` frames → ONE `compacting` event per change.

    The hub closes the composer on it: a missed end would leave the box shut,
    so the turn's end always closes a compaction the CLI never closed."""

    def test_status_frames_and_turn_end(self):
        from charon_agent.session import AgentSession
        events = []
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=events.append)
        SystemMessage = type("SystemMessage", (), {})

        def frame(subtype, **data):
            ev = SystemMessage()
            ev.subtype, ev.data = subtype, {"subtype": subtype, **data}
            return [e for e in session._translate(ev) if e["event"] == "compacting"]

        self.assertEqual(frame("status", status="compacting"), [{"event": "compacting", "active": True}])
        self.assertEqual(frame("status", status="compacting"), [])   # keepalive: no repeat
        self.assertEqual(frame("status", status="requesting"), [])  # not an end
        self.assertEqual(frame("compact_boundary"), [{"event": "compacting", "active": False}])
        self.assertEqual(frame("status", status=None), [])

        frame("status", status="compacting")
        session.status = "thinking"
        session._end_turn()    # interrupted: no closing status frame
        self.assertFalse(session.compacting)
        self.assertIn("compacting", [e.get("event") for e in events])


class WaitingSubAgentTest(unittest.TestCase):
    """CLI ≥ 2.1.333: a sub-agent that ends a PASS while its own agents work
    sends a `completed` notification flagged `waiting_on_agents`. Read as a
    finish, the run looked done while it still worked."""

    def test_waiting_notification_stays_running(self):
        from charon_agent.session import AgentSession
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=lambda _: None)
        TaskNotificationMessage = type("TaskNotificationMessage", (), {})

        def note(**data):
            ev = TaskNotificationMessage()
            ev.task_id, ev.status, ev.summary, ev.data = "t1", "completed", "Waiting on agents", data
            return [e for e in session._translate(ev) if e["event"] == "bg_task"][0]

        waiting = note(waiting_on_agents=True)
        self.assertEqual((waiting["kind"], waiting["status"], waiting.get("waiting")), ("updated", "running", True))
        self.assertNotIn("summary", waiting)
        self.assertIsNot(waiting.get("terminal"), True)
        done = note(turn_limit={"turns": 50, "note": "limit"})
        self.assertEqual((done["kind"], done.get("stop_cause")), ("finished", "turn_limit"))

    def test_a_late_frame_of_an_earlier_run_ends_nothing(self):
        """A resumed sub-agent keeps its task_id under a new, greater run_id."""
        from charon_agent.session import AgentSession
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=lambda _: None)

        def frame(kind, **data):
            ev = type(kind, (), {})()
            ev.task_id, ev.status, ev.data = "t1", "completed" if "Notif" in kind else None, data
            return [e["kind"] for e in session._translate(ev) if e["event"] == "bg_task"]

        self.assertEqual(frame("TaskStartedMessage", run_id="r1"), ["started"])
        self.assertEqual(frame("TaskStartedMessage", run_id="r2"), ["started"])
        self.assertEqual(frame("TaskNotificationMessage", run_id="r1"), [])
        self.assertEqual(frame("TaskNotificationMessage"), ["finished"])  # an older CLI names no run
        self.assertEqual(frame("TaskNotificationMessage", run_id="r2"), ["finished"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
