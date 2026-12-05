"""A session runtime's memory (§14.117): give back what a burst freed, and say
who was working when the process grew.

glibc gives each thread its own arena and keeps the pages a burst freed in
them, so a runtime that peaked once stays that big for the rest of its life.
`malloc_trim(0)` hands them back to the kernel; it runs in a worker thread
(ctypes drops the GIL), so the event loop never waits for it. The peak of
every interval (VmHWM, reset through `clear_refs`) catches a burst that the
samples alone would miss. Linux + glibc only: elsewhere both stay off."""
from __future__ import annotations

import ctypes

KIB = 1 << 10
MIB = 1 << 20
GIB = 1 << 30

SAMPLE_S = 30.0
# An interval's peak this far above the previous sample: logged with who worked.
PEAK_LOG_BYTES = 1 * GIB
# Below this resident size a trim is not worth its walk.
TRIM_FLOOR_BYTES = 1 * GIB
# A trim waits for no session in a turn, at most this often...
TRIM_QUIET_EVERY_S = 300.0
# ...but never longer than this (it costs the loop nothing, only a thread).
TRIM_ANYWAY_EVERY_S = 1800.0
# Smaller gains are not worth a log line.
TRIM_LOG_BYTES = 256 * MIB


def _load_trim():
    try:
        fn = ctypes.CDLL("libc.so.6").malloc_trim  # glibc only (musl has none)
    except (OSError, AttributeError):
        return None
    fn.argtypes = [ctypes.c_size_t]
    fn.restype = ctypes.c_int
    return fn


_malloc_trim = _load_trim()
CAN_TRIM = _malloc_trim is not None


def sample() -> tuple[int, int] | None:
    """(resident bytes now, peak bytes since the previous call), then a fresh
    peak. None where /proc/self/status says nothing (not Linux)."""
    rss = peak = None
    try:
        with open("/proc/self/status") as f:
            for line in f:
                key, _, rest = line.partition(":")
                if key == "VmRSS":
                    rss = int(rest.split()[0]) * KIB
                elif key == "VmHWM":
                    peak = int(rest.split()[0]) * KIB
    except (OSError, ValueError, IndexError):
        return None
    if rss is None:
        return None
    try:
        with open("/proc/self/clear_refs", "w") as f:
            f.write("5")  # 5 = reset the peak (VmHWM) only
    except OSError:
        pass
    return rss, max(rss, peak or rss)


def trim() -> bool:
    """Hand the freed heap pages back to the kernel. Blocking: call it in a thread."""
    if _malloc_trim is None:
        return False
    _malloc_trim(0)
    return True


def fmt(n: int) -> str:
    if n >= GIB:
        return f"{n / GIB:.1f} GiB"
    if n >= MIB:
        return f"{n // MIB} MiB"
    return f"{n // KIB} KiB"
