import { beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// §14.133: the history editor rewrote the native transcript; the same changes
// must land on the RIGHT chat rows. A wrong match deletes a message the model
// still reads, or leaves one it no longer does.
process.env.DATABASE_URL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'charon-history-edit-')), 'test.db');
vi.mock('server-only', () => ({}));

let db: any, schema: any, edit: typeof import('@/lib/server/hub/historyEdit');
const sid = 'edit-session';
const rows = () => db.select().from(schema.sessionMessages).all()
  .filter((r: any) => r.sessionId === sid).sort((a: any, b: any) => a.id - b.id);

beforeAll(async () => {
  schema = await import('@/lib/db'); db = schema.db;
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(schema.vpsFolders).values({ id: 'default', name: 'default', position: 0 }).onConflictDoNothing().run();
  db.insert(schema.vps).values({ id: 'edit-vps', name: 'test', ip: '127.0.0.1', sshUser: 'root' }).run();
  db.insert(schema.agentSessions).values({ id: sid, vpsId: 'edit-vps', cwd: '/tmp', kind: 'claude',
    status: 'sleeping', nativeSessionId: 'n', providerConfig: '{}' }).run();
  db.insert(schema.sessionMessages).values([
    { sessionId: sid, role: 'user', content: 'Done.', tsMs: 1_000 },
    { sessionId: sid, role: 'assistant', content: 'first part\nsecond part', cliUuid: 'uuid-a', tsMs: 2_000 },
    { sessionId: sid, role: 'event', content: JSON.stringify({ type: 'thinking', text: 'pondering' }), tsMs: 2_500 },
    { sessionId: sid, role: 'tool_use', content: JSON.stringify({ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }), tsMs: 3_000 },
    { sessionId: sid, role: 'tool_result', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'toolu_1', content: 'out' }), tsMs: 3_100 },
    { sessionId: sid, role: 'edit_snapshot', content: '{}', snapshotToolUseId: 'toolu_1', tsMs: 3_100 },
    { sessionId: sid, role: 'user', content: 'Done.', tsMs: 900_000 },
    { sessionId: sid, role: 'assistant', content: 'keep me', tsMs: 901_000 },
  ]).run();
  edit = await import('@/lib/server/hub/historyEdit');
});

describe('history edit → chat rows', () => {
  it('edits, cuts and deletes the matching rows only', () => {
    const r = edit.applyHistoryChangesToRows(sid, [
      // Same text twice: the one nearest in time is meant.
      { op: 'edit', role: 'user', old: 'Done.', old_sha: '', new: 'Changed.', ts: 899_000 },
      // One native block of a row the hub flushed from two.
      { op: 'delete', role: 'assistant', old: 'second part', old_sha: '', ts: 2_000 },
      { op: 'delete', role: 'thinking', old: 'pondering', old_sha: '', ts: 2_500 },
      { op: 'delete', role: 'tool', old: '', old_sha: '', ts: 3_000, tool_id: 'toolu_1' },
      { op: 'edit', role: 'assistant', old: 'nowhere', old_sha: '', new: 'x', ts: 5_000 },
    ], 42);
    expect(r).toEqual({ updated: 2, deleted: 4, unmatched: 1 });
    const left = rows().map((x: any) => [x.role, x.content, x.editedAt]);
    expect(left).toEqual([
      ['user', 'Done.', null],
      ['assistant', 'first part', 42],
      ['user', 'Changed.', 42],
      ['assistant', 'keep me', null],
    ]);
  });
});
