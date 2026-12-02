import { and, eq } from 'drizzle-orm';
import { db, vpsPaths } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';

// POST /api/vps-paths/reorder  { vpsId, ids }
//
// The saved paths' order INSIDE one VPS (DataModal drag-and-drop; the
// new-session wizard lists them in it). The full desired order (§14.80):
// anything it didn't mention keeps its relative place at the end.
// Returns the VPS's rows in their new order.
export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  let vpsId = '';
  let ids: number[] = [];
  try {
    const b = await req.json();
    vpsId = String(b?.vpsId ?? '');
    ids = Array.isArray(b?.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
  } catch { /* validated below */ }
  if (!vpsId || ids.length === 0) {
    return Response.json({ error: 'vpsId and ids are required' }, { status: 400 });
  }

  const rows = db.select().from(vpsPaths).where(eq(vpsPaths.vpsId, vpsId)).all()
    .sort((a, b) => a.position - b.position || (a.label ?? a.path).localeCompare(b.label ?? b.path));
  const rank = new Map(ids.map((id, i) => [id, i]));
  const sorted = [...rows].sort((a, b) =>
    (rank.get(a.id) ?? ids.length + rows.indexOf(a)) - (rank.get(b.id) ?? ids.length + rows.indexOf(b)));
  db.transaction((tx) => {
    sorted.forEach((r, i) => {
      if (r.position !== i) {
        tx.update(vpsPaths).set({ position: i })
          .where(and(eq(vpsPaths.id, r.id), eq(vpsPaths.vpsId, vpsId))).run();
      }
    });
  });
  return Response.json(sorted.map((r, i) => ({ ...r, position: i })));
}
