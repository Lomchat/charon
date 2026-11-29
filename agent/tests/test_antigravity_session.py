"""Antigravity turn model and gates against a fake `agy acp` (fixtures/fake_agy.py).

What would break silently without it: a steered prompt answers `end_turn`
at once, so a session ending its turn on the FIRST answer would report the run
finished while agy still works (a second `stop`, and inputs read twice).
"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from charon_agent import antigravity_runtime as rt
from charon_agent.antigravity_session import AntigravitySession, _classify_failure

FAKE = os.path.join(os.path.dirname(__file__), 'fixtures', 'fake_agy.py')


class AntigravitySessionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        home = Path(self.tmp.name)
        self._saved = (rt.account_home, rt.acp_argv, rt.availability)
        rt.account_home = lambda _acct: home
        rt.acp_argv = lambda _home: [sys.executable, '-I', FAKE]
        rt.availability = lambda: (True, '')
        self.events = []
        self.s = AntigravitySession('s1', cwd=self.tmp.name, name='t', permission_mode='default',
                                    claude_session_id=None, emit=self.events.append,
                                    on_state_change=lambda: None, model='m-two', effort='low',
                                    session_config={'accountProfile': 'a' * 16})
        await self.s.start()
        await asyncio.wait_for(self.s._ready_evt.wait(), 10)

    async def asyncTearDown(self):
        await self.s.stop()
        rt.account_home, rt.acp_argv, rt.availability = self._saved
        self.tmp.cleanup()

    def of(self, name):
        return [e for e in self.events if e['event'] == name]

    async def until(self, pred, timeout=10.0):
        end = asyncio.get_running_loop().time() + timeout
        while not pred():
            if asyncio.get_running_loop().time() > end:
                self.fail(f'timed out; events: {[e["event"] for e in self.events]}')
            await asyncio.sleep(0.05)

    async def test_start_applies_model_and_effort(self):
        self.assertEqual(self.s._config['model']['currentValue'], 'm-two')
        self.assertEqual(self.s._config['thought_level']['currentValue'], 'low')
        self.assertEqual([e['model'] for e in self.of('effective_model')], ['m-two'])
        self.assertEqual(self.of('session_id')[0]['claude_session_id'], 'native-1')

    async def test_steered_prompt_ends_one_turn(self):
        await self.s.send_input('slow', client_message_id='c1')
        await self.until(lambda: any(e.get('delta') == 'working' for e in self.of('assistant_text')))
        await self.s.send_input('more', client_message_id='c2')
        await self.until(lambda: self.of('stop'))
        await asyncio.sleep(0.5)
        stops = self.of('stop')
        self.assertEqual(len(stops), 1, stops)
        self.assertEqual(stops[0]['inputs'], ['c1', 'c2'])
        self.assertEqual(len([u for u in self.of('usage') if u.get('final')]), 1)
        self.assertEqual(self.s.status, 'active')

    async def test_permission_round_trip(self):
        await self.s.send_input('tool')
        await self.until(lambda: self.of('permission_request'))
        card = self.of('permission_request')[0]
        self.assertEqual(card['tool'], 'Bash')
        self.assertEqual(card['input']['command'], 'ls')
        self.assertTrue(self.s.respond_permission(card['id'], True))
        await self.until(lambda: self.of('stop'))
        result = self.of('tool_result')[0]
        self.assertEqual((result['content'], result['is_error']), ('file.txt\n', False))
        self.assertIn('allowed', ''.join(e['delta'] for e in self.of('assistant_text')))


class AntigravityFailureTest(unittest.TestCase):
    """agy reports an exhausted quota as chat text + `end_turn`: only the error
    step's payload (or a `refusal`) says so. Missed, a limited session looks
    finished and never waits for its reset."""

    def test_quota_and_api_errors(self):
        self.assertEqual(_classify_failure('', 'refusal')[0], 'rate_limit')
        kind, _, reset = _classify_failure(
            'RESOURCE_EXHAUSTED (code 429): Quota exhausted. Resets in 4m42s.', 'end_turn')
        self.assertEqual(kind, 'rate_limit')
        self.assertAlmostEqual(reset, int(__import__('time').time()) + 282, delta=5)
        kind, _, reset = _classify_failure(
            'Error 429, Message: over quota, Status: RESOURCE_EXHAUSTED '
            '[reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2030-01-01T00:00:00Z]', 'end_turn')
        self.assertEqual((kind, reset), ('rate_limit', 1893456000))
        self.assertEqual(_classify_failure('Error 503, Message: overloaded, Status: UNAVAILABLE', 'end_turn')[:2],
                         ('turn_failed', 'overloaded'))


if __name__ == '__main__':
    unittest.main()
