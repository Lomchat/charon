import { beforeAll, describe, expect, it, vi } from 'vitest';

// Settings › Storage: long tool outputs of sessions idle for 30 days lose their
// middle FOR GOOD. What must never happen: a session in use, a message, a short
// output or a file diff touched, or anything at all while the switch is off.

vi.mock('server-only', () => ({}));

const DAY = 86_400_000;
const NOW = Date.now();
const LONG = `HEAD${'x'.repeat(20_000)}TAIL`;

let db: any;
let schema: any;
let trim: typeof import('@/lib/server/hub/toolOutputTrim');
let setSetting: (k: any, v: string) => void;

const contents = () => Object.fromEntries(db.select().from(schema.sessionMessages).all()
  .map((r: any) => [`${r.sessionId}:${r.role}:${JSON.parse(r.content).id ?? ''}`, r.content]));

beforeAll(async () => {
  const dbMod = await import('@/lib/db');
  db = dbMod.db;
  schema = dbMod;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: 'v', name: 'v', ip: '127.0.0.1', sshUser: 'root' }).run();
  const old = Math.floor((NOW - 90 * DAY) / 1000);
  const session = (id: string, extra = {}) => db.insert(schema.agentSessions)
    .values({ id, vpsId: 'v', cwd: '/tmp', status: 'sleeping', createdAt: old, ...extra }).run();
  session('idle');
  session('recent');
  session('reread', { lastViewedMs: NOW - 2 * DAY });
  session('running', { status: 'thinking' });
  const add = (sessionId: string, role: string, value: object, ageDays: number) => db.insert(schema.sessionMessages)
    .values({ sessionId, role, content: JSON.stringify(value), tsMs: NOW - ageDays * DAY }).run();
  for (const id of ['idle', 'recent', 'reread', 'running']) {
    add(id, 'tool_result', { id: 'long', tool_use_id: 't1', content: LONG, is_error: true }, 60);
    add(id, 'tool_result', { id: 'short', tool_use_id: 't2', content: 'ok' }, 60);
    add(id, 'assistant', { id: 'a', text: LONG }, 60);
    add(id, 'edit_snapshot', { id: 'e', phase: 'after', file_path: '/a', content: LONG }, 60);
  }
  add('recent', 'user', { id: 'u' }, 3);
  ({ setSetting } = await import('@/lib/server/hub/settings'));
  trim = await import('@/lib/server/hub/toolOutputTrim');
});

describe('old tool outputs', () => {
  it('trims only long outputs of idle sessions, once, and only when switched on', async () => {
    const before = contents();
    expect(await trim.trimOldToolOutputs(NOW)).toEqual({ rows: 0, chars: 0 });
    expect(contents()).toEqual(before);

    setSetting(trim.TRIM_TOOL_OUTPUTS_SETTING, 'true');
    expect((await trim.trimOldToolOutputs(NOW)).rows).toBe(1);
    const after = contents();
    const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
    expect(changed).toEqual(['idle:tool_result:long']);
    const kept = JSON.parse(after['idle:tool_result:long']);
    expect(kept).toMatchObject({ tool_use_id: 't1', is_error: true });
    expect(kept.content.startsWith('HEADxxx')).toBe(true);
    expect(kept.content.endsWith('xxxTAIL')).toBe(true);
    expect(kept.content).toContain('characters deleted');
    expect((await trim.trimOldToolOutputs(NOW)).rows).toBe(0);
  });
});
