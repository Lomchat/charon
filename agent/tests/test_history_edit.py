"""history_edit.py: editing a session's native history (§14.133).

Only the data-loss surface: a rewrite that breaks the Claude parent chain or
leaves an orphan tool call makes the conversation unresumable, and an edit
that drops lines the CLI appended after the read loses them.

Run: python3 agent/tests/test_history_edit.py
"""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

_AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _AGENT_DIR not in sys.path:
    sys.path.insert(0, _AGENT_DIR)

from charon_agent import history_edit as he  # noqa: E402

CLAUDE_ID = "11111111-2222-3333-4444-555555555555"
CODEX_ID = "01a00000-0000-7000-8000-000000000001"


def u(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def claude(uuid, parent, kind, content, **extra):
    return {"parentUuid": parent, "isSidechain": False, "type": kind, "uuid": uuid,
            "sessionId": CLAUDE_ID, "timestamp": "2026-12-01T10:00:00.000Z",
            "message": {"role": kind, "content": content}, **extra}


def jl(*rows):
    return "".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows)


def lines(path):
    with open(path) as fh:
        return [json.loads(x) for x in fh if x.strip()]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = mock.patch.dict(os.environ, {
            "HOME": self.tmp,
            "CHARON_AGENT_HOME": os.path.join(self.tmp, "charon"),
            "CLAUDE_CONFIG_DIR": os.path.join(self.tmp, "claude"),
            "CODEX_HOME": os.path.join(self.tmp, "codex"),
        })
        self.env.start()

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)


class ClaudeEditTest(Base):
    def setUp(self):
        super().setUp()
        d = os.path.join(self.tmp, "claude", "projects", "-srv-app")
        os.makedirs(d)
        self.path = os.path.join(d, f"{CLAUDE_ID}.jsonl")
        with open(self.path, "w") as fh:
            fh.write(jl(
                claude(u(1), None, "user", "remember ALPHA"),
                {"type": "api-request", "sessionId": CLAUDE_ID, "blob": "x" * 50},
                claude(u(2), u(1), "assistant", [{"type": "thinking", "thinking": "hmm", "signature": "s"}]),
                claude(u(3), u(2), "assistant", [{"type": "tool_use", "id": "toolu_1", "name": "Bash",
                                                  "input": {"command": "ls"}}]),
                claude(u(4), u(3), "user", [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "a\nb"}]),
                claude(u(5), u(4), "assistant", [{"type": "text", "text": "noted ALPHA"}]),
                claude(u(6), u(5), "user", "and then?"),
                claude(u(7), u(6), "assistant", [{"type": "text", "text": "done"}]),
            ))
        self.params = {"kind": "claude", "native_id": CLAUDE_ID}

    def items(self):
        r = he.read(self.params)
        self.assertTrue(r["ok"], r)
        return r, {(i["role"], i.get("text") or i.get("name")): i for i in r["items"]}

    def test_edit_and_delete_keep_the_parent_chain_and_appended_lines(self):
        r, items = self.items()
        self.assertEqual([i["role"] for i in r["items"]],
                         ["user", "thinking", "tool", "assistant", "user", "assistant"])
        # The CLI appends while going to sleep: those lines must survive.
        with open(self.path, "a") as fh:
            fh.write(jl(claude(u(8), u(7), "user", "late line")))
        res = he.apply({**self.params, "version": r["version"],
                        "edits": [{"id": items[("user", "remember ALPHA")]["id"], "text": "remember BRAVO"}],
                        "deletes": [items[("thinking", "hmm")]["id"], items[("tool", "Bash")]["id"]]})
        self.assertTrue(res["ok"], res)
        out = {x["uuid"]: x for x in lines(self.path) if "uuid" in x}
        self.assertNotIn(u(2), out)
        self.assertNotIn(u(3), out)
        self.assertNotIn(u(4), out)
        # Every surviving line still reaches the root.
        self.assertEqual(out[u(5)]["parentUuid"], u(1))
        self.assertEqual(out[u(8)]["parentUuid"], u(7))
        self.assertEqual(out[u(1)]["message"]["content"], "remember BRAVO")
        self.assertTrue(os.path.exists(self.path + he.BACKUP_SUFFIX))
        self.assertEqual({c["role"] for c in res["changes"]}, {"user", "thinking", "tool"})
        # A failed resume puts the old file back.
        self.assertTrue(he.finish({**self.params, "restore": True})["restored"])
        self.assertIn(u(2), {x.get("uuid") for x in lines(self.path)})

    def test_stale_version_and_thinking_edit_are_refused(self):
        r, items = self.items()
        bad = he.apply({**self.params, "version": r["version"],
                        "edits": [{"id": items[("thinking", "hmm")]["id"], "text": "x"}]})
        self.assertFalse(bad["ok"])
        before = open(self.path).read()
        with open(self.path, "w") as fh:  # rewritten, not appended: offsets moved
            fh.write(before.replace("ALPHA", "ALPHA!"))
        stale = he.apply({**self.params, "version": r["version"],
                          "edits": [{"id": items[("user", "remember ALPHA")]["id"], "text": "x"}]})
        self.assertEqual(stale.get("reason"), "stale")

    def test_as_new_remaps_every_uuid_and_leaves_the_source(self):
        r, items = self.items()
        source = open(self.path).read()
        res = he.apply({**self.params, "version": r["version"], "as_new": True, "title": "copy",
                        "edits": [{"id": items[("assistant", "done")]["id"], "text": "DONE"}]})
        self.assertTrue(res["ok"], res)
        self.assertEqual(open(self.path).read(), source)
        rows = lines(os.path.join(os.path.dirname(self.path), f"{res['native_id']}.jsonl"))
        msgs = [x for x in rows if x.get("type") in ("user", "assistant")]
        self.assertEqual(len(msgs), 7)
        self.assertTrue(all(x["sessionId"] == res["native_id"] for x in rows))
        known = {x["uuid"] for x in msgs}
        self.assertFalse(known & {u(n) for n in range(1, 8)})
        self.assertTrue(all(x["parentUuid"] is None or x["parentUuid"] in known for x in msgs))
        self.assertEqual(msgs[-1]["message"]["content"][0]["text"], "DONE")


