"""Tests for CodexSession's thread-resume path.

The invariant under test: **a resume failure must never silently start a fresh
thread.** For a Codex session the thread id IS the conversation, and it lives in
`claude_session_id` (CLAUDE.md §14.59). The old code fell back to
`thread_start()` on any resume exception; the new id then overwrote
`claude_session_id` and got persisted, so one transient hiccup (app-server still
booting, codex signed out, cwd momentarily missing) permanently destroyed the
resume handle — the session kept working but had silently lost all its context,
with a single `error` line as the only evidence.

So: retry once, then fail loudly into `error` WITHOUT touching the id, leaving a
later resume able to succeed once the real cause is fixed.

stdlib unittest only. Run with:
    python3.10 agent/tests/test_codex_resume.py
"""
import asyncio
import os
import sys
import unittest
import types
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from charon_agent import codex_session as cs  # noqa: E402


THREAD_ID = "019fb202-0fd5-7093-84e9-7a18939b958c"


class FakeRetryableError(RuntimeError):
    pass


class FakeThread:
    def __init__(self, tid):
        self.id = tid
        self.names = []
        self.compactions = 0

    async def set_name(self, name):
        self.names.append(name)

    async def compact(self):
        self.compactions += 1
        return {"compacted": True}

    async def read(self, include_turns=False):
        del include_turns
        return types.SimpleNamespace(thread=types.SimpleNamespace(status={"type": "idle"}))


class FakeClient:
    """Stands in for AsyncCodex: records calls, fails resume on demand."""

    def __init__(self, *, resume_failures=0, resume_exc=None):
        self.resume_failures = resume_failures
        self.resume_exc = resume_exc or FakeRetryableError("server overloaded")
        self.resume_calls = 0
        self.start_calls = 0
        self.fork_calls = []
        self.archive_calls = []
        self.unarchive_calls = []
        self.close_calls = 0

    async def thread_resume(self, thread_id, **kw):
        self.resume_calls += 1
        if self.resume_calls <= self.resume_failures:
            raise self.resume_exc
        return FakeThread(thread_id)

    async def thread_start(self, **kw):
        self.start_calls += 1
        return FakeThread("NEWLY-CREATED-THREAD")

    async def thread_fork(self, thread_id, **kw):
        self.fork_calls.append((thread_id, kw))
        return FakeThread("FORKED-THREAD")

    async def thread_archive(self, thread_id):
        self.archive_calls.append(thread_id)

    async def thread_unarchive(self, thread_id):
        self.unarchive_calls.append(thread_id)
        return FakeThread(thread_id)

    async def close(self):
        self.close_calls += 1


def _make_session(claude_session_id):
    """Build a CodexSession without running __init__'s SDK checks."""
    s = cs.CodexSession.__new__(cs.CodexSession)
    s.session_id = "sess-1"
    s.cwd = "/srv/charon"
    s.name = None
    s.kind = "codex"
    s.claude_session_id = claude_session_id
    s.permission_mode = "workspace-write"
    s.model = None
    s.fallback_model = None
    s.effort = None
    s.codex_config = {}
    s.status = "starting"
    s._error_msg = None
    s._emitted = []
    s._streamed_items = set()
    s._known_descendants = {}
    s._session_id_emitted = False
    s._effective_model = None
    s._last_thread_usage = None
    s._background_terminals = {}
    s._background_monitor_task = None
    s._background_sync_lock = asyncio.Lock()
    s._thread = None
    s._client = None
    s._active_turn = None
    s._main_task = None
    s._global_task = None
    s._external_turn_task = None
    s._external_probe_task = None
    s._external_probe_lock = None
    s._starting_turn = False
    s._external_probe_task = None
    s._external_probe_lock = None
    s._starting_turn = False
    s._fs_watch_id = None
    s._ready_evt = asyncio.Event()
    s._stopped = asyncio.Event()
    s._stdin_queue = asyncio.Queue()
    s._codex_stderr_lines = []      # _format_err tails this
    s._steered = []
    s._turn_inputs = []
    s._turn_opening_text = None
    s._user_items_seen = set()
    s._emit = lambda ev, **kw: s._emitted.append((ev, kw))
    s._emit_to_server = lambda payload: None
    s._save_state = _noop_coro
    return s


async def _noop_coro(*a, **kw):
    return None


class _FakeEnum:
    """Stand-in for the SDK's Sandbox / ApprovalMode enums."""
    read_only = "read-only"
    workspace_write = "workspace-write"
    full_access = "full-access"
    deny_all = "deny_all"
    auto_review = "auto_review"


