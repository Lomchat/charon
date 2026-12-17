import { requireApiSession } from '@/lib/server/session';
import { newerHubRelease } from '@/lib/server/hub/hubRelease';

// GET /api/hub-release — the Charon release newer than this hub, and the
//                        command that installs it; null when there is none.
export async function GET() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return Response.json(await newerHubRelease());
}
