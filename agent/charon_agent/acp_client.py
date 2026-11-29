"""Agent Client Protocol (ACP) over stdio: one JSON-RPC 2.0 peer per child.

ACP is newline-delimited JSON-RPC in BOTH directions: Charon calls the agent
(`initialize`, `session/prompt`…), and the agent calls Charon back
(`session/request_permission`, `elicitation/create`) while it streams
`session/update` notifications. This module owns the transport only — what the
messages MEAN belongs to the provider module (`antigravity_session`).

Stdlib asyncio, no SDK: a box needs nothing but the provider's own binary.
"""
from __future__ import annotations

import asyncio
import json
import signal
import traceback
from typing import Any, Awaitable, Callable, Optional

# One tool result can carry a whole file (an edit's before/after) or a long
# command log: the reader's line bound has to fit it, or the stream dies on the
# first big edit. 64 MiB is far above anything the agent sends in practice.
_LINE_LIMIT = 64 * 1024 * 1024
_STDERR_TAIL = 4096


class AcpError(Exception):
    """A JSON-RPC error answer (or a dead peer, code None)."""

    def __init__(self, code: Optional[int], message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


RequestHandler = Callable[[str, Any], Awaitable[Any]]
NotificationHandler = Callable[[str, Any], None]


class AcpClient:
    """A spawned ACP agent and the JSON-RPC session over its stdio."""

    def __init__(
        self,
        argv: list[str],
        *,
        env: dict[str, str],
        cwd: str,
        on_request: RequestHandler,
        on_notification: NotificationHandler,
        on_exit: Optional[Callable[[Optional[int], str], None]] = None,
    ) -> None:
        self.argv = argv
        self.env = env
        self.cwd = cwd
        self._on_request = on_request
        self._on_notification = on_notification
        self._on_exit = on_exit
        self.proc: Optional[asyncio.subprocess.Process] = None
        self._next_id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._reader: Optional[asyncio.Task] = None
        self._stderr_task: Optional[asyncio.Task] = None
        self._write_lock = asyncio.Lock()
        self.stderr_tail = ""
        self.closed = False

    @property
    def pid(self) -> Optional[int]:
        return self.proc.pid if self.proc is not None else None

    async def start(self) -> None:
        self.proc = await asyncio.create_subprocess_exec(
            *self.argv,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=self.cwd,
            env=self.env,
            limit=_LINE_LIMIT,
            # ⚠ NOT `start_new_session`: the runtime's child ledger (§14.113)
            # records only children that share its session id, so a setsid'd
            # agent would outlive a SIGKILLed runtime as an invisible writer.
        )
        self._reader = asyncio.create_task(self._read_loop(), name="acp-reader")
        self._stderr_task = asyncio.create_task(self._stderr_loop(), name="acp-stderr")

    # ── wire ────────────────────────────────────────────────────────────────

    async def _write(self, obj: dict[str, Any]) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None or self.closed:
            raise AcpError(None, "the agent process is not running")
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        async with self._write_lock:
            try:
                proc.stdin.write(data)
                await proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError, RuntimeError) as e:
                raise AcpError(None, f"the agent process went away: {e}")

    async def request(self, method: str, params: Any = None, *, timeout: Optional[float] = 120.0) -> Any:
        self._next_id += 1
        rid = self._next_id
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        try:
            await self._write({"jsonrpc": "2.0", "id": rid, "method": method,
                               "params": params if params is not None else {}})
            if timeout is None:
                return await fut
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending.pop(rid, None)

    async def notify(self, method: str, params: Any = None) -> None:
        await self._write({"jsonrpc": "2.0", "method": method,
                           "params": params if params is not None else {}})

    async def _answer(self, rid: Any, *, result: Any = None, error: Optional[dict[str, Any]] = None) -> None:
        msg: dict[str, Any] = {"jsonrpc": "2.0", "id": rid}
        if error is not None:
            msg["error"] = error
        else:
            msg["result"] = result if result is not None else {}
        try:
            await self._write(msg)
        except AcpError:
            pass

    async def _serve(self, rid: Any, method: str, params: Any) -> None:
        """Answer one agent→client request. Runs as its own task: a permission
        card can wait half an hour, and the reader must keep streaming."""
        try:
            result = await self._on_request(method, params)
        except AcpError as e:
            await self._answer(rid, error={"code": e.code or -32603, "message": str(e)})
            return
        except asyncio.CancelledError:
            await self._answer(rid, error={"code": -32603, "message": "cancelled"})
            raise
        except Exception as e:
            traceback.print_exc()
            await self._answer(rid, error={"code": -32603, "message": f"{type(e).__name__}: {e}"})
            return
        await self._answer(rid, result=result)

    async def _read_loop(self) -> None:
        assert self.proc is not None and self.proc.stdout is not None
        stdout = self.proc.stdout
        try:
            while True:
                try:
                    raw = await stdout.readline()
                except ValueError:
                    # A line past the bound: drop it and resync on the next one
                    # rather than killing a session over one oversized frame.
                    continue
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").strip()
                if not line or line[0] != "{":
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                method = msg.get("method")
                if isinstance(method, str):
                    if "id" in msg and msg["id"] is not None:
                        asyncio.create_task(self._serve(msg["id"], method, msg.get("params")))
                    else:
                        try:
                            self._on_notification(method, msg.get("params"))
                        except Exception:
                            traceback.print_exc()
                    continue
                rid = msg.get("id")
                fut = self._pending.get(rid) if isinstance(rid, int) else None
                if fut is None or fut.done():
                    continue
                err = msg.get("error")
                if isinstance(err, dict):
                    fut.set_exception(AcpError(err.get("code"), str(err.get("message") or "error"),
                                               err.get("data")))
                else:
                    fut.set_result(msg.get("result"))
        except asyncio.CancelledError:
            raise
        except Exception:
            traceback.print_exc()
        finally:
            await self._finish()

    async def _stderr_loop(self) -> None:
        assert self.proc is not None and self.proc.stderr is not None
        try:
            while True:
                chunk = await self.proc.stderr.read(4096)
                if not chunk:
                    break
                self.stderr_tail = (self.stderr_tail + chunk.decode("utf-8", "replace"))[-_STDERR_TAIL:]
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def _finish(self) -> None:
        if self.closed:
            return
        self.closed = True
        detail = self.stderr_tail.strip()[-400:]
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(AcpError(None, "the agent process exited"
                                           + (f": {detail}" if detail else "")))
        self._pending.clear()
        code = None
        if self.proc is not None:
            try:
                code = await asyncio.wait_for(self.proc.wait(), timeout=5.0)
            except Exception:
                code = self.proc.returncode
        if self._on_exit is not None:
            try:
                self._on_exit(code, detail)
            except Exception:
                traceback.print_exc()

    # ── lifecycle ───────────────────────────────────────────────────────────

    async def close(self, *, grace: float = 5.0) -> None:
        """Close stdin (the agent exits on EOF), then TERM, then KILL."""
        proc = self.proc
        if proc is None:
            return
        self._on_exit = None
        try:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()
        except Exception:
            pass
        if proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=min(grace, 2.0))
            except asyncio.TimeoutError:
                pass
        for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, 5.0)):
            if proc.returncode is not None:
                break
            try:
                proc.send_signal(sig)
            except ProcessLookupError:
                break
            try:
                await asyncio.wait_for(proc.wait(), timeout=wait)
            except asyncio.TimeoutError:
                continue
        for task in (self._reader, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
        self.closed = True
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(AcpError(None, "the agent process was closed"))
        self._pending.clear()
