import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, agentSessions, vps as vpsTable } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import {
  UploadBusy, UploadGone, attachmentBlobPath, attachmentPayload, beginAttachment, cancelReservation,
  getAttachment, removeAttachment, unlinkRemoteAttachment, writeAttachmentChunk, type AttachmentProgress,
} from '@/lib/server/hub/attachments';
import { FS_UPLOAD_CHUNK_BYTES } from '@/lib/fsUpload';
import type { AttachmentUploadResponse } from '@/lib/types/api';
import { previewMimeFor } from '@/lib/server/hub/attachmentNames';

// GET    /api/sessions/[id]/attachments/[attId]  → download it
// POST   …  { name, size, mime }                 → begin (or go on with) its upload
// PUT    …?offset=<n>   raw bytes                → one chunk; the last answers the attachment
// DELETE /api/sessions/[id]/attachments/[attId]  → forget the attachment, or
//        call off its upload (the id a reservation answered)
//
// The download serves the HUB copy when there is one: "download what I sent"
// then works with the VPS unreachable, and costs no ssh round-trip. A bigger
// file (HUB_COPY_MAX_BYTES) lives on the VPS only: it is streamed from there.

export async function GET(req: Request, { params }: { params: Promise<{ id: string; attId: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id, attId } = await params;

  const att = getAttachment(id, attId);
  if (!att) return Response.json({ error: 'attachment not found' }, { status: 404 });
  const blob = attachmentBlobPath(att);
  const bytes = blob ? await fs.readFile(blob).catch(() => null) : null;
  if (!bytes) {
    const [sess] = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions).where(eq(agentSessions.id, id)).all();
    if (!sess) return Response.json({ error: 'session not found' }, { status: 404 });
    const at = new URLSearchParams({ root: path.posix.dirname(att.remotePath), path: path.posix.basename(att.remotePath),
      [new URL(req.url).searchParams.get('inline') === '1' ? 'inline' : 'raw']: '1' });
    return new Response(null, { status: 302,
      headers: { location: `/api/vps/${encodeURIComponent(sess.vpsId)}/fs/file?${at}`, 'cache-control': 'no-store' } });
  }

  // `?inline=1` → render in a browser tab (images, PDF, audio, video, text).
  // Anything the preview table doesn't know falls back to a download rather
  // than erroring: the user asked to see the file, and a download is a strictly
  // better answer than a 400.
  const wantsInline = new URL(req.url).searchParams.get('inline') === '1';
  const previewMime = wantsInline ? previewMimeFor(att.name) : null;

  // The name already went through sanitizeAttachmentName at upload (single
  // segment, no control characters); dropping `"` closes the header-injection
  // hole, and filename* carries the unicode form.
  const safe = att.name.replace(/"/g, '');
  const disposition = previewMime ? 'inline' : 'attachment';

  return new Response(new Uint8Array(bytes), {
    headers: {
      // NEVER the browser-declared mime — that value is attacker-controlled.
      // Either a type from the extension-keyed preview allow-list, or an
      // opaque download. cf. attachmentNames.ts § PREVIEW_MIME.
      'content-type': previewMime ?? 'application/octet-stream',
      'content-disposition': `${disposition}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(att.name)}`,
      'content-length': String(bytes.length),
      // Stops a text/plain preview from being sniffed into HTML.
      'x-content-type-options': 'nosniff',
      // THE control that makes inline rendering of user bytes safe: `sandbox`
      // with no `allow-scripts` puts the response in a unique opaque origin
      // with scripting disabled, so an SVG carrying <script> is inert and
      // nothing served here can touch Charon's origin or its session cookie.
      'content-security-policy': 'sandbox; default-src \'none\'; img-src data: blob: \'self\'; media-src \'self\'; style-src \'unsafe-inline\'',
      'cache-control': 'private, max-age=300',
    },
  });
}

const answer = (p: AttachmentProgress): Response => Response.json(
  (p.attachment ? { attachment: attachmentPayload(p.attachment) } : { received: p.received }) satisfies AttachmentUploadResponse);

/** 410: begin again. 409: ask again in a moment. Else: why it failed. */
function failed(e: unknown): Response {
  const status = e instanceof UploadGone ? 410 : e instanceof UploadBusy ? 409 : 400;
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status });
}

function target(id: string) {
  const [sess] = db.select().from(agentSessions).where(eq(agentSessions.id, id)).all();
  const [v] = sess ? db.select().from(vpsTable).where(eq(vpsTable.id, sess.vpsId)).all() : [];
  return sess && v ? { sess, v } : null;
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string; attId: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id, attId } = await params;
  const body = await req.json().catch(() => null);
  if (!/^[0-9a-f-]{36}$/.test(attId) || typeof body?.name !== 'string' || !Number.isSafeInteger(body?.size)) {
    return Response.json({ error: 'invalid upload' }, { status: 400 });
  }
  const t = target(id);
  if (!t) return Response.json({ error: 'session not found' }, { status: 404 });
  try {
    return answer(await beginAttachment(t.sess, t.v, { id: attId, name: body.name },
      { size: body.size, mime: typeof body.mime === 'string' ? body.mime.slice(0, 255) : '' }));
  } catch (e) { return failed(e); }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string; attId: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id, attId } = await params;
  const offset = Number(new URL(req.url).searchParams.get('offset') ?? NaN);
  if (!Number.isSafeInteger(offset) || offset < 0) return Response.json({ error: 'invalid offset' }, { status: 400 });
  const t = target(id);
  if (!t) return Response.json({ error: 'session not found' }, { status: 404 });
  // Refused on the declared length BEFORE buffering the body.
  if (Number(req.headers.get('content-length') ?? 0) > FS_UPLOAD_CHUNK_BYTES) {
    return Response.json({ error: 'chunk too large' }, { status: 413 });
  }
  const bytes = Buffer.from(await req.arrayBuffer());
  if (!bytes.length || bytes.length > FS_UPLOAD_CHUNK_BYTES) return Response.json({ error: 'invalid chunk' }, { status: 413 });
  try {
    return answer(await writeAttachmentChunk(t.sess, t.v, attId, offset, bytes));
  } catch (e) { return failed(e); }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string; attId: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id, attId } = await params;

  const att = getAttachment(id, attId);
  if (!att) {
    if (cancelReservation(id, attId)) return Response.json({ ok: true });
    return Response.json({ error: 'attachment not found' }, { status: 404 });
  }

  try {
    await removeAttachment(id, attId);
    // Remote unlink is best-effort and deliberately NOT awaited into the
    // verdict: an unreachable VPS must not block the user from clearing an
    // entry from their own list. The file stays in the user's visible
    // `.charon/uploads/` directory if it fails.
    const [sess] = db.select().from(agentSessions).where(eq(agentSessions.id, id)).all();
    if (sess) {
      const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, sess.vpsId)).all();
      if (v) void unlinkRemoteAttachment(v, att.remotePath);
    }
    return Response.json({ ok: true });
  } catch (e: any) {
    // eslint-disable-next-line no-console
    console.error(`[api/sessions/${id}/attachments/${attId} DELETE] failed:`, e?.stack ?? e);
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}