def _run(session, client):
    """Drive _run() with a fake client, feeding None to end the turn loop.

    Every openai_codex symbol `_run` touches is stubbed, so this exercises OUR
    control flow with NO SDK installed — which is the case both on the hub and
    in CI (the SDK only ever lives in the remote VPS venv).
    """
    async def main():
        session._stdin_queue.put_nowait(None)   # end the turn loop immediately
        await session._run()

    saved = {n: getattr(cs, n) for n in (
        "AsyncCodex", "CodexConfig", "Sandbox", "ApprovalMode", "is_retryable_error",
    )}
    cs.AsyncCodex = lambda *a, **kw: client
    cs.CodexConfig = lambda **kw: None
    cs.Sandbox = _FakeEnum
    cs.ApprovalMode = _FakeEnum
    cs.is_retryable_error = lambda exc: isinstance(exc, FakeRetryableError)
    try:
        asyncio.run(main())
    finally:
        for n, v in saved.items():
            setattr(cs, n, v)


def _events(session, name):
    return [kw for ev, kw in session._emitted if ev == name]


class TestCodexResume(unittest.TestCase):
    def test_make_codex_config_prefers_managed_cli_but_honours_override(self):
        saved_bin, saved_config = cs.CODEX_CLI_BIN, cs.CodexConfig
        cs.CODEX_CLI_BIN = "/managed/codex"
        cs.CodexConfig = lambda **kw: kw
        try:
            self.assertEqual(cs.make_codex_config(cwd="/tmp")["codex_bin"], "/managed/codex")
            self.assertEqual(
                cs.make_codex_config(cwd="/tmp", codex_bin="/session/codex")["codex_bin"],
                "/session/codex",
            )
        finally:
            cs.CODEX_CLI_BIN, cs.CodexConfig = saved_bin, saved_config

    def test_advanced_codex_config_is_normalized_and_persisted(self):
        s = cs.CodexSession(
            "cfg", cwd="/tmp", name=None, permission_mode="workspace-write",
            claude_session_id=None, emit=lambda _e: None,
            on_state_change=lambda: None,
            codex_config={
                "configOverrides": ["features.foo=true"],
                "outputSchema": {"type": "object"},
                "summary": "detailed", "personality": "friendly",
                "serviceTier": "flex", "ephemeral": True,
                "modelProvider": "bedrock", "env": {"REGION": "eu"},
                "codexBin": "/opt/codex",
            },
        )
        saved = s.to_persist()["codex_config"]
        self.assertEqual(saved["configOverrides"], ["features.foo=true"])
        self.assertEqual(saved["outputSchema"], {"type": "object"})
        self.assertEqual(saved["summary"], "detailed")
        self.assertTrue(saved["ephemeral"])

    def test_speed_back_to_standard_names_the_tier(self):
        # A turn's service tier persists on the thread: going back to standard
        # by sending nothing would leave every later turn ultrafast.
        s = _make_session(THREAD_ID)
        s._configure({"serviceTier": "ultrafast"})
        self.assertEqual(s._service_tier_wire(), "ultrafast")
        asyncio.run(s.set_effort(None, service_tier=None))
        self.assertIsNone(_events(s, "effort_changed")[-1]["service_tier"])
        self.assertIsNone(s._service_tier_wire())  # thread never held it

        async def resumed(method, params, response_model):
            return response_model({"thread": {"id": THREAD_ID}, "serviceTier": "ultrafast"})
        client = types.SimpleNamespace(_client=types.SimpleNamespace(request=resumed))
        asyncio.run(s._thread_resume(client, {}))
        self.assertEqual(s._service_tier_wire(), "default")
        s._configure({"serviceTier": "flex"})
        self.assertEqual(s._service_tier_wire(), "flex")

    def test_persistent_replaces_effort_only_where_offered_and_never_sticks(self):
        # §14.59: Persistent is a switch beside effort, sent as the effort
        # `persistent` only on a model whose catalog lists it. Like the tier,
        # a sent effort outlives its turn: switching it off with no effort of
        # our own must name one, or every later turn stays Persistent.
        s = _make_session(THREAD_ID)
        s._catalog = {"astra": (["low", "medium", "persistent"], "medium"),
                      "sol": (["low", "medium"], "low"), "": "astra"}
        asyncio.run(s.set_effort("low", persistent=True))
        self.assertTrue(_events(s, "effort_changed")[-1]["persistent"])
        self.assertEqual(asyncio.run(s._effort_wire()), "persistent")   # default model offers it
        s.model = "sol"
        self.assertEqual(asyncio.run(s._effort_wire()), "low")          # this one does not
        s.model = "astra"
        s._thread_effort = "persistent"
        asyncio.run(s.set_effort(None, persistent=False))
        self.assertEqual(asyncio.run(s._effort_wire()), "medium")       # the model's default
        s._thread_effort = "medium"
        self.assertIsNone(asyncio.run(s._effort_wire()))

    def test_a_thread_is_dropped_only_when_codex_would_refuse_its_provider(self):
        # §14.131: Codex binds a thread to the model provider that created it.
        # The handle is dropped (fresh thread, the hub hands the history over)
        # ONLY on a recorded mismatch: anything less loses a conversation.
        import sqlite3
        import tempfile
        with tempfile.TemporaryDirectory() as home:
            db = sqlite3.connect(os.path.join(home, "state_5.sqlite"))
            db.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, model_provider TEXT NOT NULL)")
            db.executemany("INSERT INTO threads VALUES (?, ?)",
                           [(THREAD_ID, "openai"), ("custom-thread", "charon_custom")])
            db.commit()
            db.close()
            standard = {"env": {"CODEX_HOME": home}}
            endpoint = {**standard, "customEndpoint": {"baseUrl": "http://e", "model": "m"}}

            def session(tid, config):
                s = _make_session(tid)
                s._thread_unmaterialized = False
                s._configure(config)
                return s

            for tid, config in ((THREAD_ID, standard), ("custom-thread", endpoint), ("unknown", endpoint)):
                s = session(tid, config)
                self.assertIsNone(s.drop_thread_for_provider(), tid)
                self.assertEqual(s.claude_session_id, tid)
            s = session(THREAD_ID, endpoint)
            self.assertEqual(s.drop_thread_for_provider(), {
                "from_thread": THREAD_ID, "thread_provider": "openai", "provider": "charon_custom"})
            self.assertIsNone(s.claude_session_id)
            s = session("custom-thread", standard)
            self.assertEqual(s.drop_thread_for_provider()["thread_provider"], "charon_custom")

        # The handed-over history makes the fresh thread durable: a stop before
        # its first turn must not forget it (and the history with it).
        async def request(method, params, response_model):
            return None
        s.claude_session_id, s.status = "FRESH-THREAD", "active"
        s._client = types.SimpleNamespace(_client=types.SimpleNamespace(request=request))
        s._thread = object()
        s._ready_evt.set()
        saved = cs._thread_inject_response_model
        cs._thread_inject_response_model = lambda: None
        try:
            asyncio.run(s.inject_history([{"type": "message", "role": "user",
                                           "content": [{"type": "input_text", "text": "hi"}]}]))
        finally:
            cs._thread_inject_response_model = saved
        self.assertFalse(s._thread_unmaterialized)
        self.assertEqual(_events(s, "session_id"), [{"claude_session_id": "FRESH-THREAD"}])

    def test_resume_success_keeps_thread_id(self):
        s = _make_session(THREAD_ID)
        c = FakeClient()
        _run(s, c)
        self.assertEqual(c.resume_calls, 1)
        self.assertEqual(c.start_calls, 0, "a successful resume must not start a thread")
        self.assertEqual(s.claude_session_id, THREAD_ID)

    def test_transient_failure_is_retried_once(self):
        # The app-server child is spawned lazily by the first RPC, so a single
        # failure is expected on a cold box — it must NOT cost the thread.
        s = _make_session(THREAD_ID)
        c = FakeClient(resume_failures=1)
        _run(s, c)
        self.assertEqual(c.resume_calls, 2)
        self.assertEqual(c.start_calls, 0)
        self.assertEqual(s.claude_session_id, THREAD_ID)
        self.assertNotEqual(s.status, "error")

    def test_persistent_failure_never_clobbers_the_thread_id(self):
        # THE regression guard: no fresh thread, id intact, loud error.
        s = _make_session(THREAD_ID)
        c = FakeClient(resume_failures=99)
        _run(s, c)
        self.assertEqual(c.resume_calls, 3, "typed transient failures get bounded backoff")
        self.assertEqual(c.start_calls, 0, "must NOT fall back to a fresh thread")
        self.assertEqual(s.claude_session_id, THREAD_ID, "the resume handle must survive")
        self.assertEqual(s.status, "error")
        self.assertTrue(_events(s, "error"), "the failure must be reported")
        self.assertIn("status", [ev for ev, _ in s._emitted])
        # No session_id event → the hub never persists a different id.
        self.assertEqual(_events(s, "session_id"), [])
        # A waiter on ready must be released, not left hanging.
        self.assertTrue(s._ready_evt.is_set())

    def test_resume_waits_out_a_writer_lock_still_held(self):
        # A hot update or restart resumes the thread while the previous
        # app-server is still exiting: its lock frees within seconds (§14.97).
        s = _make_session(THREAD_ID)
        held = RuntimeError(f"JSON-RPC error -32600: thread {THREAD_ID} already has an active writer")
        c = FakeClient(resume_failures=4, resume_exc=held)
        with mock.patch.object(cs, "CODEX_WRITER_RETRY_S", 0):
            _run(s, c)
        self.assertEqual(c.resume_calls, 5)
        self.assertEqual(c.start_calls, 0)
        self.assertEqual(s.claude_session_id, THREAD_ID)
        self.assertNotEqual(s.status, "error")

    def test_fatal_resume_failure_is_not_retried(self):
        s = _make_session(THREAD_ID)
        c = FakeClient(resume_failures=99, resume_exc=ValueError("bad thread id"))
        _run(s, c)
        self.assertEqual(c.resume_calls, 1)
        self.assertEqual(c.start_calls, 0)
        self.assertEqual(s.claude_session_id, THREAD_ID)
        self.assertEqual(s.status, "error")

    def test_no_thread_id_still_starts_fresh(self):
        # A brand-new session has no id yet: that path must keep working.
        s = _make_session(None)
        c = FakeClient()
        _run(s, c)
        self.assertEqual(c.resume_calls, 0)
        self.assertEqual(c.start_calls, 1)
        self.assertEqual(s.claude_session_id, "NEWLY-CREATED-THREAD")

    def test_native_fork_uses_short_lived_client_and_releases_writer(self):
        class Raw:
            def __init__(self):
                self.calls = []
                self._sync = types.SimpleNamespace(_approval_handler=None)

            async def thread_fork(self, thread_id, params):
                self.calls.append((thread_id, params))
                return type("Response", (), {"thread": type("Thread", (), {"id": "PARTIAL"})()})()

        class TransientClient:
            def __init__(self):
                self._client = Raw()
                self.close_calls = 0

            async def close(self):
                self.close_calls += 1

        async def captured():
            s = _make_session(THREAD_ID)
            resident = FakeClient()
            transient = TransientClient()
            s._client = resident
            s._ready_evt.set()

            async def initialized(client):
                self.assertIs(client, transient)

            s._initialize_sdk = initialized
            api = types.ModuleType("openai_codex.api")
            created_threads = []
            def make_thread(_client, thread_id):
                thread = FakeThread(thread_id)
                created_threads.append(thread)
                return thread
            api.AsyncThread = make_thread
            package = types.ModuleType("openai_codex")
            package.__path__ = []
            saved_codex, saved_config = cs.AsyncCodex, cs.make_codex_config
            cs.AsyncCodex = lambda _config: transient
            cs.make_codex_config = lambda **kwargs: kwargs
            try:
                with mock.patch.dict(sys.modules, {"openai_codex": package, "openai_codex.api": api}):
                    result = await s.fork("branch name", last_turn_id="turn-7")
            finally:
                cs.AsyncCodex, cs.make_codex_config = saved_codex, saved_config
            self.assertEqual(result["claude_session_id"], "PARTIAL")
            self.assertEqual(transient._client.calls[0][0], THREAD_ID)
            self.assertEqual(transient._client.calls[0][1]["lastTurnId"], "turn-7")
            self.assertEqual(transient.close_calls, 1)
            self.assertEqual(created_threads[0].names, ["branch name"])
            self.assertEqual(resident.fork_calls, [], "the resident source writer must not own the fork")

        asyncio.run(captured())

    def test_ephemeral_fork_is_rejected_before_it_can_be_orphaned(self):
        async def captured():
            s = _make_session(THREAD_ID)
            s._client = FakeClient()
            s._ready_evt.set()
            with self.assertRaisesRegex(RuntimeError, "ephemeral"):
                await s.fork(ephemeral=True)

        asyncio.run(captured())

    def test_rewind_uses_a_partial_fork_without_deprecated_rollback(self):
        class LiveThread(FakeThread):
            async def read(self, *, include_turns=False):
                self.include_turns = include_turns
                turns = [types.SimpleNamespace(id=f"turn-{index}") for index in range(3)]
                return types.SimpleNamespace(thread=types.SimpleNamespace(turns=turns))

        class Raw:
            def __init__(self):
                self.forks = []
                self.archives = []

            async def thread_fork(self, thread_id, params):
                self.forks.append((thread_id, params))
                return types.SimpleNamespace(thread=types.SimpleNamespace(id="REWOUND"))

            async def thread_archive(self, thread_id):
                self.archives.append(thread_id)

        class Client:
            def __init__(self): self._client = Raw()

        async def captured():
            s = _make_session(THREAD_ID)
            s._client = Client()
            s._thread = LiveThread(THREAD_ID)
            s._ready_evt.set()
            api = types.ModuleType("openai_codex.api")
            api.AsyncThread = lambda _client, thread_id: FakeThread(thread_id)
            package = types.ModuleType("openai_codex"); package.__path__ = []
            with mock.patch.dict(sys.modules, {"openai_codex": package, "openai_codex.api": api}):
                result = await s.rollback(2)
            self.assertEqual(result["strategy"], "fork")
            self.assertEqual(s.claude_session_id, "REWOUND")
            self.assertEqual(s._client._client.forks[0][1]["lastTurnId"], "turn-0")
            self.assertEqual(s._client._client.archives, [THREAD_ID])

        asyncio.run(captured())

    def test_rewind_before_first_prompt_starts_a_blank_thread(self):
        class LiveThread(FakeThread):
            async def read(self, *, include_turns=False):
                return types.SimpleNamespace(
                    thread=types.SimpleNamespace(turns=[types.SimpleNamespace(id="turn-0")]))

        class Raw:
            def __init__(self): self.archives = []
            async def thread_archive(self, thread_id): self.archives.append(thread_id)

        class Client:
            def __init__(self): self._client = Raw()

        async def captured():
            s = _make_session(THREAD_ID)
            s._client = Client()
            s._thread = LiveThread(THREAD_ID)
            s._ready_evt.set()

            async def start_blank(_client, *, resume):
                self.assertFalse(resume)
                return FakeThread("BLANK")

            s._sdk_thread_start = start_blank
            result = await s.rollback(1)
            self.assertEqual(result["thread"], {"id": "BLANK"})
            self.assertEqual(s.claude_session_id, "BLANK")
            self.assertEqual(s._client._client.archives, [THREAD_ID])

        asyncio.run(captured())

    def test_codex_subagents_are_scoped_and_nested(self):
        root = THREAD_ID
        rows = [
            types.SimpleNamespace(id="child", parent_thread_id=root, agent_nickname="worker",
                                  name=None, agent_role="explorer", preview="inspect", status={"type": "idle"}, created_at=1),
            types.SimpleNamespace(id="grandchild", parent_thread_id="child", agent_nickname=None,
                                  name="nested", agent_role=None, preview="deep", status={"type": "active"}, created_at=2),
            types.SimpleNamespace(id="unrelated", parent_thread_id="elsewhere", agent_nickname=None,
                                  name="other", agent_role=None, preview="no", status={"type": "idle"}, created_at=3),
        ]
        class Raw:
            params = None
            async def request(self, _method, params, **_kwargs):
                self.params = params
                return types.SimpleNamespace(data=rows, next_cursor=None)
        class Client:
            _client = Raw()
        generated = types.ModuleType("openai_codex.generated.v2_all")
        generated.ThreadListResponse = object
        package = types.ModuleType("openai_codex"); package.__path__ = []
        generated_package = types.ModuleType("openai_codex.generated"); generated_package.__path__ = []

        async def captured():
            s = _make_session(root); s._client = Client()
            with mock.patch.dict(sys.modules, {
                "openai_codex": package, "openai_codex.generated": generated_package,
                "openai_codex.generated.v2_all": generated,
            }):
                result = await s.subagents()
            self.assertEqual([a["id"] for a in result["agents"]], ["child", "grandchild"])
            self.assertEqual([a["depth"] for a in result["agents"]], [1, 2])
            self.assertEqual(s._client._client.params["sourceKinds"], ["subAgentThreadSpawn"])

        asyncio.run(captured())

    def test_set_name_and_compact_use_the_live_thread(self):
        async def main():
            s = _make_session(THREAD_ID)
            thread = FakeThread(THREAD_ID)
            s._thread = thread
            self.assertTrue(await s.set_session_name("visible name"))
            result = await s.compact()
            self.assertEqual(thread.names, ["visible name"])
            self.assertEqual(thread.compactions, 1)
            self.assertTrue(result["ok"])

        asyncio.run(main())

    def test_context_usage_normalizes_status_and_token_categories(self):
        async def main():
            s = _make_session(THREAD_ID)
            s._thread = FakeThread(THREAD_ID)
            s._last_thread_usage = {
                "last": {
                    "input_tokens": 600, "cached_input_tokens": 400,
                    "output_tokens": 100, "reasoning_output_tokens": 25,
                    "total_tokens": 725,
                },
                "total": {
                    "input_tokens": 60_000, "cached_input_tokens": 40_000,
                    "output_tokens": 10_000, "reasoning_output_tokens": 2_500,
                    "total_tokens": 72_500,
                },
                "model_context_window": 1000,
            }
            result = await s.context_usage()
            self.assertEqual(result["provider"], "codex")
            self.assertEqual(result["status"], {"type": "idle"})
            self.assertEqual(result["percentage"], 72.5)
            self.assertEqual(result["categories"], [
                {"name": "input", "tokens": 600},
                {"name": "cached input", "tokens": 400},
                {"name": "output", "tokens": 100},
                {"name": "reasoning", "tokens": 25},
            ])

        asyncio.run(main())

    def test_background_terminal_registry_becomes_common_task_lifecycle(self):
        # The production Codex venv brings Pydantic through openai-codex, but
        # the agent unit suite is deliberately stdlib-only. Do not let this
        # test silently depend on whichever packages happen to be installed on
        # the developer's system Python.
        class FakeBaseModel:
            @classmethod
            def model_validate(cls, payload):
                value = cls()
                value.data = payload.get("data", [])
                value.next_cursor = payload.get("nextCursor")
                return value

        fake_pydantic = types.SimpleNamespace(
            BaseModel=FakeBaseModel,
            ConfigDict=lambda **kwargs: kwargs,
            Field=lambda default=None, **_kwargs: default,
        )

        class Raw:
            def __init__(self):
                self.rows = [{"processId": "pty-7", "command": "npm test", "cwd": "/repo"}]

            async def request(self, method, params, response_model):
                self.asserted = (method, params)
                return response_model.model_validate({"data": self.rows, "nextCursor": None})

        async def main():
            s = _make_session(THREAD_ID)
            raw = Raw()
            s._client = types.SimpleNamespace(_client=raw)
            with mock.patch.dict(sys.modules, {"pydantic": fake_pydantic}):
                await s._sync_background_terminals(start_monitor=False)
            self.assertEqual(raw.asserted[0], "thread/backgroundTerminals/list")
            self.assertEqual(s._emitted[-1], ("bg_task", {
                "kind": "started", "task_id": "codex-terminal:pty-7",
                "description": "npm test", "task_type": "codex_terminal",
                "status": "running",
            }))
            raw.rows = []
            with mock.patch.dict(sys.modules, {"pydantic": fake_pydantic}):
                await s._sync_background_terminals(start_monitor=False)
            self.assertEqual(s._emitted[-1], ("bg_task", {
                "kind": "finished", "task_id": "codex-terminal:pty-7",
                "status": "completed", "terminal": True,
            }))

        asyncio.run(main())

    def test_a_steered_input_is_read_at_its_user_item(self):
        async def main():
            s = _make_session(THREAD_ID)
            s.status = "thinking"
            steered = []
            s._active_turn = types.SimpleNamespace(steer=lambda inp: steered.append(inp))
            s._turn_opening_text = "the turn's own"
            taken = lambda: [kw["client_message_ids"] for ev, kw in s._emitted if ev == "inputs_taken"]  # noqa: E731
            res = await s.send_input("fix  the\ntests", client_message_id="c1")
            self.assertEqual((steered, res), (["fix  the\ntests"], {"tracked": True}))
            item = lambda i, text: types.SimpleNamespace(  # noqa: E731
                id=i, content=[types.SimpleNamespace(root=types.SimpleNamespace(type="text", text=text))])
            s._note_user_item(item("u0", "the turn's own"))
            self.assertEqual(taken(), [])
            s._note_user_item(item("u1", "fix the tests"))
            s._note_user_item(item("u1", "fix the tests"))   # completed after started
            self.assertEqual(taken(), [["c1"]])
            # Never named by an item: a turn that ran to its end read it.
            await s.send_input("and the docs", client_message_id="c2")
            self.assertEqual(s._close_turn_inputs(interrupted=False), ["c1", "c2"])
            self.assertEqual(taken(), [["c1"], ["c2"]])
            # An item naming its input (`clientId`): identical texts stay apart.
            await s.send_input("ok", client_message_id="c3")
            await s.send_input("ok", client_message_id="c4")
            s._note_user_item(types.SimpleNamespace(id="u2", client_id="c4", content=[]))
            self.assertEqual(taken()[-1], ["c4"])
            self.assertEqual([c for c, _ in s._steered], ["c3"])

        asyncio.run(main())

    def test_background_reconciliation_precedes_turn_stop(self):
        TurnCompletedNotification = type("TurnCompletedNotification", (), {})

        async def main():
            s = _make_session(THREAD_ID)
            s._last_usage = {"input_tokens": 1, "output_tokens": 2}
            order = []

            async def sync():
                order.append("background-sync")

            s._sync_background_terminals = sync
            s._emit_to_server = lambda event: order.append(event["event"])
            payload = TurnCompletedNotification()
            payload.turn = types.SimpleNamespace(status="completed", duration_ms=10)
            await s._translate_and_emit(payload)
            self.assertEqual(order, ["background-sync", "usage", "stop"])

        asyncio.run(main())

    def test_archive_and_unarchive_use_supported_sdk_methods(self):
        async def main():
            client = FakeClient()
            saved_codex, saved_config, saved_available = cs.AsyncCodex, cs.CodexConfig, cs.CODEX_AVAILABLE
            cs.AsyncCodex = lambda *_a, **_kw: client
            cs.CodexConfig = lambda **_kw: None
            cs.CODEX_AVAILABLE = True
            try:
                self.assertTrue((await cs.codex_set_thread_archived(THREAD_ID, True))["ok"])
                self.assertTrue((await cs.codex_set_thread_archived(THREAD_ID, False))["ok"])
            finally:
                cs.AsyncCodex, cs.CodexConfig, cs.CODEX_AVAILABLE = saved_codex, saved_config, saved_available
            self.assertEqual(client.archive_calls, [THREAD_ID])
            self.assertEqual(client.unarchive_calls, [THREAD_ID])

        asyncio.run(main())

    def test_mcp_oauth_login_returns_a_browser_url_for_this_thread(self):
        class Raw:
            def __init__(self): self.calls = []
            async def request(self, method, params, *, response_model):
                self.calls.append((method, params, response_model))
                return types.SimpleNamespace(authorization_url="https://login.example/authorize")

        class Client:
            def __init__(self): self._client = Raw()

        async def main():
            s = _make_session(THREAD_ID)
            s._client = Client()
            generated = types.ModuleType("openai_codex.generated.v2_all")
            generated.McpServerOauthLoginResponse = object
            package = types.ModuleType("openai_codex"); package.__path__ = []
            generated_package = types.ModuleType("openai_codex.generated"); generated_package.__path__ = []
            with mock.patch.dict(sys.modules, {
                "openai_codex": package, "openai_codex.generated": generated_package,
                "openai_codex.generated.v2_all": generated,
            }):
                result = await s.mcp_oauth_login("docs")
            self.assertTrue(result["ok"])
            self.assertEqual(result["authorization_url"], "https://login.example/authorize")
            method, params, _model = s._client._client.calls[0]
            self.assertEqual(method, "mcpServer/oauth/login")
            self.assertEqual(params["threadId"], THREAD_ID)
            self.assertEqual(params["name"], "docs")

        asyncio.run(main())

    def test_force_stop_closes_the_app_server_before_clearing_client(self):
        async def main():
            s = _make_session(THREAD_ID)
            c = FakeClient()
            s._client = c
            s.status = "active"

            async def owner():
                try:
                    await asyncio.Event().wait()
                finally:
                    # Mirrors _run's finally: it can close only while the
                    # session still retains its client reference.
                    if s._client is not None:
                        await s._client.close()

            s._main_task = asyncio.create_task(owner())
            await asyncio.sleep(0)
            await s.force_stop()
            self.assertGreaterEqual(c.close_calls, 1)
            self.assertIsNone(s._client)
            self.assertEqual(s.status, "sleeping")

        asyncio.run(main())

    def test_active_server_turn_is_claimed_before_another_turn_starts(self):
        class Value:
            def __init__(self, value):
                self.value = value

        class ActiveStatus:
            type = "active"

        class Turn:
            id = "external-turn"
            status = Value("inProgress")

        class ThreadRecord:
            status = type("Status", (), {"root": ActiveStatus()})()
            turns = [Turn()]

        class ReadResponse:
            thread = ThreadRecord()

        class LiveThread(FakeThread):
            def __init__(self, tid):
                super().__init__(tid)
                self.read_calls = []

            async def read(self, *, include_turns=False):
                self.read_calls.append(include_turns)
                self.include_turns = include_turns
                return ReadResponse()

        class Handle:
            def __init__(self, client, thread_id, turn_id):
                self.client = client
                self.thread_id = thread_id
                self.id = turn_id

            async def stream(self):
                if False:
                    yield None

        async def main():
            s = _make_session(THREAD_ID)
            s._thread = LiveThread(THREAD_ID)
            s._client = FakeClient()
            saved = cs.AsyncTurnHandle
            cs.AsyncTurnHandle = Handle
            try:
                attached = await s._attach_active_external_turn()
                self.assertTrue(attached)
                self.assertEqual(s._active_turn.id, "external-turn")
                self.assertEqual(s._thread.read_calls, [False, True])
                task = s._external_turn_task
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            finally:
                cs.AsyncTurnHandle = saved

        asyncio.run(main())

    def test_unmaterialized_new_thread_is_idle_not_an_error(self):
        class IdleStatus:
            type = "idle"

        class BlankThread(FakeThread):
            def __init__(self, tid):
                super().__init__(tid)
                self.read_calls = []

            async def read(self, *, include_turns=False):
                self.read_calls.append(include_turns)
                if include_turns:
                    raise RuntimeError("thread is not materialized yet; includeTurns is unavailable")
                status = types.SimpleNamespace(root=IdleStatus())
                return types.SimpleNamespace(thread=types.SimpleNamespace(status=status))

        async def main():
            s = _make_session(THREAD_ID)
            s._thread = BlankThread(THREAD_ID)
            s._client = FakeClient()
            attached = await s._attach_active_external_turn()
            self.assertFalse(attached)
            self.assertEqual(s._thread.read_calls, [False])
            self.assertEqual(_events(s, "error"), [])

        asyncio.run(main())


