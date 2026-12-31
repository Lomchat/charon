import { requireApiSession } from '@/lib/server/session';
import { addOpenCodeAccount, endpointAccountUsage, removeOpenCodeAccount, updateOpenCodeAccount } from '@/lib/server/opencodeAccounts';

// OpenCode Go accounts (lib/server/opencodeAccounts.ts). Never a key in an answer.

async function answer(run: () => unknown): Promise<Response> {
  const auth = await requireApiSession(); if (auth instanceof Response) return auth;
  try { return Response.json(await run() ?? { ok: true }); }
  catch (e) { return Response.json({ error: e instanceof Error ? e.message : 'Request failed.' }, { status: 400 }); }
}
const need = (id: unknown): string => {
  if (typeof id !== 'string' || !id) throw new Error('Account required.');
  return id;
};

/** Its limits (`?id=…&force=1`). */
export async function GET(req: Request) {
  const query = new URL(req.url).searchParams;
  return answer(() => endpointAccountUsage(need(query.get('id')), query.get('force') === '1'));
}
export async function POST(req: Request) {
  return answer(async () => {
    const body = await req.json();
    if (typeof body.token !== 'string' || !body.token.trim()) throw new Error('Paste your OpenCode Go key.');
    await addOpenCodeAccount(String(body.name ?? ''), body.token);
  });
}
export async function PATCH(req: Request) {
  return answer(async () => {
    const body = await req.json();
    updateOpenCodeAccount(need(body.id), {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.alwaysShow === 'boolean' ? { alwaysShow: body.alwaysShow } : {}),
    });
  });
}
export async function DELETE(req: Request) {
  return answer(async () => { removeOpenCodeAccount(need((await req.json()).id)); });
}
