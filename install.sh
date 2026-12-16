#!/bin/sh
# Installs Charon on this computer: Linux, macOS, or a WSL2 distribution.
#
#   curl -fsSL https://github.com/Lomchat/charon/releases/latest/download/install.sh | sh
#
# No Node, Python, compiler or root needed. Everything goes into
# ~/.local/share/charon, plus the `charon` command in ~/.local/bin and a
# service of your own user. Running it again repairs or updates: your data and
# password are never replaced. Windows: install.ps1.
#
#   CHARON_VERSION=1.2.3     that version instead of the latest
#   CHARON_HOME=…            another place than ~/.local/share/charon
#   CHARON_NO_OPEN=1         do not open the browser at the end
set -eu

releases="${CHARON_RELEASE_URL:-https://github.com/Lomchat/charon/releases}"
home="${CHARON_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/charon}"
bin="${CHARON_BIN_DIR:-$HOME/.local/bin}"

fail() { printf '\ncharon: %s\n' "$1" >&2; exit 1; }
step() { printf '  %s\n' "$1" >&2; }

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  MINGW*|MSYS*|CYGWIN*) fail "on Windows, run this in PowerShell instead:
  irm https://github.com/Lomchat/charon/releases/latest/download/install.ps1 | iex" ;;
  *) fail "$(uname -s) is not supported" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) cpu=x64 ;;
  aarch64|arm64) cpu=arm64 ;;
  *) fail "this processor ($(uname -m)) is not supported" ;;
esac
# A shell under Rosetta says x86_64 on an Apple Silicon Mac.
if [ "$os" = macos ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then cpu=arm64; fi
if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
  fail "Alpine (musl) has no ready-made release: install from the sources (docs/server.md)"
fi

fetch() {
  case "$1" in
    file://*) cp "${1#file://}" "$2" ;;
    *) if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
       elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
       else fail "curl or wget is needed"; fi ;;
  esac
}

if [ -n "${CHARON_VERSION:-}" ]; then from="$releases/download/v${CHARON_VERSION#v}"; else from="$releases/latest/download"; fi
archive="charon-$os-$cpu.tar.gz"
mkdir -p "$home/versions" "$bin"
chmod 700 "$home"
work=$(mktemp -d "$home/versions/.install-XXXXXX")
trap 'rm -rf "$work"' EXIT INT TERM

step "Downloading Charon ($os $cpu)…"
fetch "$from/SHA256SUMS" "$work/SHA256SUMS" || fail "cannot download $from/SHA256SUMS"
fetch "$from/$archive" "$work/$archive" || fail "cannot download $from/$archive"
want=$(sed -n "s/^\([0-9a-f]\{64\}\)  $archive\$/\1/p" "$work/SHA256SUMS")
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$work/$archive" | cut -d' ' -f1)
else got=$(shasum -a 256 "$work/$archive" | cut -d' ' -f1); fi
[ -n "$want" ] && [ "$want" = "$got" ] || fail "the download does not match its checksum: try again"

step "Installing…"
tar -xzf "$work/$archive" -C "$work"
version=$("$work/charon/bin/charon" check 2>"$work/why") || {
  if grep -q GLIBC "$work/why"; then fail "this Linux is too old: Charon needs glibc 2.33 (Ubuntu 22.04, Debian 12, RHEL 9 or newer)"; fi
  cat "$work/why" >&2
  fail "this release does not run on this system"
}
# The running version is replaced whole, never edited in place.
if [ -e "$home/versions/$version" ]; then mv "$home/versions/$version" "$work/old"; fi
mv "$work/charon" "$home/versions/$version"
rm -f "$home/current.new"
ln -s "versions/$version" "$home/current.new"
# rename(2), which `mv` would not do over a link to a directory.
"$home/versions/$version/node" -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$home/current.new" "$home/current"
ln -sf "$home/current/bin/charon" "$bin/charon"

step "Starting…"
if [ -n "${CHARON_NO_OPEN:-}" ]; then "$home/current/bin/charon" setup --no-open; else "$home/current/bin/charon" setup; fi

case ":$PATH:" in
  *":$bin:"*) ;;
  *) printf '\nTo use the `charon` command, add it to your PATH:\n  export PATH="%s:$PATH"\n' "$bin" ;;
esac
