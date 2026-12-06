"""A waiting input no turn has read can be withdrawn (§14.125): still in our
queue ⇒ dropped there; written to the CLI ⇒ `cancel_async_message` with its
uuid, and no `inputs_taken` may name it afterwards."""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


class CancelInputTest(unittest.TestCase):
    def _session(self, events):
        from charon_agent.session import AgentSession
        s = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                         claude_session_id=None, on_state_change=lambda: None,
                         emit=events.append)
        s.status = "thinking"
        return s

    def test_queued_then_written(self):
        events: list = []
        s = self._session(events)
        sent: list = []

        async def control(req):
            sent.append(req)
            return {"cancelled": True, "message_uuid": req["message_uuid"]}

        s._client = type("C", (), {})()
        s._client._query = type("Q", (), {"_send_control_request": staticmethod(control)})()

        async def run():
            ans = await s.send_input("later", client_message_id="c-1")
            self.assertTrue(ans["cancel"])
            # Not written yet: dropped from our own queue, the CLI never asked.
            self.assertEqual(await s.cancel_input("c-1"), {"ok": True, "cancelled": True})
            self.assertTrue(s._stdin_queue.empty())
            self.assertEqual(sent, [])

            # Written mid-turn: the CLI withdraws it by its uuid.
            u = s._prompt_uuid(cmid="c-2", peer=None)
            s._waiting[u] = "c-2"
            self.assertEqual(await s.cancel_input("c-2"), {"ok": True, "cancelled": True})
            self.assertEqual(sent, [{"subtype": "cancel_async_message", "message_uuid": u}])
            s._inputs_taken([u])
            self.assertNotIn("inputs_taken", [e.get("event") for e in events])

            # Already read: nothing asked, too late.
            self.assertEqual(await s.cancel_input("c-3"),
                             {"ok": True, "cancelled": False, "reason": "read"})

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