class TestAppServerStart(unittest.TestCase):
    """An agent restart wakes every Codex session at once.

    Each one spawns its own app-server, and they all initialize the same sqlite
    state runtime under the shared $CODEX_HOME. Under contention that init
    fails — "failed to initialize sqlite state runtime under /root/.codex" —
    and it used to be fatal per session: five sessions in `error` after one
    fleet update, each waiting for a human to click Resume. It is transient, so
    it is retried, and the herd that causes it is bounded.
    """

    def test_a_transient_start_failure_is_retried(self):
        async def main():
            s = _make_session(THREAD_ID)
            attempts = []
            closed = []

            class Client:
                def __init__(self, cfg=None):
                    attempts.append(1)
                    if len(attempts) < 3:
                        raise RuntimeError(
                            "Codex process closed stdout. stderr_tail=Error: failed "
                            "to initialize sqlite state runtime under /root/.codex"
                        )

                async def close(self):
                    closed.append(1)

            s._session_sdk_config = lambda: None
            with mock.patch.object(cs, "AsyncCodex", Client), \
                    mock.patch.object(cs.asyncio, "sleep", _noop_coro):
                client = await s._start_client()
            self.assertIsInstance(client, Client)
            self.assertEqual(len(attempts), 3)

        asyncio.run(main())

    def test_a_real_failure_still_surfaces_after_the_last_attempt(self):
        async def main():
            s = _make_session(THREAD_ID)
            closed = []

            class Client:
                def __init__(self, cfg=None):
                    raise RuntimeError("codex: not logged in")

                async def close(self):
                    closed.append(1)

            s._session_sdk_config = lambda: None
            with mock.patch.object(cs, "AsyncCodex", Client), \
                    mock.patch.object(cs.asyncio, "sleep", _noop_coro):
                with self.assertRaises(RuntimeError) as ctx:
                    await s._start_client()
            self.assertIn("not logged in", str(ctx.exception))

        asyncio.run(main())

    def test_a_half_built_client_is_closed_before_the_next_attempt(self):
        """Else its app-server child keeps the thread's writer lock (§14.97)."""
        async def main():
            s = _make_session(THREAD_ID)
            closed = []

            class Client:
                def __init__(self, cfg=None):
                    self._client = types.SimpleNamespace(_sync=types.SimpleNamespace())

                async def close(self):
                    closed.append(self)

            async def boom(_client):
                raise RuntimeError("initialize timed out")

            s._session_sdk_config = lambda: None
            s._sdk_approval_handler = lambda *a, **kw: None
            s._initialize_sdk = boom
            with mock.patch.object(cs, "AsyncCodex", Client), \
                    mock.patch.object(cs.asyncio, "sleep", _noop_coro):
                with self.assertRaises(RuntimeError):
                    await s._start_client()
            self.assertEqual(len(closed), cs.CODEX_START_ATTEMPTS)

        asyncio.run(main())

    def test_starts_are_bounded_so_a_mass_resume_cannot_stampede(self):
        async def main():
            live = 0
            peak = 0

            class Client:
                def __init__(self, cfg=None):
                    nonlocal live, peak
                    live += 1
                    peak = max(peak, live)
                    self._client = types.SimpleNamespace(_sync=types.SimpleNamespace())

                async def close(self):
                    pass

            async def settle(_client):
                nonlocal live
                await asyncio.sleep(0)
                live -= 1

            sessions = []
            for i in range(8):
                s = _make_session(THREAD_ID)
                s._session_sdk_config = lambda: None
                s._sdk_approval_handler = lambda *a, **kw: None
                s._initialize_sdk = settle
                sessions.append(s)

            with mock.patch.object(cs, "AsyncCodex", Client):
                cs._start_gate = None   # rebuild on THIS loop
                try:
                    await asyncio.gather(*(x._start_client() for x in sessions))
                finally:
                    cs._start_gate = None
            self.assertLessEqual(peak, cs.CODEX_START_CONCURRENCY)

        asyncio.run(main())


