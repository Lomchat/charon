"""Tests for the token-usage scan (usage_scan.scan, agent >= 0.183.0): no
request counted twice or lost, whatever the call boundaries, and no message
text in the answer."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

from charon_agent import usage_scan as U

NOW = 1_800_000_000.0
OLD = NOW - 3600


def assistant(mid: str, out: int, *, read: int = 0, write: int = 0, ts: str = "2026-12-01T10:00:00.000Z") -> dict:
    return {"type": "assistant", "timestamp": ts, "cwd": "/srv/app", "message": {
        "id": mid, "model": "claude-x", "content": [{"type": "text", "text": "SECRET WORDS"}],
        "usage": {"input_tokens": 3, "output_tokens": out, "cache_read_input_tokens": read,
                  "cache_creation_input_tokens": write, "cache_creation": {"ephemeral_1h_input_tokens": write}}}}


class UsageScan(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.claude, self.codex = root / "claude", root / "codex"
        (self.claude / "projects" / "-srv-app").mkdir(parents=True)
        (self.codex / "sessions").mkdir(parents=True)
        (root / "agent").mkdir()
        env = {"CLAUDE_CONFIG_DIR": str(self.claude), "CODEX_HOME": str(self.codex),
               "CHARON_AGENT_HOME": str(root / "agent")}
        old = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
                                 for k, v in old.items()])

    def write(self, path: Path, rows: list[dict], mtime: float = OLD, mode: str = "w") -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, mode, encoding="utf-8") as f:
            f.writelines(json.dumps(r, separators=(",", ":")) + "\n" for r in rows)
        os.utime(path, (mtime, mtime))
        return path

    def drain(self, **kw) -> tuple[list[dict], list[dict]]:
        """Every row until the scan has no more, as the hub would take them."""
        ack, rows, answers = None, [], []
        for _ in range(50):
            r = U.scan({"ack": ack}, now=NOW, **kw)
            self.assertTrue(r["ok"], r)
            answers.append(r)
            for x in r["rows"]:
                rows.append({"key": x[0], "sid": r["sessions"][x[1]][1], "model": r["models"][x[2]],
                             "owner": r["owners"][x[3]] if x[3] >= 0 else None, "sub": x[5], "out": x[8], "miss": x[12]})
            ack = r["token"]
            if not r["more"]:
                U.scan({"ack": ack}, now=NOW, **kw)
                return rows, answers
        self.fail("the scan never finished")

    def test_claude_counts_each_message_once_with_its_login_and_sub_agents(self) -> None:
        main = self.claude / "projects" / "-srv-app" / "s1.jsonl"
        owner = {"type": "session-owner", "accountUuid": "acc", "organizationUuid": "org"}
        self.write(main, [owner, assistant("m1", 5), assistant("m1", 90), assistant("m2", 7, read=200_000),
                          # The cache was gone: the same prompt, written again.
                          assistant("m3", 1, write=200_000),
                          {"type": "custom-title", "customTitle": "My session"}])
        self.write(main.parent / "s1" / "subagents" / "agent-a.jsonl", [assistant("m4", 11)])
        # A fork's file repeats its source's lines; the newest file is read first.
        copy = {**assistant("m1", 90), "forkedFrom": {"sessionId": "s1", "messageUuid": "u"}}
        self.write(main.parent / "s2.jsonl", [copy, assistant("m5", 2)], mtime=OLD + 60)
        rows, answers = self.drain()
        by = {r["key"]: r for r in rows}
        self.assertEqual(sorted(r["out"] for r in by.values()), [1, 2, 7, 11, 90])
        self.assertEqual({r["sid"] for r in rows if r["out"] == 90}, {"s1"})
        sub = next(r for r in rows if r["out"] == 11)
        self.assertEqual((sub["sid"], sub["sub"], sub["owner"]), ("s1", 1, U.claude_owner("acc", "org")))
        self.assertEqual(next(r for r in rows if r["out"] == 1)["miss"], 200_003)
        self.assertNotIn("SECRET", json.dumps(answers))
        self.assertIn("My session", json.dumps(answers))

    def test_small_steps_and_lost_answers_lose_nothing(self) -> None:
        main = self.claude / "projects" / "-srv-app" / "s1.jsonl"
        self.write(main, [assistant(f"m{i}", i) for i in range(1, 40)])
        want = set(range(1, 40))
        rows, _ = self.drain(max_bytes=1500, max_slice=1500)
        self.assertEqual({r["out"] for r in rows}, want)
        self.assertEqual(len(rows), len(want))
        self.write(main, [assistant("m40", 40), assistant("m41", 41)], mode="a", mtime=OLD + 5)
        # The answer never reached the hub: no ack, so the next call repeats it.
        U.scan({}, now=NOW)
        rows, _ = self.drain()
        self.assertEqual({r["out"] for r in rows}, {40, 41})
        self.assertEqual(U.scan({}, now=NOW)["rows"], [])

    def test_a_message_still_being_written_waits(self) -> None:
        main = self.claude / "projects" / "-srv-app" / "s1.jsonl"
        self.write(main, [assistant("m1", 4), assistant("m2", 1)], mtime=NOW - 5)
        rows, _ = self.drain()
        self.assertEqual([r["out"] for r in rows], [4])
        self.write(main, [assistant("m2", 80), assistant("m3", 9)], mode="a", mtime=NOW - 2)
        rows, _ = self.drain()
        self.assertEqual([r["out"] for r in rows], [80])

    def test_codex_records_totals_once_and_skips_a_forks_history(self) -> None:
        def count(ts: str, total: int, out: int, pct: float) -> dict:
            u = {"input_tokens": 100, "cached_input_tokens": 60, "output_tokens": out, "total_tokens": total}
            return {"timestamp": ts, "type": "event_msg", "payload": {"type": "token_count", "info": {
                "total_token_usage": u, "last_token_usage": u}, "rate_limits": {"limit_id": "codex", "primary": {
                    "used_percent": pct, "window_minutes": 10080, "resets_at": 1_800_100_000}}}}

        def meta(tid: str, **more) -> dict:
            return {"timestamp": "2026-12-01T10:00:00.000Z", "type": "session_meta", "payload": {
                "id": tid, "timestamp": "2026-12-01T10:00:00.000Z", "cwd": "/srv/app", "model_provider": "openai",
                "creator_account_id": "acc", **more}}
        turn = {"timestamp": "2026-12-01T10:00:00.100Z", "type": "turn_context", "payload": {"model": "gpt-x"}}
        self.write(self.codex / "sessions" / "rollout-a.jsonl", [
            meta("t1"), turn, count("2026-12-01T10:00:05.000Z", 110, 10, 4.0),
            count("2026-12-01T10:00:06.000Z", 110, 10, 5.0),  # limits moved, no request
            count("2026-12-01T10:00:09.000Z", 240, 20, 5.0)])
        self.write(self.codex / "sessions" / "rollout-b.jsonl", [
            meta("t2", session_id="t1", parent_thread_id="t1", forked_from_id="t1"), turn,
            count("2026-12-01T10:00:00.200Z", 110, 10, 5.0), count("2026-12-01T10:00:20.000Z", 300, 30, 6.0)])
        rows, answers = self.drain()
        self.assertEqual(sorted((r["out"], r["sid"], r["sub"]) for r in rows), [(10, "t1", 0), (20, "t1", 0), (30, "t1", 1)])
        self.assertEqual({r["model"] for r in rows}, {"gpt-x"})
        self.assertEqual(sorted({g[3] for a in answers for g in a["gauges"]}), [4.0, 5.0, 6.0])


if __name__ == "__main__":
    unittest.main()
