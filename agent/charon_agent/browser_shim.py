"""`$BROWSER` for persistent shells: a POSIX-sh script that asks the user's
browser (through the terminal) to open a URL, via OSC 7707. Stdlib only; the
holder imports it at top level (never lazily, §14.44)."""
from __future__ import annotations

import os
from pathlib import Path

OSC_NUMBER = 7707

SCRIPT = r"""#!/bin/sh
# Charon: ask the browser showing this terminal to offer opening a URL.
# Emits ESC ] 7707 ; open ; <url> BEL on the tty. http(s) only, no control chars.
[ $# -gt 0 ] || exit 1
rc=1
for url in "$@"; do
  case "$url" in
    http://?*|https://?*) ;;
    *) continue ;;
  esac
  case "$url" in
    *[![:print:]]*) continue ;;
  esac
  if { printf '\033]7707;open;%s\007' "$url" >/dev/tty; } 2>/dev/null; then
    rc=0
  else
    printf '\033]7707;open;%s\007' "$url" >&2 && rc=0
  fi
done
exit $rc
"""


def ensure_browser_script(state_dir: Path) -> str | None:
    """Write `<state_dir>/bin/charon-open-url` atomically if its content
    differs; return its path, or None when it cannot be written."""
    try:
        d = Path(state_dir) / "bin"
        d.mkdir(parents=True, exist_ok=True)
        path = d / "charon-open-url"
        try:
            if path.read_text() == SCRIPT and os.access(path, os.X_OK):
                return str(path)
        except OSError:
            pass
        tmp = d / f".charon-open-url.{os.getpid()}.tmp"
        tmp.write_text(SCRIPT)
        os.chmod(tmp, 0o755)
        os.replace(tmp, path)
        return str(path)
    except OSError:
        return None