def _payload(name, **fields):
    """An SDK notification/item: `_translate` dispatches on the class name."""
    return type(name, (), fields)()


class TestCodexAbandonedMessage(unittest.TestCase):
    """Codex ≥0.178 retries a broken stream inside the turn: the abandoned
    agentMessage got deltas but never item/completed. Seen on chalco: its
    fragment was written before the full answer, in one bubble."""

    def test_abandoned_fragment_never_reaches_the_answer(self):
        s = _make_session(THREAD_ID)
        s._async_question_items = set()
        s._pv_reset()
        out = []
        for item_id, delta in (("a", "Tout est en ligne, avec"), ("b", "Tout est en ligne.")):
            out += s._translate(_payload("AgentMessageDeltaNotification", delta=delta, item_id=item_id, turn_id="t1"))
        done = _payload("AgentMessageThreadItem", id="b", text="Tout est en ligne.", questions=None)
        out += s._translate(_payload("ItemCompletedNotification", item=done, turn_id="t1"))
        written = [e["delta"] for e in out if e["event"] == "assistant_text"]
        self.assertEqual(written, ["Tout est en ligne."])
        self.assertIn({"event": "assistant_preview", "clear": True}, out)

    def test_an_answer_cut_by_a_steer_is_kept(self):
        """A message sent while Codex writes: it reads it at once and never
        completes the answer it was writing (measured, CLI 0.180). What the
        user read stays, before their message, and is written once."""
        s = _make_session(THREAD_ID)
        s._async_question_items, s._user_items_seen, s._active_turn = set(), set(), object()
        s._steered, s._turn_inputs, s._turn_opening_text = [("c2", "second")], [], None
        s._pv_reset()

        def feed(kind, **fields):
            for e in s._translate(_payload(kind, turn_id="t1", **fields)):
                s._emitted.append((e.pop("event"), e))
        steer = _payload("UserMessageThreadItem", id="u2", client_id="c2", content=[])
        feed("AgentMessageDeltaNotification", delta="The first answer", item_id="a")
        feed("ItemStartedNotification", item=steer)
        feed("ItemCompletedNotification", item=steer)
        feed("AgentMessageDeltaNotification", delta="Second.", item_id="b")
        # Completed after all: only what the kept text lacks is added.
        feed("ItemCompletedNotification", item=_payload("AgentMessageThreadItem", id="a", text="The first answer, whole.", questions=None))
        order = [e[1].get("delta") or e[1].get("client_message_ids") for e in s._emitted
                 if e[0] in ("assistant_text", "inputs_taken")]
        self.assertEqual(order, ["The first answer", ["c2"], ", whole."])


if __name__ == "__main__":
    unittest.main()
