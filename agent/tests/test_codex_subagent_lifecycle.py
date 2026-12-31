"""A Codex sub-agent's end must reach the agent's task ledger (§14.91), else
a peer request its sub-session works for is held forever (§14.93): Codex says
`completed` in the parent's stream only while the parent's turn runs; past it,
only the sub-agent's rollout does.

stdlib unittest only. Run with:
    python3 agent/tests/test_codex_subagent_lifecycle.py
"""
import asyncio
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest

if sys.version_info < (3, 10):
    raise unittest.SkipTest("charon_agent.server requires Python >= 3.10")

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import codex_session as cs  # noqa: E402
from charon_agent import server as server_mod  # noqa: E402
from charon_agent import session_ops  # noqa: E402
from pathlib import Path  # noqa: E402

PARENT = "01a226a3-6499-7842-967f-8912251a5fcc"
CHILD = "01a226a4-ee5c-7281-9c8b-76415f0d22f3"


class SubAgentActivityThreadItem:  # the SDK class name `_on_item` dispatches on
    def __init__(self, kind, at_ms):
        self.id = f"call-{kind}"
        self.kind = kind
        self.agent_thread_id = CHILD
        self.agent_path = "/root/reperage"
        self.started_at_ms = at_ms


def _session(codex_home):
    s = cs.CodexSession.__new__(cs.CodexSession)
    s.session_id = "sess-1"
    s.claude_session_id = PARENT
    s.codex_config = {"env": {"CODEX_HOME": codex_home}}
    s._client = object()
    s._active_turn = None
    s._streamed_items = set()
    s._subagent_monitor_task = None
    s.events = []
    s._emit = lambda ev, **kw: s.events.append({"event": ev, **kw})
    return s


def _rollout(home, lifecycle):
    """A state db naming CHILD as PARENT's sub-agent, and its rollout."""
    path = os.path.join(home, "rollout-child.jsonl")
    with open(path, "w") as f:
        f.write(json.dumps({"type": "session_meta", "payload": {}}) + "\n")
        for kind, at in lifecycle:
            stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(at)) + f".{int(at % 1 * 1000):03d}Z"
            f.write(json.dumps({"timestamp": stamp, "type": "event_msg",
                                "payload": {"type": kind}}) + "\n")
    db = sqlite3.connect(os.path.join(home, "state_5.sqlite"))
    db.execute("CREATE TABLE IF NOT EXISTS threads (id TEXT, source TEXT, rollout_path TEXT)")
    db.execute("DELETE FROM threads")
    db.execute("INSERT INTO threads VALUES (?, 'vscode', NULL)", (PARENT,))
    db.execute("INSERT INTO threads VALUES (?, ?, ?)", (CHILD, json.dumps(
        {"subagent": {"thread_spawn": {"parent_thread_id": PARENT, "depth": 1}}}), path))
    db.commit()
    db.close()


