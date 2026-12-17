import { requireApiSession } from '@/lib/server/session';
import { usageStats } from '@/lib/server/usage/service';

// GET /api/usage/stats?have=<rev>: the Usage view's dataset (§14.141), as the
// worker packed it. 204 = the browser's copy is still right.
export async function GET(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  try {
    const { body } = await usageStats(new URL(req.url).searchParams.get('have'));
    if (!body) return new Response(null, { status: 204 });
    return new Response(new Uint8Array(body), { headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' } });
  } catch (e) {
    return Response.json({ error: (e as Error)?.message ?? String(e) }, { status: 500 });
  }
}
