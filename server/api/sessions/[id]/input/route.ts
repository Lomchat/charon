import crypto from 'node:crypto';
import { requireApiSession } from '@/lib/server/session';
import { emitGlobalTabsChanged, getOrCreateStream } from '@/lib/server/agent/sessionOps';
import { pinTabForRef } from '@/lib/server/hub/tabs';
import { cancelPendingScheduledResumes } from '@/lib/server/agent/scheduledResume';
import { syncAfter } from '@/lib/server/sync/sessionSummaries';
import { stopSession } from '@/lib/server/hub/retractInput';
import { asSessionProvider, supportsSessionCapability } from '@/lib/sessionCapabilities';

// POST /api/sessions/[id]/input
// Body: { content, clientMessageId?, sendNow? } -> user_message; { type: 'interrupt',
// retract? } (`retract`: the session's own stop button — before any output it
// takes the composer's input back → `retracted`);
// `declinePermissions`: sent under a permission card — the pending
// permissions are denied once the message is in;
// or { type: 'send_now', clientMessageId } (a waiting input, read now);
// or { type: 'cancel', clientMessageId } (a held/waiting input, withdrawn).
// `clientMessageId` (the browser's UUID for its optimistic bubble, ≤64 chars
// of [A-Za-z0-9-]) is the agent's input idempotency key and rides the
// `user_echo`: a POST retried with the same id after an ambiguous failure
// re-sends the input (the agent dedups it) without a second row or echo.
// Answers { ok, rowId, clientMessageId, sync } — `sync` (SPEC §3.5) is ≥ the
// summary frame carrying the send (the optimistic `thinking`, the read-ack).
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const stream = getOrCreateStream(id);
  if (!stream) return Response.json({ error: 'session not found' }, { status: 404 });
  const body = await req.json();
  try {
    if (body.type === 'interrupt') {
      if (body.retract !== true) {
        await stream.sendInterrupt(true);
        return Response.json({ ok: true });
      }
      const res = await stopSession(stream);
      return Response.json({ ok: true, ...res, sync: syncAfter([id]) });
    }
    if (body.type === 'send_now') {
      // A waiting input (sent mid-turn): the CLI reads it NOW.
      if (typeof body.clientMessageId !== 'string' || !CLIENT_MESSAGE_ID_RE.test(body.clientMessageId)) {
        return Response.json({ error: 'invalid clientMessageId' }, { status: 400 });
      }
      const res = await stream.sendNow(body.clientMessageId);
      return Response.json(res, { status: res.ok ? 200 : 409 });
    }
    if (body.type === 'cancel') {
      // An input no turn has read yet (held or waiting): withdrawn, row deleted.
      if (typeof body.clientMessageId !== 'string' || !CLIENT_MESSAGE_ID_RE.test(body.clientMessageId)) {
        return Response.json({ error: 'invalid clientMessageId' }, { status: 400 });
      }
      const res = await stream.cancelInput(body.clientMessageId);
      return Response.json({ ...res, sync: syncAfter([id]) }, { status: res.ok ? 200 : 409 });
    }
    const content = String(body.content ?? '').trim();
    if (!content) return Response.json({ error: 'content required' }, { status: 400 });
    const rawClientMessageId: unknown = body.clientMessageId;
    if (rawClientMessageId != null
      && (typeof rawClientMessageId !== 'string' || !CLIENT_MESSAGE_ID_RE.test(rawClientMessageId))) {
      return Response.json({ error: 'invalid clientMessageId' }, { status: 400 });
    }
    const clientMessageId = typeof rawClientMessageId === 'string' ? rawClientMessageId : crypto.randomUUID();
    const codexInputs = Array.isArray(body.codexInputs) ? body.codexInputs : undefined;
    if (codexInputs && (codexInputs.length > 16 || codexInputs.some((item: unknown) =>
      !item || typeof item !== 'object' || Array.isArray(item)))) {
      return Response.json({ error: 'invalid codexInputs' }, { status: 400 });
    }
    const normalized = codexInputs?.map((raw: any) => {
      if (raw.type === 'text' && typeof raw.text === 'string') {
        return { type: 'text', text: raw.text.slice(0, 100_000) };
      }
      if ((raw.type === 'skill' || raw.type === 'mention')
          && typeof raw.name === 'string' && typeof raw.path === 'string') {
        return { type: raw.type, name: raw.name.slice(0, 256), path: raw.path.slice(0, 4096) };
      }
      return null;
    });
    if (normalized?.some((item: unknown) => item == null)) {
      return Response.json({ error: 'unsupported codex input item' }, { status: 400 });
    }
    // A manual prompt supersedes any delayed quota-recovery prompt for this
    // session; leaving it armed would unexpectedly send a second continuation.
    cancelPendingScheduledResumes(id);
    // Written under a permission card: the permission is denied and the
    // message says what to do instead. A provider that takes input while a
    // gate waits gets the message FIRST (in its queue before the turn moves
    // on); one that reads nothing until the gate is answered is denied first,
    // or the send would wait on the very gate it answers (§14.18).
    const decline = body.declinePermissions === true;
    const sendFirst = supportsSessionCapability(asSessionProvider(stream.kind), 'inputWhileGated');
    if (decline && !sendFirst) await stream.declinePendingPermissions();
    const { rowId } = await stream.sendUserMessage(
      content, normalized as Array<Record<string, unknown>> | undefined,
      { clientMessageId, sendNow: body.sendNow === true, composer: true },
    );
    // Talking to a session is the clearest possible signal that its tab has
    // stopped being a preview. Pin it so the next thing opened in this folder
    // can't evict the conversation you're having. §14.78 — announced only
    // when a tab actually changed (every send used to re-sync every tab bar).
    if (pinTabForRef('session', id)) emitGlobalTabsChanged();
    if (decline && sendFirst) await stream.declinePendingPermissions();
    return Response.json({ ok: true, rowId, clientMessageId, sync: syncAfter([id]) });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}
