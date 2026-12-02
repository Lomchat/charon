import { and, asc, eq, max } from 'drizzle-orm';
import { db, vpsPaths, vps as vpsTable } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { checkSessionPath } from '@/lib/server/hub/sessionPath';

// GET /api/vps-paths
// Lists all paths of all VPS, by vps_id, then their order inside it.
export async function GET() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const rows = db.select().from(vpsPaths)
    .orderBy(asc(vpsPaths.vpsId), asc(vpsPaths.position), asc(vpsPaths.path))
    .all();
  return Response.json(rows);
}

// POST /api/vps-paths
// Body: { vpsId, path, label?, create? }
// `create: true` = the new-session rule (sessionPath.ts): the directory must
// exist or miss only its last component, which is then created; the row keeps
// the path as the VPS resolved it (`~`, `..` and symlinks gone), the form a
// session's cwd takes.
// Idempotent: if (vpsId, path) already exists, we return the existing row.
export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const body = await req.json();
  const vpsId = String(body.vpsId ?? '').trim();
  let path = String(body.path ?? '').trim();
  const label = body.label != null && String(body.label).trim() !== ''
    ? String(body.label).trim() : null;
  if (!vpsId || !path) {
    return Response.json({ error: 'vpsId and path required' }, { status: 400 });
  }
  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, vpsId)).all();
  if (!v) return Response.json({ error: 'unknown vps' }, { status: 404 });
  if (body.create === true) {
    if (path.length > 4096 || path.includes('\0')) return Response.json({ error: 'invalid path' }, { status: 400 });
    const directory = await checkSessionPath(v, path, true);
    if (!directory.ok) return Response.json({ error: directory.error }, { status: 400 });
    path = directory.resolved || path;
  }

  const [existing] = db.select().from(vpsPaths)
    .where(and(eq(vpsPaths.vpsId, vpsId), eq(vpsPaths.path, path)))
    .all();
  if (existing) {
    // Update the label if provided and different
    if (label != null && existing.label !== label) {
      db.update(vpsPaths).set({ label }).where(eq(vpsPaths.id, existing.id)).run();
      const [row] = db.select().from(vpsPaths).where(eq(vpsPaths.id, existing.id)).all();
      return Response.json(row);
    }
    return Response.json(existing);
  }
  // A new path lands LAST in its VPS's order.
  const [last] = db.select({ position: max(vpsPaths.position) }).from(vpsPaths)
    .where(eq(vpsPaths.vpsId, vpsId)).all();
  const [created] = db.insert(vpsPaths)
    .values({ vpsId, path, label, position: last?.position == null ? 0 : last.position + 1 })
    .returning()
    .all();
  return Response.json(created);
}
