"""The event loop's thread pool, sized for waits that never end (§14.59).

The Codex SDK is synchronous underneath: every open session parks one thread
on its global notifications for as long as it lives, and a second one while a
turn runs. asyncio's default pool stops at min(32, cores + 4): past that many
open sessions, idle ones alone hold every thread, and nothing the process does
in a thread runs any more — no stream, no steer, no interrupt, no close.

Threads are created on demand and reused, so the bound costs nothing; a box
runs out of memory for the sessions themselves long before reaching it.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor

MAX_THREADS = 1024


def install() -> None:
    """Give the running loop its pool. Call once, before any `to_thread`."""
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(max_workers=MAX_THREADS, thread_name_prefix="asyncio"))
