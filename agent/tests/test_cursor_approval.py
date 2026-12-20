"""A Cursor approval card always resolves: answer, stop and expiry all hand the
SDK a decision, never leave its bridge thread waiting (§14.103)."""
import asyncio
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import cursor_session  # noqa: E402
from charon_agent.cursor_session import CursorSession  # noqa: E402


class _Rejected:
    def __init__(self, reason, interrupt=False):
        self.reason = reason


class _Approved:
    pass


_SDK = types.SimpleNamespace(ToolRejected=_Rejected, ToolApproved=_Approved)
_SHELL = types.SimpleNamespace(kind="shell", command="rm -rf x", working_directory="/w", reason=None)


class CursorApprovalTestCase(unittest.IsolatedAsyncioTestCase):
    def _session(self):
        self.events = []
        return CursorSession("c", cwd="/tmp", name=None, permission_mode="ask",
                             claude_session_id=None, emit=self.events.append,
                             on_state_change=lambda: None)

    async def _ask(self, s):
        task = asyncio.create_task(s._on_tool_approval(_SHELL))
        await asyncio.sleep(0)
        gate = next(e for e in self.events if e["event"] == "permission_request")
        return task, gate

    async def test_answers_map_to_decisions(self):
        with mock.patch.object(cursor_session, "require_sdk", return_value=_SDK):
            s = self._session()
            task, gate = await self._ask(s)
            self.assertEqual(gate["tool"], "Bash")
            self.assertTrue(s.respond_permission(gate["id"], True))
            self.assertIsInstance(await task, _Approved)
            self.events.clear()
            task, gate = await self._ask(s)
            s.respond_permission(gate["id"], False)
            self.assertIsInstance(await task, _Rejected)

    async def test_stop_and_expiry_reject(self):
        with mock.patch.object(cursor_session, "require_sdk", return_value=_SDK):
            s = self._session()
            task, _ = await self._ask(s)
            s._cancel_gates()
            self.assertIsInstance(await task, _Rejected)
            self.assertEqual(s._gates, {})
            self.events.clear()
            with mock.patch.object(cursor_session, "GATE_TIMEOUT_S", 0.01):
                self.assertIsInstance(await s._on_tool_approval(_SHELL), _Rejected)
            self.assertEqual(self.events[-1]["outcome"], "expired")
            self.assertEqual(s._gates, {})


if __name__ == "__main__":
    unittest.main()
