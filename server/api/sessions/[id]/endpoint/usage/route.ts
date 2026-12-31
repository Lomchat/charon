import { eq } from 'drizzle-orm';
import { db, agentSessions } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { connectionConfig, endpointKeyId } from '@/lib/server/customEndpoints';
import { openCodeGoUsage } from '@/lib/server/opencodeUsage';

/** The limits of the session's custom endpoint; null = it publishes none.
 *  `keyId` = whose they are (shared with its account's button). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession(); if (auth instanceof Response) return auth;
  const { id } = await params;
  const row = db.select({ config: agentSessions.providerConfig }).from(agentSessions).where(eq(agentSessions.id, id)).get();
  if (!row) return Response.json({ error: 'Session not found.' }, { status: 404 });
  const endpoint = connectionConfig(row.config).customEndpoint;
  const force = new URL(req.url).searchParams.get('force') === '1';
  return Response.json({ keyId: endpoint ? endpointKeyId(endpoint) ?? null : null, usage: await openCodeGoUsage(endpoint, force) });
}
