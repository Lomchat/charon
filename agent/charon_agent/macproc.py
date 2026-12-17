"""Process facts on macOS, where there is no /proc: libproc through ctypes.

One structure (`proc_bsdinfo`, 136 bytes, unchanged since 10.5) answers all the
agent asks: parent, start time, the terminal's foreground group, the command.
Every function returns None for a process that is gone, like the /proc readers
they stand in for (child_ledger, shell_activity). Never called off macOS.
"""
from __future__ import annotations

import ctypes
import os
import struct
import sys
from typing import NamedTuple, Optional

IS_MAC = sys.platform == "darwin"

_PIDTBSDINFO = 3
_BSDINFO = struct.Struct("<12I16s32s5Ii2Q")
_SZOMB = 5
_S_IFCHR = 0o020000


class ProcInfo(NamedTuple):
    zombie: bool
    ppid: int
    pgid: int
    tdev: int        # controlling terminal, 0xffffffff = none
    fg_pgid: int     # that terminal's foreground group
    start: int       # microseconds since the epoch: the pid-reuse check
    name: str


_libproc = None
_libc = None


def _load() -> None:
    global _libproc, _libc
    if _libproc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
        _libc.devname.restype = ctypes.c_char_p
        _libc.devname.argtypes = [ctypes.c_int32, ctypes.c_uint16]
        lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        _libproc = lib


def _text(raw: bytes) -> str:
    return raw.split(b"\0", 1)[0].decode("utf-8", "replace")


def info(pid: int) -> Optional[ProcInfo]:
    if pid <= 0:
        return None
    _load()
    buf = ctypes.create_string_buffer(_BSDINFO.size)
    if _libproc.proc_pidinfo(pid, _PIDTBSDINFO, 0, buf, _BSDINFO.size) != _BSDINFO.size:
        return None
    f = _BSDINFO.unpack(buf.raw)
    # 0 flags 1 status 2 xstatus 3 pid 4 ppid … 12 comm 13 name
    # 14 nfiles 15 pgid 16 pjobc 17 tdev 18 tpgid 19 nice 20 sec 21 usec
    return ProcInfo(zombie=f[1] == _SZOMB, ppid=f[4], pgid=f[15], tdev=f[17], fg_pgid=f[18],
                    start=f[20] * 1_000_000 + f[21], name=_text(f[13]) or _text(f[12]))


def children(pid: int) -> set[int]:
    _load()
    size = 256
    while True:
        pids = (ctypes.c_int * size)()
        n = _libproc.proc_listchildpids(pid, pids, ctypes.sizeof(pids))
        if n < size:
            return {p for p in pids[:max(0, n)] if p > 0}
        size *= 4


def boot_id() -> str:
    """A new value at every boot: pids and start times mean nothing across one."""
    _load()
    buf = ctypes.create_string_buffer(64)
    size = ctypes.c_size_t(64)
    if _libc.sysctlbyname(b"kern.bootsessionuuid", buf, ctypes.byref(size), None, ctypes.c_size_t(0)) != 0:
        return ""
    return _text(buf.raw)


def stat(pid: int) -> Optional[tuple[str, int, int, int]]:
    """(state, ppid, sid, start): child_ledger.proc_stat's answer."""
    p = info(pid)
    if p is None:
        return None
    try:
        sid = os.getsid(pid)
    except OSError:
        return None
    return ("Z" if p.zombie else "R", p.ppid, sid, p.start)


def foreground(pid: int) -> Optional[tuple[int, int]]:
    """(foreground process group of pid's terminal, pid's own group)."""
    p = info(pid)
    if p is None or p.fg_pgid in (0, 0xFFFFFFFF) or p.pgid == 0:
        return None
    return p.fg_pgid, p.pgid


def tty_path(pid: int) -> Optional[str]:
    p = info(pid)
    if p is None or p.tdev == 0xFFFFFFFF:
        return None
    name = _libc.devname(ctypes.c_int32(p.tdev).value, _S_IFCHR)
    return f"/dev/{name.decode()}" if name and name.startswith(b"tty") else None
