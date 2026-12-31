import { eq } from 'drizzle-orm';
import { db, customEndpoints } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { parseEndpoint, publicEndpoint, savedEndpoint, saveEndpoint } from '@/lib/server/customEndpoints';
import { withEndpointChecks } from '@/lib/server/endpointProbe';
import { enrichEndpoint } from '@/lib/server/opencodeModels';
import { emitAccountsChanged } from '@/lib/server/accounts/engine';

export async function GET() {
  const auth = await requireApiSession(); if (auth instanceof Response) return auth;
  return Response.json({ endpoints: await Promise.all(db.select().from(customEndpoints).all().map(async (r) => publicEndpoint(await enrichEndpoint({ ...JSON.parse(r.config), id: r.id })))) });
}
export async function POST(req: Request) {
  const auth = await requireApiSession(); if (auth instanceof Response) return auth;
  try {
    const body = await req.json();
    const previous = body.id ? savedEndpoint(body.id) : undefined;
    const endpoint = await enrichEndpoint(withEndpointChecks(parseEndpoint(body.endpoint, previous), String(body.vpsId || '')));
    const saved = saveEndpoint(endpoint, body.id);
    emitAccountsChanged(); // an OpenCode Go one is an account too
    return Response.json({ endpoint: saved });
  } catch (e) { return Response.json({ error: e instanceof Error ? e.message : 'Could not save endpoint.' }, { status: 400 }); }
}
export async function DELETE(req: Request) {
  const auth = await requireApiSession(); if (auth instanceof Response) return auth;
  const { id } = await req.json();
  if (typeof id !== 'string') return Response.json({ error: 'Endpoint ID required.' }, { status: 400 });
  db.delete(customEndpoints).where(eq(customEndpoints.id, id)).run();
  emitAccountsChanged();
  return Response.json({ ok: true });
}
