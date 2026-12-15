"""Claude text preview: the main thread's text streams live as transient
`assistant_preview` frames, while its AssistantMessage stays the ONE durable
`assistant_text` — so a block is never written twice, whether it completes,
is retried, cut by the CLI or interrupted.
"""
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import session as session_mod  # noqa: E402
from charon_agent.session import AgentSession  # noqa: E402

StreamEvent = type("StreamEvent", (), {})
AssistantMessage = type("AssistantMessage", (), {})
ResultMessage = type("ResultMessage", (), {})
TextBlock = type("TextBlock", (), {})


def _stream(raw, parent=None):
    ev = StreamEvent()
    ev.event, ev.parent_tool_use_id = raw, parent
    return ev


def _start(msg_id="msg_1"):
    return _stream({"type": "message_start", "message": {"id": msg_id, "usage": {}}})


def _block(index=0, kind="text"):
    return _stream({"type": "content_block_start", "index": index, "content_block": {"type": kind}})


def _delta(text, index=0, kind="text_delta", parent=None):
    key = "thinking" if kind == "thinking_delta" else "text"
    return _stream({"type": "content_block_delta", "index": index, "delta": {"type": kind, key: text}}, parent)


def _stop(**extra):
    return _stream({"type": "message_stop", **extra})


def _assistant(text, parent=None, model="claude-opus-5-5", uuid="u-1"):
    ev = AssistantMessage()
    block = TextBlock()
    block.text = text
    ev.content, ev.model, ev.parent_tool_use_id, ev.error, ev.uuid = [block], model, parent, None, uuid
    return ev


class PreviewTest(unittest.TestCase):
    def setUp(self):
        self.session = AgentSession("sid", cwd="/tmp", name=None, permission_mode="normal",
                                    claude_session_id=None, on_state_change=lambda: None,
                                    emit=lambda _: None)
        self.session._session_id_emitted = True
        # Every delta is due: the throttle is covered by its own test.
        patcher = patch.object(session_mod, "_PREVIEW_EMIT_S", 0.0)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_events(self, *evs):
        out = []
        for ev in evs:
            out += [e for e in self.session._translate(ev) if e["event"] in ("assistant_preview", "assistant_text")]
        return out

    def texts(self, out):
        return [e["delta"] for e in out if e["event"] == "assistant_text"]

    def test_streams_then_emits_the_text_once(self):
        out = self.run_events(_start(), _block(), _delta("Hel"), _delta("lo"), _assistant("Hello"), _stop())
        self.assertEqual(out[:2], [
            {"event": "assistant_preview", "offset": 0, "delta": "Hel"},
            {"event": "assistant_preview", "offset": 3, "delta": "lo"},
        ])
        # The durable text is the AssistantMessage's, exactly once.
        self.assertEqual(self.texts(out), ["Hello"])
        self.assertEqual(sum(1 for e in out if e["event"] == "assistant_text"), 1)

    def test_retry_clears_the_unanswered_preview(self):
        out = self.run_events(_start("msg_1"), _block(), _delta("Partial ans"),
                              _start("msg_2"), _block(), _delta("Full answer"), _assistant("Full answer"))
        self.assertIn({"event": "assistant_preview", "clear": True}, out)
        self.assertEqual(self.texts(out), ["Full answer"])

    def test_cut_message_stop_clears_blocks_from_its_index(self):
        out = self.run_events(_start(), _block(0), _delta("Cut sho"), _stop(from_block_index=0))
        self.assertEqual(out[-1], {"event": "assistant_preview", "clear": True})
        self.assertEqual(self.texts(out), [])

    def test_cut_after_the_block_keeps_it(self):
        out = self.run_events(_start(), _block(0), _delta("Kept"), _stop(from_block_index=1))
        self.assertNotIn({"event": "assistant_preview", "clear": True}, out)

    def test_resolved_block_is_never_cleared(self):
        out = self.run_events(_start("msg_1"), _block(), _delta("Done"), _assistant("Done"), _stop(),
                              _start("msg_2"))
        self.assertNotIn({"event": "assistant_preview", "clear": True}, out)

    def test_no_preview_for_thinking_or_subagents(self):
        out = self.run_events(_start(), _block(0, "thinking"), _delta("hmm", kind="thinking_delta"),
                              _delta("sub", parent="tu-1"))
        self.assertEqual(out, [])

    def test_unstreamed_and_subagent_text_stay_whole(self):
        # A synthetic notice, an SDK without partials, a sub-agent: no deltas.
        out = self.run_events(_assistant("API Error: 500", model="<synthetic>"),
                              _assistant("sub-agent says", parent="tu-1"))
        self.assertEqual(self.texts(out), ["API Error: 500", "sub-agent says"])
        self.assertFalse([e for e in out if e["event"] == "assistant_preview"])

    def test_new_text_block_restarts_at_offset_zero(self):
        out = self.run_events(_start(), _block(0), _delta("One"), _assistant("One"),
                              _block(2), _delta("Two"))
        self.assertEqual(out[-1], {"event": "assistant_preview", "offset": 0, "delta": "Two"})

    def test_frames_are_throttled_and_contiguous(self):
        with patch.object(session_mod, "_PREVIEW_EMIT_S", 3600.0):
            out = self.run_events(_start(), _block(), _delta("a"), _delta("b"), _delta("c"))
        # The first delta goes out at once, the rest waits for the interval
        # (the block's assistant_text brings it).
        self.assertEqual(out, [{"event": "assistant_preview", "offset": 0, "delta": "a"}])
        out = self.run_events(_delta("d"))
        self.assertEqual(out, [{"event": "assistant_preview", "offset": 1, "delta": "bcd"}])

    def test_block_stop_sends_the_held_tail(self):
        with patch.object(session_mod, "_PREVIEW_EMIT_S", 3600.0):
            out = self.run_events(_start(), _block(0), _delta("Hel"), _delta("lo"),
                                  _stream({"type": "content_block_stop", "index": 0}))
        self.assertEqual(out[-1], {"event": "assistant_preview", "offset": 3, "delta": "lo"})
        # Nothing held: no empty frame.
        out = self.run_events(_stream({"type": "content_block_stop", "index": 0}))
        self.assertEqual(out, [])

    def test_offsets_count_utf16_units_like_the_browser(self):
        # 🚀 is one Python character but two UTF-16 units (JS `length`).
        out = self.run_events(_start(), _block(0), _delta("Deployed 🚀"), _delta(" and done"),
                              _delta(" 👍🏽!"), _delta(" é"))
        frames = [e for e in out if e["event"] == "assistant_preview"]
        self.assertEqual([f["offset"] for f in frames], [0, 11, 20, 26])
        shown = ""
        for f in frames:   # the browser's rule: a frame lands at the end of what it holds
            self.assertEqual(f["offset"], len(shown.encode("utf-16-le")) // 2)
            shown += f["delta"]
        self.assertEqual(shown, "Deployed 🚀 and done 👍🏽! é")

    def test_turn_end_resets(self):
        result = ResultMessage()
        result.subtype, result.usage, result.is_error = "success", {}, False
        self.run_events(_start(), _block(), _delta("x"))
        self.session._translate(result)
        self.assertFalse(self.session._pv_open)
        self.assertEqual(self.session._pv_sent, 0)


if __name__ == "__main__":
    unittest.main()
