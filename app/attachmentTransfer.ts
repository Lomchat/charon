'use client';
import { FS_UPLOAD_CHUNK_BYTES } from '@/lib/fsUpload';
import type { AttachmentUploadResponse, SessionAttachment } from '@/lib/types/api';

// One file's bytes to the VPS, chunk by chunk (§14.73). A chunk is answered
// once it is in the VPS's pipe, the last one once the file is committed there,
// so the bar tells the truth. It outlives a network cut and a hub restart: a
// lost answer is asked again, an upload the hub forgot begins again.

/** Before the commit is confirmed, the bar never says 100%. */
export const COMMIT_SHARE = 0.99;
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];
const MAX_RESTARTS = 3;
const REQUEST_TIMEOUT_MS = 180_000;

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** No answer (0), a busy upload, a proxy whose hub restarts: ask again. */
const passing = (e: unknown) => e instanceof HttpError && [0, 409, 502, 503, 504].includes(e.status);
const gone = (e: unknown) => e instanceof HttpError && e.status === 410;

type Options = { signal: AbortSignal; onProgress: (fraction: number) => void };

/** An XHR: `fetch` reports no upload progress. */
function request(
  method: 'POST' | 'PUT', url: string, body: Blob | string, signal: AbortSignal, onSent?: (bytes: number) => void,
): Promise<AttachmentUploadResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const end = () => signal.removeEventListener('abort', abort);
    const fail = (status: number, message: string) => { end(); reject(new HttpError(status, message)); };
    xhr.open(method, url);
    xhr.setRequestHeader('content-type', typeof body === 'string' ? 'application/json' : 'application/octet-stream');
    xhr.timeout = REQUEST_TIMEOUT_MS;
    if (onSent) xhr.upload.onprogress = (e) => onSent(e.loaded);
    xhr.onerror = () => fail(0, 'connection lost');
    xhr.ontimeout = () => fail(0, 'timed out');
    xhr.onabort = () => fail(-1, 'cancelled');
    xhr.onload = () => {
      let answer: { received?: number; attachment?: SessionAttachment; error?: string } | null = null;
      try { answer = JSON.parse(xhr.responseText); } catch { /* a proxy's own page */ }
      if (xhr.status !== 200 || !answer || (answer.attachment === undefined && typeof answer.received !== 'number')) {
        fail(xhr.status, answer?.error || `upload failed → ${xhr.status}`);
        return;
      }
      end();
      resolve(answer as AttachmentUploadResponse);
    };
    if (signal.aborted) { fail(-1, 'cancelled'); return; }
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(body);
  });
}

async function patiently<T>(ask: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) {
      if (!passing(e) || i >= RETRY_DELAYS_MS.length) throw e;
      await new Promise((r) => { setTimeout(r, RETRY_DELAYS_MS[i]); });
    }
  }
}

async function once(url: string, file: File, name: string, { signal, onProgress }: Options): Promise<SessionAttachment> {
  let at = await patiently(() => request('POST', url, JSON.stringify({ name, size: file.size, mime: file.type }), signal));
  for (let stuck = 0; !at.attachment;) {
    const offset = at.received;
    const chunk = file.slice(offset, offset + FS_UPLOAD_CHUNK_BYTES);
    const next = await patiently(() => request('PUT', `${url}?offset=${offset}`, chunk, signal,
      (sent) => onProgress(Math.min(COMMIT_SHARE, (offset + sent) / file.size))));
    stuck = next.attachment || next.received > offset ? 0 : stuck + 1;
    if (stuck > 3) throw new Error('the upload does not advance');
    at = next;
  }
  return at.attachment;
}

export async function transferAttachment(
  sessionId: string, file: File, reserved: { id: string; name: string }, opts: Options,
): Promise<SessionAttachment> {
  const url = `/api/sessions/${sessionId}/attachments/${reserved.id}`;
  for (let i = 0; ; i++) {
    try { return await once(url, file, reserved.name, opts); } catch (e) {
      if (!gone(e) || i >= MAX_RESTARTS) throw e;
    }
  }
}
