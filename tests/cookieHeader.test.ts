import { describe, it, expect } from 'vitest';
// Plain CJS module, shared verbatim with server.js (typed through allowJs).
import { readCookie } from '../lib/server/cookieHeader.js';

// server.js reads this before any authentication, inside the `upgrade` event:
// a throw there stopped the hub for everyone.
describe('readCookie', () => {
  it('never throws on what a stranger sends: a malformed value is no cookie', () => {
    for (const v of ['%', '%zz', '%E0%A4%A', 'ok%']) {
      expect(readCookie(`charon_session=${v}`, 'charon_session'), v).toBeNull();
    }
  });

  it('still reads the session among others', () => {
    expect(readCookie('a=1; charon_session=ab%20cd; b=2', 'charon_session')).toBe('ab cd');
    expect(readCookie(undefined, 'charon_session')).toBeNull();
    expect(readCookie('xcharon_session=1', 'charon_session')).toBeNull();
  });
});
