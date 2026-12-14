"""Claude restarts and live effort (§14.35, §14.74).

A session the CLI named at init but that never had a turn has no transcript:
`--resume <id>` fails ("No conversation found"), so its restart must start it
fresh under the SAME id. And an effort change applies live through
`apply_flag_settings`, whose `effortLevel` turns ultracode OFF unless the
`ultracode` key rides along."""
import asyncio
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


def _session(events, **kw):
    from charon_agent.session import AgentSession
    return AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                        on_state_change=lambda: None, emit=events.append, **kw)


class ClaudeRestartTest(unittest.TestCase):
    def _start_options(self, s):
        """The ClaudeAgentOptions `_run` builds, captured at the client."""
        from charon_agent import session as mod
        seen = []

        class Options:  # the SDK is not installed where tests run
            __dataclass_fields__ = {"session_id": None, "resume": None}

            def __init__(self, **kw):
                self.session_id = kw.pop("session_id", None)
                self.resume = kw.pop("resume", None)

        class Client:
            def __init__(self, options):
                seen.append(options)

            async def __aenter__(self):
                raise RuntimeError("stop here")

            async def __aexit__(self, *a):
                return False

        async def status(*a, **k):
            return {}

        with mock.patch.object(mod, "ClaudeAgentOptions", Options), \
                mock.patch.object(mod, "HookMatcher", lambda **k: k), \
                mock.patch.object(mod, "ClaudeSDKClient", Client), \
                mock.patch.object(mod, "account_status", status), \
                mock.patch.object(s, "_goal_transcript", lambda: None):
            asyncio.run(s._run())
        return seen[0]

    def test_a_session_without_a_turn_restarts_under_its_own_id(self):
        from charon_agent.session_ops import build_session
        s = _session([], claude_session_id=None)
        s.claude_session_id = "11111111-2222-3333-4444-555555555555"  # named at init
        row = {**s.to_persist(), "status": "sleeping"}
        restored = build_session(row, emit=lambda e: None, on_state_change=lambda: None,
                                 socket_path="/tmp/none.sock")
        opts = self._start_options(restored)
        self.assertEqual(opts.session_id, s.claude_session_id)
        self.assertIsNone(opts.resume)

        # One turn writes the transcript: from then on, a resume.
        async def turn():
            restored._begin_turn()
        asyncio.run(turn())
        self.assertFalse(restored.to_persist()["native_empty"])
        opts = self._start_options(restored)
        self.assertEqual(opts.resume, s.claude_session_id)

    def test_effort_applies_live_and_keeps_ultracode(self):
        events: list = []
        s = _session(events, claude_session_id="x", effort="high",
                     session_config={"ultracode": True})
        sent: list = []

        async def control(req):
            sent.append(req)
            return {}

        s._client = type("C", (), {})()
        s._client._query = type("Q", (), {"_send_control_request": staticmethod(control)})()
        s._started_switches = (True, False)

        async def run():
            self.assertFalse(await s.set_effort("low"))
            self.assertEqual(sent[-1], {"subtype": "apply_flag_settings",
                                        "settings": {"effortLevel": "low", "ultracode": True}})
            # A switch is construction-time: still pending till a restart, and
            # the running CLI keeps the ultracode it started with.
            self.assertTrue(await s.set_effort("max", ultracode=False))
            self.assertEqual(sent[-1]["settings"], {"effortLevel": "max", "ultracode": True})

        asyncio.run(run())
        changed = [e for e in events if e.get("event") == "effort_changed"]
        self.assertEqual([e["applied_at_next_start"] for e in changed], [False, True])


if __name__ == "__main__":
    unittest.main()
