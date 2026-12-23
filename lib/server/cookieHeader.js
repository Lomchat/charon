// One cookie of a raw `Cookie` header, for server.js: the HTTP gate never sees
// an Upgrade request, so the terminal WebSocket reads its own. Plain CJS.
//
// Runs BEFORE any authentication, on what anyone sends: it never throws. A
// malformed value (`charon_session=%`) is an absent cookie; thrown from the
// `upgrade` event, it took the whole hub down.
'use strict';

/**
 * @param {string | undefined} header
 * @param {string} name
 * @returns {string | null}
 */
function readCookie(header, name) {
  if (!header) return null;
  const m = ('; ' + header).match(new RegExp('; ' + name + '=([^;]+)'));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

module.exports = { readCookie };
