import crypto from 'node:crypto';
import { and, asc, eq, gt } from 'drizzle-orm';
import { db, sessionMessages } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { seedInitialData } from '@/lib/server/seed';
import { getOrCreateStream, subscribeGlobalSessionEvents, type GlobalSessionEvent } from '@/lib/server/agent/sessionOps';
import { cancelPendingScheduledResumes } from '@/lib/server/agent/scheduledResume';
import { AnswerFold, answerStatus, type AnswerOut } from '@/lib/server/agent/answerStream';

// POST /api/sessions/[id]/ask — automation API (CHARON_API_TOKEN allowed).
// Body: { content, clientMessageId? }. Sends the message like the composer
// does, then streams the answer of the turn it opens as Server-Sent Events:
//   event: accepted  {clientMessageId, rowId}
//   event: text      {delta}            append it
//   event: reset     {text}             rare: replace everything with this
//   event: done      {status, text, final}   then the stream closes
// `status` is completed | interrupted | error | ended (the session stopped
// without finishing the turn) | timeout (an hour passed; the turn goes on); `text` is the turn's whole answer (bubbles
// joined by a blank line), `final` its last bubble — the answer proper, as a
// peer reply gets it. A `: ping` comment every 15 s keeps proxies open.
//
// One turn, one answer: a session that is working, compacting, has inputs
// waiting or another ask open answers 409 `busy` (the message would join or
// follow another turn); a `clientMessageId` already sent answers 409
// `already sent`. A stop that names other inputs is another turn's: skipped.
// The stream is a read-only bus subscriber: no focus, no read/unread, no
// auto-sleep effect. A script that leaves does not stop the turn; its text
// stays in the session (GET /api/sessions/[id]). The Live text setting
// applies: off, each bubble arrives whole.
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const HEARTBEAT_MS = 15_000;
/** An answer never holds a stream longer than this (the turn goes on). */
const MAX_ASK_MS = 60 * 60_000;
const ENDING_STATUSES = new Set(['error', 'killed']);

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  try { seedInitialData(); } catch {}
  const { id } = await params;
  const session = getOrCreateStream(id);
  if (!session) return Response.json({ error: 'session not found' }, { status: 404 });

  let body: any;
  try { body = await req.json(); } catch { return Response.json({ error: 'invalid json' }, { status: 400 }); }
  if (typeof body?.content !== 'string' || !body.content.trim()) {
    return Response.json({ error: 'content required' }, { status: 400 });
  }
  const content = body.content.trim();
  const raw: unknown = body?.clientMessageId;
  if (raw != null && (typeof raw !== 'string' || !CLIENT_MESSAGE_ID_RE.test(raw))) {
    return Response.json({ error: 'invalid clientMessageId' }, { status: 400 });
  }
  const clientMessageId = typeof raw === 'string' ? raw : crypto.randomUUID();
  // Already sent: the agent would drop it as a duplicate and no turn would
  // come. Its answer is in the session (GET /api/sessions/[id]).
  if (session.knowsClientMessage(clientMessageId)) {
    return Response.json({ error: 'already sent' }, { status: 409 });
  }
  // Held from here to the stream's end: a second ask (or this one's wake-up)
  // cannot slip in before the session turns `thinking`.
  if (!session.reserveAsk()) return Response.json({ error: 'busy' }, { status: 409 });

  // Subscribed BEFORE the send: no frame of the turn can be missed. Frames
  // that arrive before the response exists wait in `pending`.
  const encoder = new TextEncoder();
  let fold = new AnswerFold();
  let pending: Uint8Array[] | null = [];
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let ended = false;     // `done` written (or the stream gone): nothing more
  let closed = false;    // resources released
  let sawWork = false;
  let missedFrames = false;   // replayed frames (an agent reconnect) were skipped
  let rowId: number | null = null;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;

  const write = (event: string, data: unknown) => {
    const chunk = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (pending) { pending.push(chunk); return; }
    try { controllerRef?.enqueue(chunk); } catch { close(); }
  };
  const writeOuts = (outs: AnswerOut[]) => {
    for (const o of outs) write(o.type, o.type === 'text' ? { delta: o.delta } : { text: o.text });
  };
  const close = () => {
    ended = true;
    if (closed) return;
    closed = true;
    unsubscribe?.();
    session.releaseAsk();
    if (heartbeat) clearInterval(heartbeat);
    if (deadline) clearTimeout(deadline);
    try { controllerRef?.close(); } catch {}
  };
  /** The turn's assistant rows after this ask's message (up to its final). */
  const storedRows = (finalId: unknown): string[] | null => {
    if (rowId == null) return null;
    try {
      const rows = db.select({ id: sessionMessages.id, content: sessionMessages.content }).from(sessionMessages)
        .where(and(eq(sessionMessages.sessionId, id), eq(sessionMessages.role, 'assistant'), gt(sessionMessages.id, rowId)))
        .orderBy(asc(sessionMessages.id)).all();
      return rows.filter((r) => typeof finalId !== 'number' || r.id <= finalId).map((r) => r.content);
    } catch { return null; }
  };
  const finalRowText = (finalId: unknown): string | null => {
    if (typeof finalId !== 'number') return null;
    try {
      const row = db.select({ content: sessionMessages.content }).from(sessionMessages)
        .where(and(eq(sessionMessages.id, finalId), eq(sessionMessages.sessionId, id))).get();
      return row?.content ?? null;
    } catch { return null; }
  };
  const finish = (status: string, finalId?: unknown) => {
    if (ended) return;
    const end = fold.finish(finalRowText(finalId), missedFrames ? storedRows(finalId) : null);
    writeOuts(end.outs);
    write('done', { status, text: end.text, final: end.final });
    if (pending) ended = true;   // closed as soon as the response starts
    else close();
  };

  unsubscribe = subscribeGlobalSessionEvents((ev: GlobalSessionEvent) => {
    if (ended || ev.sessionId !== id) return;
    const frame = ev as GlobalSessionEvent & { replay?: boolean; [k: string]: unknown };
    const inputs = Array.isArray(frame.inputs) ? frame.inputs as unknown[] : null;
    if (frame.type === 'stop') {
      // A replayed stop counts only when it finishes the turn now.
      if (frame.replay === true && frame.newFinish !== true) return;
      if (frame.replay === true) missedFrames = true;
      // Another turn's end (a scheduled task, a message from elsewhere): its
      // text is not this answer — start over and keep waiting.
      if (inputs && !inputs.includes(clientMessageId)) {
        writeOuts(fold.finish(null, []).outs);
        fold = new AnswerFold();
        return;
      }
      finish(answerStatus(frame.subtype, frame), frame.finalAssistantId);
      return;
    }
    if (frame.replay === true) { missedFrames = true; return; }
    switch (frame.type) {
      case 'error':
        if (frame.fatal === true) finish('error');
        return;
      case 'status':
        if (frame.status === 'thinking') sawWork = true;
        else if (ENDING_STATUSES.has(String(frame.status))) finish('error');
        else if (sawWork && frame.status === 'sleeping') finish('ended');
        return;
      default:
        writeOuts(fold.apply(frame));
    }
  });

  try {
    cancelPendingScheduledResumes(id);
    ({ rowId } = await session.sendUserMessage(content, undefined, { clientMessageId }));
  } catch (e: any) {
    close();
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }

  const early = pending;
  const body$ = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      controller.enqueue(encoder.encode(`event: accepted\ndata: ${JSON.stringify({ clientMessageId, rowId })}\n\n`));
      for (const chunk of early ?? []) controller.enqueue(chunk);
      pending = null;
      if (ended) { close(); return; }
      heartbeat = setInterval(() => {
        try { controller.enqueue(encoder.encode(': ping\n\n')); } catch { close(); }
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      deadline = setTimeout(() => finish('timeout'), MAX_ASK_MS);
      deadline.unref?.();
      if (req.signal?.aborted) close();
      else req.signal?.addEventListener('abort', close);
    },
    cancel() { close(); },
  });

  return new Response(body$, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
