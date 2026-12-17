// One-time sign-in links (§12): `charon` (bin/charon.mjs) opens the browser
// already signed in, instead of asking for a password the installer generated.
//
// The link is signed with SESSION_SECRET, so only whoever can read the hub's
// .env can make one: the same person who could read MASTER_PASSWORD there. It
// lives two minutes and the hub accepts each one once (it ends in the browser
// history).
//
// Plain CJS: the command-line tool uses it without a build.
'use strict';

const crypto = require('node:crypto');

const LOGIN_LINK_TTL_SECS = 120;

const sign = (secret, exp, nonce) => crypto.createHmac('sha256', secret)
  .update(`charon-login-link:${exp}:${nonce}`).digest('base64url');

/** @param {string} secret SESSION_SECRET @param {number} [now] unix seconds */
function mintLoginLink(secret, now = Math.floor(Date.now() / 1000)) {
  if (!secret) throw new Error('SESSION_SECRET is not set');
  const exp = now + LOGIN_LINK_TTL_SECS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  return `${exp}.${nonce}.${sign(secret, exp, nonce)}`;
}

/**
 * @param {string|undefined} secret
 * @param {string} token
 * @param {Map<string, number>} used nonces already accepted → their expiry
 * @param {number} [now]
 * @returns {boolean} true exactly once per valid link
 */
function redeemLoginLink(secret, token, used, now = Math.floor(Date.now() / 1000)) {
  const m = /^(\d{1,12})\.([\w-]{22})\.([\w-]{43})$/.exec(String(token ?? ''));
  if (!secret || !m) return false;
  const exp = Number(m[1]);
  if (exp < now || exp > now + LOGIN_LINK_TTL_SECS) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sign(secret, exp, m[2])), Buffer.from(m[3]))) return false;
  for (const [nonce, until] of used) if (until < now) used.delete(nonce);
  if (used.has(m[2])) return false;
  used.set(m[2], exp);
  return true;
}

module.exports = { LOGIN_LINK_TTL_SECS, mintLoginLink, redeemLoginLink };
