import { eq } from 'drizzle-orm';
import { db, agentSessions, vps as vpsTable } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { reserveAttachments } from '@/lib/server/hub/attachments';
import type { ReserveAttachmentsResponse } from '@/lib/types/api';

// POST /api/sessions/[id]/attachments/reserve  { files: [{ name, size }] }
// The final path of each file, held for it, so the composer writes it at the
// drop and the bytes follow (POST …/attachments with the `reservation` id).
// DELETE …/attachments/<id> gives one up.
const MAX_FILES = 200;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const body = await req.json().catch(() => null);
  const files: unknown = body?.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES
    || files.some((f) => typeof f?.name !== 'string' || typeof f?.size !== 'number')) {
    return Response.json({ error: `expected 1 to ${MAX_FILES} files` }, { status: 400 });
  }
  const [sess] = db.select().from(agentSessions).where(eq(agentSessions.id, id)).all();
  if (!sess) return Response.json({ error: 'session not found' }, { status: 404 });
  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, sess.vpsId)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });
  try {
    return Response.json({ files: await reserveAttachments(sess, v, files) } satisfies ReserveAttachmentsResponse);
  } catch (e: any) {
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}
