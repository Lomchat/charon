import { afterEach, describe, expect, it, vi } from 'vitest';
import { tgPost } from '../lib/server/hub/telegramApi';

vi.mock('server-only', () => ({}));

// §14.134: a notification lost to one slow connect must be sent again, and a
// request that may have reached Telegram must NOT be (a duplicate message).

// What undici throws when Happy Eyeballs gives up on every address.
function connectFailure(): Error {
  const v4 = Object.assign(new Error('connect ETIMEDOUT 149.154.166.110:443'), { code: 'ETIMEDOUT', syscall: 'connect' });
  const v6 = Object.assign(new Error('connect ENETUNREACH 2001:67c:4e8:f004::9:443'), { code: 'ENETUNREACH', syscall: 'connect' });
  return new TypeError('fetch failed', { cause: Object.assign(new AggregateError([v4, v6]), { code: 'ETIMEDOUT' }) });
}
const ok = () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('tgPost connect retry', () => {
  it('resends after a failed connect, never after a failure once sent', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(connectFailure()).mockRejectedValueOnce(connectFailure()).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);
    const sent = tgPost('t', 'sendMessage', { text: 'x' });
    await vi.runAllTimersAsync();
    await expect(sent).resolves.toEqual({ message_id: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    const once = vi.fn().mockRejectedValue(reset);
    vi.stubGlobal('fetch', once);
    await expect(tgPost('t', 'sendMessage', { text: 'x' })).rejects.toThrow(/UND_ERR_SOCKET/);
    expect(once).toHaveBeenCalledTimes(1);
  });
});