class CodexEditTest(Base):
    def setUp(self):
        super().setUp()
        home = os.path.join(self.tmp, "codex")
        d = os.path.join(home, "sessions", "2026", "12", "01")
        os.makedirs(d)
        self.path = os.path.join(d, f"rollout-2026-12-01T10-00-00-{CODEX_ID}.jsonl")
        ts = "2026-12-01T10:00:00.000Z"

        def item(p):
            return {"timestamp": ts, "type": "response_item", "payload": p}

        def event(p):
            return {"timestamp": ts, "type": "event_msg", "payload": p}
        with open(self.path, "w") as fh:
            fh.write(jl(
                {"timestamp": ts, "type": "session_meta", "payload": {"id": CODEX_ID}},
                item({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "old"}]}),
                {"timestamp": ts, "type": "compacted", "payload": {
                    "message": "",
                    "replacement_history": [
                        {"type": "message", "role": "user", "id": "m1",
                         "content": [{"type": "input_text", "text": "kept ECHO"}]},
                        {"type": "compaction", "encrypted_content": "zz"}],
                    "replacement_history_metadata": [{"n": 1}, {"n": 2}],
                    "retained_context": {"user_messages": [{"message_id": "m1", "text": "kept ECHO"}]}}},
                item({"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "think"}],
                      "encrypted_content": "e"}),
                item({"type": "function_call", "name": "shell", "arguments": "{}", "call_id": "call_1"}),
                event({"type": "item_completed", "item": {"type": "CommandExecution", "id": "exec-1"}}),
                item({"type": "function_call_output", "call_id": "call_1", "output": "out"}),
                event({"type": "item_completed", "item": {"type": "AgentMessage", "id": "msg_a",
                                                          "content": [{"type": "Text", "text": "answer ECHO"}]}}),
                item({"type": "message", "role": "assistant", "id": "msg_a",
                      "content": [{"type": "output_text", "text": "answer ECHO"}]}),
            ))
        db = sqlite3.connect(os.path.join(home, "thread_history_1.sqlite"))
        db.execute("CREATE TABLE thread_items (thread_id TEXT, item_json TEXT)")
        db.execute("CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INT)")
        db.execute("INSERT INTO thread_items VALUES (?, '{}')", (CODEX_ID,))
        db.execute("INSERT INTO thread_history_projection_state VALUES (?, 1)", (CODEX_ID,))
        db.commit()
        db.close()
        self.params = {"kind": "codex", "native_id": CODEX_ID}

    def test_edit_follows_mirrors_and_drops_the_projection(self):
        r = he.read(self.params)
        self.assertTrue(r["ok"], r)
        by_role = {}
        for i in r["items"]:
            by_role.setdefault(i["role"], i)
        # Only what a resume rebuilds: nothing before the compaction.
        self.assertNotIn("old", [i.get("text") for i in r["items"]])
        res = he.apply({**self.params, "version": r["version"],
                        "edits": [{"id": by_role["assistant"]["id"], "text": "answer FOX"},
                                  {"id": by_role["user"]["id"], "text": "kept FOX"}],
                        "deletes": [by_role["thinking"]["id"], by_role["tool"]["id"]]})
        self.assertTrue(res["ok"], res)
        rows = lines(self.path)
        text = json.dumps(rows)
        self.assertNotIn("ECHO", text)
        self.assertNotIn("call_1", text)
        self.assertNotIn("rs_1", text)
        comp = next(x for x in rows if x["type"] == "compacted")["payload"]
        self.assertEqual(len(comp["replacement_history_metadata"]), len(comp["replacement_history"]))
        self.assertEqual(comp["retained_context"]["user_messages"][0]["text"], "kept FOX")
        tool = next(c for c in res["changes"] if c["role"] == "tool")
        self.assertEqual(tool.get("tool_item_ids"), ["exec-1"])
        db = sqlite3.connect(os.path.join(self.tmp, "codex", "thread_history_1.sqlite"))
        self.assertEqual(db.execute("SELECT count(*) FROM thread_items").fetchone()[0], 0)
        self.assertEqual(db.execute("SELECT count(*) FROM thread_history_projection_state").fetchone()[0], 0)
        db.close()


if __name__ == "__main__":
    unittest.main()
