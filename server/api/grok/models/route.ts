import { requireApiSession } from '@/lib/server/session';
import { getGrokModels } from '@/lib/server/hub/grokModels';

// GET /api/grok/models?vpsId=<id>
//
// The signed-in account's Grok Build catalog (hub-wide; `vpsId` only prefers
// which box answers a refresh). Always 200 with a graceful `{ ok:false }` so
// the picker keeps its last-known list.
export async function GET(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return Response.json(await getGrokModels(new URL(req.url).searchParams.get('vpsId')));
}
