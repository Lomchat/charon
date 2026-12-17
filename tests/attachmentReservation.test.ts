import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// §14.73: the composer writes a file's path before its bytes travel, and every
// session of a folder shares `.charon/uploads/`. A name handed out twice
// replaces another conversation's file, silently.
process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-attachments-')), 'test.db');
vi.mock('server-only', () => ({}));
const ssh = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true, stderr: '' })));
vi.mock('@/lib/server/hub/sshExec', () => ({ sshExec: ssh, shQuote: (v: string) => `'${v}'` }));
/** The VPS end of the channel: files land whole, never over an existing one. */
const box = vi.hoisted(() => ({ files: new Map<string, string>(), live: new Map<string, any>(), onCommit: () => {} }));
vi.mock('@/lib/server/hub/fsUpload', () => ({
  beginUpload: async (_v: any, s: { root: string; path: string; size: number }) => {
    const at = `${s.root}/${s.path}`;
    if (box.files.has(at)) return { ok: false, reason: 'exists', error: 'exists' };
    const uploadId = `up${box.live.size}`; box.live.set(uploadId, { at, size: s.size, got: '' });
    return { ok: true, uploadId };
  },
  writeUploadChunk: async (_v: string, id: string, offset: number, bytes: Buffer) => {
    const u = box.live.get(id);
    if (!u) return { ok: false, reason: 'gone', error: 'gone' };
    if (offset !== u.got.length) return { ok: false, reason: 'error', error: 'offset', received: u.got.length };
    u.got += bytes.toString();
    if (u.got.length < u.size) return { ok: true, received: u.got.length };
    box.live.delete(id); box.files.set(u.at, u.got); box.onCommit();
    return { ok: true, done: true, received: u.size };
  },
  uploadReceived: (_v: string, id: string) => box.live.get(id)?.got.length ?? null,
  cancelUpload: (_v: string, id: string) => box.live.delete(id),
}));
const onDisk = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  listAgentClients: () => [{ vps: { id: 'v' }, status: 'connected',
    call: async () => ({ ok: true, entries: onDisk.names.map((name) => ({ name })) }) }],
}));

let hub: typeof import('@/lib/server/hub/attachments');
let schema: any, one: any, two: any, vps: any;
const names = (r: any[]) => r.map((f) => f.name ?? f.error);
const png = { name: 'image.png', size: 6 };
/** Sends `text` in chunks of 3, as the browser does. */
async function send(session: any, file: { id: string; name: string }, text = 'pixels') {
  let at: any = await hub.beginAttachment(session, vps, file, { size: text.length, mime: '' });
  while (!at.attachment) at = await hub.writeAttachmentChunk(session, vps, file.id, at.received, Buffer.from(text.slice(at.received, at.received + 3)));
  return at.attachment;
}

beforeAll(async () => {
  schema = await import('@/lib/db');
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(schema.db, { migrationsFolder: './drizzle' });
  schema.db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  schema.db.insert(schema.vps).values({ id: 'v', name: 'test', ip: '127.0.0.1', sshUser: 'root', agentVersion: '9.0.0' }).run();
  schema.db.insert(schema.agentSessions).values([
    { id: 's1', vpsId: 'v', cwd: '/srv/app', status: 'active' },
    { id: 's2', vpsId: 'v', cwd: '/srv/app/', status: 'active' },
  ]).run();
  [one, two] = schema.db.select().from(schema.agentSessions).all();
  vps = schema.db.select().from(schema.vps).all()[0];
  hub = await import('@/lib/server/hub/attachments');
});

beforeEach(() => { ssh.mockClear(); onDisk.names = []; box.onCommit = () => {}; });

describe('attachment names', () => {
  it('are never handed out twice in a folder: sessions, live uploads and the disk count', async () => {
    onDisk.names = ['image-3.png'];
    const [a, b] = await Promise.all([hub.reserveAttachments(one, vps, [png, png]), hub.reserveAttachments(two, vps, [png])]);
    expect([...names(a), ...names(b)].sort()).toEqual(['image-2.png', 'image-4.png', 'image.png']);
    const first = a[0] as any;
    expect(await send(one, first)).toMatchObject({ id: first.id, remotePath: first.remotePath });
    // Landed, reservation gone: the other session still may not take it.
    onDisk.names = [];
    expect(names(await hub.reserveAttachments(two, vps, [png]))).not.toContain(first.name);
  });

  it('a path already written survives a hub restart, or is refused — never moved', async () => {
    const row = await send(one, { id: '11111111-1111-4111-8111-111111111111', name: 'plan.pdf' });
    expect(row.remotePath).toBe('/srv/app/.charon/uploads/plan.pdf');
    await expect(send(two, { id: '22222222-2222-4222-8222-222222222222', name: 'plan.pdf' })).rejects.toThrow(/taken/);
    await expect(send(two, { id: '33333333-3333-4333-8333-333333333333', name: '../../etc/passwd' })).rejects.toThrow();
  });
});

describe('an upload in chunks', () => {
  it('goes on where it stood, and a lost last answer is answered again', async () => {
    const [r] = await hub.reserveAttachments(one, vps, [png]) as any[];
    await hub.beginAttachment(one, vps, r, { size: 6, mime: '' });
    await hub.writeAttachmentChunk(one, vps, r.id, 0, Buffer.from('pix'));
    expect(await hub.beginAttachment(one, vps, r, { size: 6, mime: '' })).toEqual({ received: 3 });
    const row = (await hub.writeAttachmentChunk(one, vps, r.id, 3, Buffer.from('els'))).attachment!;
    expect((await hub.writeAttachmentChunk(one, vps, r.id, 3, Buffer.from('els'))).attachment).toEqual(row);
    expect(box.files.get(r.remotePath)).toBe('pixels');
    expect(fs.readFileSync(hub.attachmentBlobPath(row)!, 'utf8')).toBe('pixels');
  });

  it('called off, leaves nothing behind — even while the VPS commits it', async () => {
    const [r, s] = await hub.reserveAttachments(one, vps, [png, png]) as any[];
    await hub.beginAttachment(one, vps, r, { size: 6, mime: '' });
    await hub.writeAttachmentChunk(one, vps, r.id, 0, Buffer.from('pix'));
    hub.cancelReservation('s1', r.id);
    await expect(hub.writeAttachmentChunk(one, vps, r.id, 3, Buffer.from('els'))).rejects.toThrow(hub.UploadGone);
    expect(box.files.has(r.remotePath)).toBe(false);

    box.onCommit = () => { hub.cancelReservation('s1', s.id); };
    await expect(send(one, s)).rejects.toThrow('cancelled');
    expect(hub.getAttachment('s1', s.id)).toBeNull();
    expect(ssh.mock.calls.at(-1)![1]).toBe(`rm -f '${s.remotePath}'`);
  });
});
