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
const onDisk = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('@/lib/server/agent/AgentClientPool', () => ({
  listAgentClients: () => [{ vps: { id: 'v' }, status: 'connected',
    call: async () => ({ ok: true, entries: onDisk.names.map((name) => ({ name })) }) }],
}));

let hub: typeof import('@/lib/server/hub/attachments');
let schema: any, one: any, two: any, vps: any;
const bytes = Buffer.from('png');
const names = (r: any[]) => r.map((f) => f.name ?? f.error);

beforeAll(async () => {
  schema = await import('@/lib/db');
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(schema.db, { migrationsFolder: './drizzle' });
  schema.db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  schema.db.insert(schema.vps).values({ id: 'v', name: 'test', ip: '127.0.0.1', sshUser: 'root' }).run();
  schema.db.insert(schema.agentSessions).values([
    { id: 's1', vpsId: 'v', cwd: '/srv/app', status: 'active' },
    { id: 's2', vpsId: 'v', cwd: '/srv/app/', status: 'active' },
  ]).run();
  [one, two] = schema.db.select().from(schema.agentSessions).all();
  vps = schema.db.select().from(schema.vps).all()[0];
  hub = await import('@/lib/server/hub/attachments');
});

beforeEach(() => { ssh.mockClear(); onDisk.names = []; });

describe('attachment names', () => {
  it('are never handed out twice in a folder: sessions, live uploads and the disk count', async () => {
    onDisk.names = ['image-3.png'];
    const png = { name: 'image.png', size: 3 };
    const [a, b] = await Promise.all([hub.reserveAttachments(one, vps, [png, png]), hub.reserveAttachments(two, vps, [png])]);
    expect([...names(a), ...names(b)].sort()).toEqual(['image-2.png', 'image-4.png', 'image.png']);

    const first = a[0] as any;
    const row = await hub.createAttachment(one, vps, { name: 'image.png', mime: '', bytes }, first);
    expect(row).toMatchObject({ id: first.id, remotePath: first.remotePath });
    // Landed, reservation gone: the other session still may not take it.
    onDisk.names = [];
    expect(names(await hub.reserveAttachments(two, vps, [png]))).not.toContain(first.name);
    // The same POST retried answers the file that landed, with no second push.
    ssh.mockClear();
    expect((await hub.createAttachment(one, vps, { name: 'image.png', mime: '', bytes }, first)).id).toBe(first.id);
    expect(ssh).not.toHaveBeenCalled();
  });

  it('a path already written survives a hub restart, or is refused — never moved', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const row = await hub.createAttachment(one, vps, { name: 'x', mime: '', bytes }, { id, name: 'plan.pdf' });
    expect(row.remotePath).toBe('/srv/app/.charon/uploads/plan.pdf');
    await expect(hub.createAttachment(two, vps, { name: 'x', mime: '', bytes },
      { id: '22222222-2222-4222-8222-222222222222', name: 'plan.pdf' })).rejects.toThrow(/taken/);
    await expect(hub.createAttachment(two, vps, { name: 'x', mime: '', bytes },
      { id: '33333333-3333-4333-8333-333333333333', name: '../../etc/passwd' })).rejects.toThrow();
  });

  it('an upload called off while it crosses leaves nothing behind', async () => {
    const [r] = await hub.reserveAttachments(one, vps, [{ name: 'oops.png', size: 3 }]) as any[];
    ssh.mockImplementationOnce(async () => { hub.cancelReservation('s1', r.id); return { ok: true }; });
    await expect(hub.createAttachment(one, vps, { name: 'oops.png', mime: '', bytes }, r)).rejects.toThrow('cancelled');
    expect(hub.getAttachment('s1', r.id)).toBeNull();
    expect(ssh.mock.calls.at(-1)![1]).toBe(`rm -f '${r.remotePath}'`);
  });
});
