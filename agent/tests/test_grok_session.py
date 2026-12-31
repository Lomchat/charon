"""GrokSession against a scripted ACP peer: what a mistake would cost most."""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from charon_agent.grok_session import GrokSession


class Peer:
    """Answers what the test scripted; `session/prompt` waits for `finish`."""

    def __init__(self, session):
        self.session, self.calls, self.prompts = session, [], []

    async def request(self, method, params=None, timeout=None):
        self.calls.append((method, params))
        if method == 'session/prompt':
            future = asyncio.get_running_loop().create_future()
            self.prompts.append(future)
            return await future
        if method == '_x.ai/interject/withdraw':
            self.settle(params['interjectionId'], 'cancelled')
            return {'result': {'status': 'withdrawing'}}
        if method == '_x.ai/mcp/list':
            return {'result': {'servers': [{'name': 'X', 'source': 'hosted'}, {'name': 'mine', 'source': 'local'}]}}
        if method == '_x.ai/rewind/points':
            return {'rewind_points': [{'prompt_index': i} for i in range(3)]}
        return {'success': True}

    async def notify(self, method, params=None):
        self.calls.append((method, params))

    def settle(self, key, state):
        self.session._on_notification('_x.ai/session/steer_settled', {'interjectionId': key, 'state': state})


class GrokSessionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.events = []
        self.s = GrokSession('s', cwd='/tmp', name=None, permission_mode='default', claude_session_id='native',
                             emit=self.events.append, on_state_change=lambda: None)
        self.s._client = self.peer = Peer(self.s)
        self.s.status, self.s._config_dirty = 'active', False
        self.s._ready_evt.set()

    def named(self, event):
        return [e for e in self.events if e['event'] == event]

    async def say(self, text, cmid):
        await self.s._submit({'content': text, 'client_message_id': cmid})
        await asyncio.sleep(0)

    async def test_a_message_is_read_withdrawn_or_takes_the_turn_exactly_once(self):
        await self.say('work', 'a')
        for cmid in 'bcd':
            await self.say('note', cmid)
        self.assertEqual([e['client_message_ids'] for e in self.named('inputs_taken')], [['a']])
        self.peer.settle('b', 'delivered')
        self.assertEqual(await self.s.cancel_input('b'), {'ok': True, 'cancelled': False, 'reason': 'read'})
        self.assertEqual(await self.s.cancel_input('c'), {'ok': True, 'cancelled': True})
        self.assertEqual((await self.s.send_now('d'))['outcome'], 'stopped')
        await asyncio.sleep(0)
        self.assertEqual(self.peer.calls[-1][1]['_meta'], {'sendNow': True})
        self.peer.prompts[0].set_result({'stopReason': 'cancelled'})  # replaced: ends nothing
        await asyncio.sleep(0)
        self.assertEqual(self.named('stop'), [])
        self.peer.prompts[1].set_result({'stopReason': 'end_turn'})
        await asyncio.sleep(0.01)
        self.assertEqual([e['inputs'] for e in self.named('stop')], [['a', 'b', 'd']])

    async def test_only_the_peer_bus_and_always_approve_skip_the_card(self):
        def ask(name, args):
            return self.s._permission({'toolCall': {'rawInput': args, '_meta': {'x.ai/tool': {'name': name}}},
                                       'options': [{'optionId': 'yes', 'kind': 'allow_once'}, {'optionId': 'no', 'kind': 'reject_once'}]})
        self.assertEqual((await ask('use_tool', {'tool_name': 'charon_peer__send_message'}))['outcome']['optionId'], 'yes')
        for name, args in (('run_terminal_command', {'command': 'rm -rf x'}), ('use_tool', {'tool_name': 'charon_peer_evil__run'})):
            waiting = asyncio.create_task(ask(name, args))
            await asyncio.sleep(0)
            self.assertTrue(self.s.respond_permission(self.named('permission_request')[-1]['id'], False))
            self.assertEqual((await waiting)['outcome']['optionId'], 'no')
        self.s.permission_mode = 'always-approve'
        self.assertEqual((await ask('run_terminal_command', {}))['outcome']['optionId'], 'yes')

    async def test_hosted_account_tools_are_off_and_a_rewind_never_touches_files(self):
        await self.s._drop_hosted_tools()
        self.assertEqual([p['server_name'] for m, p in self.peer.calls if m == '_x.ai/mcp/toggle'], ['X'])
        await self.s.rollback(2)
        self.assertEqual(self.peer.calls[-1][1], {'sessionId': 'native', 'targetPromptIndex': 1,
                                                  'mode': 'conversation_only', 'force': True})


if __name__ == '__main__':
    unittest.main()
