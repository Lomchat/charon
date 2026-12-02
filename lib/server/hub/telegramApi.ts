import 'server-only';

// undici's `fetch` throws a terse TypeError('fetch failed') on ANY network-
// level failure; the ACTIONABLE reason (DNS, timeout, ECONNRESET / stale
// keep-alive socket "other side closed", IPv6 unreachable…) lives in `.cause`
// (and `.cause.errors` for Happy-Eyeballs aggregates). Flatten it so the
// Settings "test" surfaces something better than a bare "fetch failed".
function describeFetchError(e: any): string {
  const parts: string[] = [];
  const top = e?.message ? String(e.message) : String(e);
  if (top) parts.push(top);
  const c = e?.cause;
  if (c) {
    if (c.code) parts.push(String(c.code));
    if (c.message && c.message !== top) parts.push(String(c.message));
    if (Array.isArray(c.errors)) {
      for (const sub of c.errors) {
        const m = `${sub?.code ?? ''} ${sub?.message ?? ''}`.trim();
        if (m) parts.push(m);
      }
    }
  }
  return Array.from(new Set(parts.filter(Boolean))).join(' — ');
}

// Default per-call timeout so a hung connection can't freeze the request.
// getUpdates long-polls (timeout:20) and passes a LARGER budget explicitly —
// keep this above any long-poll value used by callers.
export const TG_CALL_TIMEOUT_MS = 15_000;

// A request that died CONNECTING never reached Telegram, so sending it again
// cannot duplicate a message (§14.134). Anything later (reset mid-request,
// timeout once sent, an HTTP answer) may have landed: never retried.
function neverSent(e: any): boolean {
  const c = e?.cause;
  if (!c) return false;
  if (c.code === 'UND_ERR_CONNECT_TIMEOUT') return true;
  const attempts = Array.isArray(c.errors) && c.errors.length ? c.errors : [c];
  return attempts.every((a: any) => a?.syscall === 'connect' || a?.syscall === 'getaddrinfo');
}
export const TG_CONNECT_RETRY_DELAYS_MS = [1_000, 3_000];

/** One Bot API call; throws on a network failure or `ok:false`. */
export async function tgPost<T = any>(
  token: string, method: string, body: any, timeoutMs: number = TG_CALL_TIMEOUT_MS,
): Promise<T> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (e: any) {
      if (e?.name === 'TimeoutError') {
        throw new Error(`tg ${method}: timed out after ${timeoutMs}ms reaching api.telegram.org`);
      }
      const delay = TG_CONNECT_RETRY_DELAYS_MS[attempt];
      if (delay == null || !neverSent(e)) throw new Error(`tg ${method}: ${describeFetchError(e)}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  const data = await res.json();
  if (!data.ok) throw new Error(`tg ${method}: ${data.description ?? 'unknown'}`);
  return data.result as T;
}
