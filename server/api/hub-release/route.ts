import { requireApiSession } from '@/lib/server/session';
import { hubRelease, startHubUpdate } from '@/lib/server/hub/hubRelease';

// GET  /api/hub-release — this hub's version and the newer release, if any;
//                         null when it was not set up by the installer.
// POST /api/hub-release — install that release (bin/charon.mjs § update). The
//                         hub restarts; open tabs reload on the new build.
export async function GET() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return Response.json(await hubRelease());
}

export async function POST() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return startHubUpdate()
    ? Response.json({ ok: true })
    : Response.json({ error: 'this Charon was not set up by the installer' }, { status: 409 });
}
