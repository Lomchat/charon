"""`sqlite3`, or a stand-in on a Python built without `_sqlite3`.

Source builds under /usr/local often lack the C extension, and the daemon
imports every provider module at boot: a bare `import sqlite3` there
crash-loops it. The stand-in's `connect()` raises its own `Error`, so the
`except sqlite3.Error` around every read degrades to "unreadable"."""
from __future__ import annotations

import types

try:
    import sqlite3
except ImportError:
    class _Error(Exception):
        pass

    def _connect(*_args, **_kwargs):
        raise _Error("this VPS's Python was built without sqlite3")

    sqlite3 = types.SimpleNamespace(Error=_Error, DatabaseError=_Error,  # type: ignore[assignment]
                                    connect=_connect)

__all__ = ["sqlite3"]
