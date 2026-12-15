import { requireApiSession } from '@/lib/server/session';
import { attachmentPayload, listAttachments } from '@/lib/server/hub/attachments';

// GET  /api/sessions/[id]/attachments  → list
//
// A file arrives in two steps: POST …/reserve settles its path (the composer
// writes it at the drop), then …/<id> takes its bytes, chunk by chunk.
//
// NO mime/extension filtering, by design. The point of the feature is to hand
// a file to the agent and let IT say whether it can do anything with it —
// Claude's `Read` and Codex's `view_image` both give a far better error message
// than a 415 from us ever could. No size cap either.

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  try {
    return Response.json({ attachments: listAttachments(id).map(attachmentPayload) });
  } catch (e: any) {
    // Same posture as the other read paths: a transient DB failure is a
    // retryable 503, never an unhandled 500 (which would serve an HTML error
    // page into a JSON parse on the client).
    // eslint-disable-next-line no-console
    console.error(`[api/sessions/${id}/attachments GET] failed:`, e?.stack ?? e);
    return Response.json({ error: e?.message ?? String(e) }, { status: 503 });
  }
}
