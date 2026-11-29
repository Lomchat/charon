import { requireApiSession } from '@/lib/server/session';
import { getAntigravityModels } from '@/lib/server/hub/antigravityModels';

// GET /api/antigravity/models?vpsId=<id>
//
// The signed-in Google account's agy catalog (hub-wide; `vpsId` only prefers
// which box answers a refresh). Always 200 with a graceful `{ ok:false }` so
// the picker keeps its last-known list.
export async function GET(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return Response.json(await getAntigravityModels(new URL(req.url).searchParams.get('vpsId')));
}
