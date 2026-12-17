import { MANAGED_PY_DIR_HOME, MANAGED_PY_HOME } from '@/lib/server/agent/agentPaths.js';

// Charon's own Python, for a machine whose system has none the agent can use:
// macOS (its `python3` is 3.9, or a stub that opens an Xcode dialog), and a
// Linux box without python >= 3.10, or without its venv module, where we may
// not install packages. The standard relocatable builds (astral-sh/
// python-build-standalone), pinned by version AND by sha256: nothing else on
// the machine is touched, and deleting ~/.charon/python undoes it.

const VERSION = '3.13.18';
const BUILD = '20261215';
const SHA256: Record<string, string> = {
  'aarch64-apple-darwin': 'd48c41b0e03bb060c3a87e18b00e4b1947671fb0286fa6c9066e1637f40c82c8',
  'x86_64-apple-darwin': 'f42a1c210e73a27dcbecb5bafc0ef6733b5d9f2606c73fc714ecef3e3428cfc0',
  'aarch64-unknown-linux-gnu': '6ba18019c976442543df14609e3c8d32943a85dff417900cea3fc9290a61748d',
  'x86_64-unknown-linux-gnu': 'ff74eb4cbfedf13968cb04545b4626bbcd1c05bf976f7dbaa625cb5143ef44b7',
  'aarch64-unknown-linux-musl': '4e693dc43ad086c61369faea8cb04d71fd146bf0b1b886a65f74ad26910046a8',
  'x86_64-unknown-linux-musl': 'f093e613b828749f8c2bfc7eee4196a0bb1f45604f505d98a48ebe1d4d536f1d',
};

const url = (target: string) =>
  `https://github.com/astral-sh/python-build-standalone/releases/download/${BUILD}/`
  + `cpython-${VERSION}%2B${BUILD}-${target}-install_only_stripped.tar.gz`;

/**
 * Defines `charon_managed_python`: installs it (no-op when it already runs),
 * returns non-zero with a reason on stdout when it cannot. POSIX sh. The new
 * tree replaces the old one only once it has run.
 */
export const MANAGED_PYTHON_FN = [
  'charon_managed_python() {',
  `  if "${MANAGED_PY_HOME}" -c 'import venv, ensurepip' >/dev/null 2>&1; then return 0; fi`,
  '  case "$(uname -s)-$(uname -m)" in',
  '    Darwin-arm64) T=aarch64-apple-darwin ;;',
  '    Darwin-x86_64) T=x86_64-apple-darwin ;;',
  '    Linux-x86_64|Linux-amd64) T=x86_64-unknown-linux ;;',
  '    Linux-aarch64|Linux-arm64) T=aarch64-unknown-linux ;;',
  '    *) echo "[python] no prebuilt Python for $(uname -s) $(uname -m)"; return 1 ;;',
  '  esac',
  '  case "$T" in *-linux)',
  '    if ldd --version 2>&1 | grep -qi musl; then T="$T-musl"; else T="$T-gnu"; fi ;;',
  '  esac',
  '  case "$T" in',
  ...Object.entries(SHA256).map(([t, sha]) => `    ${t}) U='${url(t)}'; H=${sha} ;;`),
  '  esac',
  `  W="${MANAGED_PY_DIR_HOME}.new.$$"`,
  '  rm -rf "$W"; mkdir -p "$W" || return 1',
  `  echo "[python] downloading Python ${VERSION} ($T)"`,
  '  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$W/py.tgz" "$U"',
  '  else wget -qO "$W/py.tgz" "$U"; fi || { echo "[python] download failed: $U"; rm -rf "$W"; return 1; }',
  '  if command -v sha256sum >/dev/null 2>&1; then G=$(sha256sum "$W/py.tgz" | cut -d" " -f1)',
  '  else G=$(shasum -a 256 "$W/py.tgz" | cut -d" " -f1); fi',
  '  if [ "$G" != "$H" ]; then echo "[python] checksum mismatch, refusing this download"; rm -rf "$W"; return 1; fi',
  '  tar -xzf "$W/py.tgz" -C "$W" || { echo "[python] extraction failed"; rm -rf "$W"; return 1; }',
  `  "$W/python/bin/python3" -c 'import ssl, sqlite3, venv, ensurepip' || { echo "[python] this build does not run here"; rm -rf "$W"; return 1; }`,
  `  rm -rf "${MANAGED_PY_DIR_HOME}" && mv "$W/python" "${MANAGED_PY_DIR_HOME}" || { rm -rf "$W"; return 1; }`,
  '  rm -rf "$W"',
  `  echo "[python] Python ${VERSION} ready in ${MANAGED_PY_DIR_HOME}"`,
  '}',
].join('\n');
