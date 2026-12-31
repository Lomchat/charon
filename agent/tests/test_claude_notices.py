"""Claude stream facts the SDK hands over raw (§14.138, §6 events).

- `prompt_suggestion` is a type the SDK's parser DROPS: `_sdk_messages` lifts
  it off the raw stream and must still pass every other message through the
  SDK's own parser, in order (it replaces the reader of every Claude session
  that asks for suggestions).
- `api_retry` is progress (`retrying`), never the turn's error, and only
  while a turn runs (idle, no frame would retire the banner).
- refusals and automatic denials are one notice EACH (`each`).
"""
import asyncio
import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from charon_agent.session import AgentSession, PromptSuggestion, _sdk_messages  # noqa: E402


class ClaudeStreamFactsTest(unittest.TestCase):
    def test_raw_reader_lifts_suggestions_and_parses_the_rest(self):
        lines = [
            {"type": "system", "subtype": "status", "status": None, "session_id": "s", "uuid": "u1"},
            {"type": "prompt_suggestion", "suggestion": "  run the tests  ", "session_id": "s", "uuid": "u2"},
            {"type": "prompt_suggestion", "suggestion": "", "session_id": "s", "uuid": "u3"},
        ]

        async def receive():
            for line in lines:
                yield line

        client = types.SimpleNamespace(_query=types.SimpleNamespace(receive_messages=receive))

        async def collect():
            # The SDK's own parser in production (absent from CI's Python).
            return [ev async for ev in _sdk_messages(client, lambda d: ("parsed", d["uuid"]))]

        out = asyncio.run(collect())
        self.assertEqual(out[0], ("parsed", "u1"))
        self.assertIsInstance(out[1], PromptSuggestion)
        self.assertEqual(out[1].text, "run the tests")
        self.assertEqual(len(out), 2)   # an empty one says nothing

    def test_system_facts(self):
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=lambda _e: None, session_config={"promptSuggestions": True})
        # The hub's per-start flag survives the agent's config normalization.
        self.assertIs(session.session_config.get("promptSuggestions"), True)
        SystemMessage = type("SystemMessage", (), {})

        def frame(subtype, **data):
            ev = SystemMessage()
            ev.subtype, ev.data = subtype, {"subtype": subtype, **data}
            return session._translate(ev)

        retry = dict(attempt=3, max_retries=10, retry_delay_ms=20000, error_status=529, error="overloaded")
        session.status = "active"
        self.assertEqual(frame("api_retry", **retry), [])
        session.status = "thinking"
        self.assertEqual(frame("api_retry", **retry), [{
            "event": "error", "msg": "API overloaded (529) · retry 3/10 · in 20 s",
            "fatal": False, "retrying": True,
        }])
        denied = frame("permission_denied", tool_name="Bash", tool_use_id="t1",
                       decision_reason_type="classifier", message="Denied by auto mode")
        self.assertEqual(denied[0]["summary"], "Bash refused by auto mode's classifier")
        refused = frame("model_refusal_fallback", trigger="refusal", direction="retry",
                        original_model="claude-opus-5-5", fallback_model="claude-sonnet-5-5",
                        request_id=None, content="Retried", api_refusal_category="bio")
        self.assertEqual(refused[0]["summary"], "opus-5-5 declined (bio); sonnet-5-5 answered")
        # The session's model is swapped; a sub-agent's own fallback is not that.
        self.assertEqual(refused[0]["substitution"], {
            "asked": "claude-opus-5-5", "got": "claude-sonnet-5-5", "why": "safeguards: bio"})
        local = frame("model_refusal_fallback", trigger="refusal", direction="retry", scope="local",
                      original_model="claude-opus-5-5", fallback_model="claude-sonnet-5-5",
                      request_id=None, content="Retried")
        self.assertNotIn("substitution", local[0])
        self.assertTrue(denied[0]["each"] and refused[0]["each"])

    def test_a_refusal_nobody_answers_ends_the_turn_with_one_fact(self):
        """`switchModelsOnFlag: false` (measured on CLI 2.1.357): the CLI says
        `no_fallback`, then writes its own "API Error" bubble. The hub gets one
        `declined`, never that bubble; a sub-agent's refusal ends no turn."""
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=lambda _e: None, session_config={"switchModelsOnFlag": False})

        def ev(kind, **fields):
            return session._translate(type(kind, (), fields)())

        def refuse():
            return ev("SystemMessage", subtype="model_refusal_no_fallback", data={
                "subtype": "model_refusal_no_fallback", "original_model": "claude-opus-5-6",
                "api_refusal_category": "bio", "content": ""})

        def bubble(**kw):
            return ev("AssistantMessage", model="<synthetic>", stop_reason="refusal", error="invalid_request",
                      content=[type("TextBlock", (), {"text": "API Error: …"})()], **kw)

        def done():
            return ev("ResultMessage", subtype="success", is_error=True, terminal_reason="api_error")

        self.assertEqual(refuse(), [])
        said = bubble()
        self.assertEqual([e["event"] for e in said], ["provider_notice"])
        self.assertEqual(said[0]["declined"], {
            "model": "claude-opus-5-6", "why": "safeguards: bio", "by_setting": True, "withdrawn": True})
        self.assertNotIn("provider_notice", [e["event"] for e in done()])
        # Work already done stays in the CLI's context.
        ev("AssistantMessage", model="claude-opus-5-6",
           content=[type("ToolUseBlock", (), {"id": "t", "name": "Bash", "input": {}})()])
        refuse()
        self.assertIs(bubble()[0]["declined"]["withdrawn"], False)
        done()
        refuse()
        part = bubble(parent_tool_use_id="t")
        self.assertNotIn("declined", part[0])
        self.assertIn("assistant_text", [e["event"] for e in part])

    def test_the_clis_own_error_text_is_the_turns_error_never_an_answer(self):
        """`AssistantMessage.error` is a plain string on the current SDK: read
        as an object it never reached the hub, and "API Error: …" stood in the
        chat as if the model had said it."""
        session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                               claude_session_id=None, on_state_change=lambda: None,
                               emit=lambda _e: None, session_config={})

        def message(model, **kw):
            return session._translate(type("AssistantMessage", (), {
                "model": model, "content": [type("TextBlock", (), {"text": "API Error: 529 overloaded"})()], **kw})())

        self.assertEqual(message("<synthetic>", error="server_error"), [
            {"event": "turn_error", "kind": "server_error", "message": "API Error: 529 overloaded"}])
        # A model quoting an error, and a sub-agent's, stay text.
        self.assertIn("assistant_text", [e["event"] for e in message("claude-opus-5-6")])
        sub = [e["event"] for e in message("<synthetic>", error="server_error", parent_tool_use_id="t")]
        self.assertEqual(sub, ["assistant_text"])


if __name__ == "__main__":
    unittest.main()