class CodexSubagentLifecycleTest(unittest.TestCase):
    def _track(self, s, items):
        bg, owned = set(), set()
        for kind, at in items:
            out = []
            s._on_item(SubAgentActivityThreadItem(kind, int(at * 1000)), phase="completed", out=out)
            for ev in out:
                session_ops.track_bg_tasks(bg, owned, ev)
        return bg, out

    def test_the_stream_s_completed_ends_the_task_and_a_new_message_reopens_it(self):
        with tempfile.TemporaryDirectory() as home:
            async def main():
                s = _session(home)
                t = time.time()
                bg, last = self._track(s, [("started", t), ("interacted", t + 1), ("completed", t + 2)])
                self.assertEqual(bg, set())
                self.assertEqual(last[0]["kind"], "finished")
                self.assertTrue(last[0]["terminal"])
                bg, last = self._track(s, [("interacted", t + 3)])
                self.assertEqual(last[0]["status"], "running")
                self.assertIn(CHILD, s._subagents_open)
                session_ops.track_bg_tasks(bg := set(), set(), last[0])
                self.assertEqual(bg, {CHILD})
                s._subagent_monitor_task.cancel()
            asyncio.run(main())

    def test_an_end_past_the_parent_s_turn_is_read_from_the_rollout(self):
        with tempfile.TemporaryDirectory() as home:
            async def main():
                s = _session(home)
                t = time.time() - 600
                self._track(s, [("started", t)])
                s._subagent_monitor_task.cancel()
                # Still at work: nothing ends.
                _rollout(home, [("task_started", t + 1)])
                await s._sync_subagents()
                self.assertEqual(s.events, [])
                # Its end, never announced in the stream: read from disk.
                _rollout(home, [("task_started", t + 1), ("task_complete", t + 60)])
                await s._sync_subagents()
                self.assertEqual([(e["kind"], e["status"]) for e in s.events], [("finished", "completed")])
                self.assertEqual(s._subagents_open, {})
                # Told to work again: the old end does not close it at once…
                s._subagents_known.add(CHILD)
                now = time.time()
                s._on_item(SubAgentActivityThreadItem("interacted", int(now * 1000)), phase="completed", out=[])
                s._subagent_monitor_task.cancel()
                await s._sync_subagents()
                self.assertIn(CHILD, s._subagents_open)
                # …but a message that started nothing does not hold it forever.
                s._subagents_open[CHILD]["since"] = now - cs._SUBAGENT_RESTART_GRACE_S - 1
                await s._sync_subagents()
                self.assertEqual(s._subagents_open, {})
                self.assertEqual(len(s.events), 2)
            asyncio.run(main())

    def test_stop_interrupts_the_running_turn_of_the_sub_agent(self):
        """Its turn id is only in its rollout, however far back; a thread that
        is not this session's, or that ended, is never interrupted."""
        with tempfile.TemporaryDirectory() as home:
            asked = []

            class Client:
                async def request(self, method, params, response_model=None):
                    if method == "thread/backgroundTerminals/list":
                        # Its command outlives the interrupt (CLI 0.180).
                        return type("R", (), {"data": [{"processId": "77"}], "next_cursor": None})()
                    if method == "thread/read":
                        return {}
                    asked.append((method, params))
                    _rollout(home, [("task_started", t + 1), ("turn_aborted", t + 9)])

            async def main():
                s = _session(home)
                s._client = type("C", (), {"_client": Client()})()
                s._known_descendants = {CHILD: {"model": None, "effort": None}}

                async def descendants():
                    return []
                s._codex_descendants = descendants
                self._track(s, [("started", t)])
                s._subagent_monitor_task.cancel()
                _rollout(home, [("task_started", t + 1)])
                path = os.path.join(home, "rollout-child.jsonl")
                with open(path) as f:
                    lines = f.read()
                lines = lines.replace('"type": "task_started"', '"type": "task_started", "turn_id": "turn-9"')
                with open(path, "w") as f:  # a long turn: megabytes past its start
                    f.write(lines + (json.dumps({"type": "response_item", "payload": "x" * 4000}) + "\n") * 700)
                await s.stop_bg_task(CHILD)
                self.assertEqual(asked, [
                    ("turn/interrupt", {"threadId": CHILD, "turnId": "turn-9"}),
                    ("thread/backgroundTerminals/terminate", {"threadId": CHILD, "processId": "77"})])
                self.assertEqual([(e["kind"], e["status"]) for e in s.events], [("finished", "killed")])
                with self.assertRaises(RuntimeError):
                    await s.stop_bg_task(CHILD)
                with self.assertRaises(RuntimeError):
                    await s.stop_bg_task(PARENT)
                self.assertEqual(len(asked), 2)
            t = time.time() - 60
            try:
                import openai_codex  # noqa: F401
            except ImportError:
                self.skipTest("the Codex SDK is not installed")
            asyncio.run(main())

    def test_a_sub_session_s_reply_is_not_held_by_a_sub_agent_that_ended_on_disk(self):
        # Its ledger never hears the end (a runtime predating the fix, or an
        # end past its turn): the daemon reads the rollout before holding.
        settle = server_mod._PEER_SETTLE_S
        server_mod._PEER_SETTLE_S = 0.05
        try:
            with tempfile.TemporaryDirectory() as home:
                class Fake:
                    def __init__(self, sid, handle, kind):
                        self.session_id, self.handle, self.kind = sid, handle, kind
                        self.status, self.inputs = "active", []

                    async def send_input(self, content, composed=False, **kw):
                        self.inputs.append(content)

                    def to_persist(self):
                        return {"session_id": self.session_id}

                src, tgt = Fake("s", "src", "claude"), Fake("t", "tgt", "codex")
                tgt.parent_session_id, tgt.claude_session_id = "s", PARENT
                tgt.codex_config = {"env": {"CODEX_HOME": home}}
                server = server_mod.Server(socket_path=Path(home) / "agent.sock",
                                           state_path=Path(home) / "state.json")
                server.sessions.update(s=src, t=tgt)

                def turn(text, tag=None):
                    extra = {"_peer_request_id": tag} if tag else {}
                    tgt.status = "thinking"
                    server._emit({"event": "status", "session_id": "t", "status": "thinking", **extra})
                    server._emit({"event": "assistant_text", "session_id": "t", "delta": text, **extra})
                    server._emit({"event": "stop", "session_id": "t", "subtype": "success", **extra})
                    tgt.status = "active"
                    server._emit({"event": "status", "session_id": "t", "status": "active"})

                async def run():
                    t = time.time()
                    mid = (await server.dispatch("peer_send", {
                        "source_session_id": "s", "handle": "tgt", "message": "prove it"}, None))["message_id"]
                    server._emit({"event": "bg_task", "session_id": "t", "kind": "started",
                                  "task_id": CHILD, "task_type": "codex_subagent", "_peer_request_id": mid})
                    _rollout(home, [("task_started", t)])
                    turn("Two proofs submitted.", tag=mid)
                    await asyncio.sleep(0.2)
                    held = server.peer_messages[mid]["status"]
                    # It ends on disk; nothing is streamed.
                    _rollout(home, [("task_started", t), ("task_complete", t + 1)])
                    await asyncio.sleep(0.3)
                    return mid, held

                mid, held = asyncio.run(run())
                self.assertEqual(held, "processing")
                row = server.peer_messages[mid]
                self.assertEqual(row["status"], "replied")
                self.assertEqual(row["reply"], "Two proofs submitted.")
                self.assertEqual(len(src.inputs), 1)
        finally:
            server_mod._PEER_SETTLE_S = settle


if __name__ == "__main__":
    unittest.main()
