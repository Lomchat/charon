import { describe, expect, it } from 'vitest';
import { deleteRisk } from '@/app/deleteRisk';

// Data loss (§14.147): what still runs or is still to come must be said, and
// the delete button held; a quiet session must not ask for that.
const NOW = Date.UTC(2026, 11, 29, 12);
const row = (id: string, over: object = {}) => ({ id, status: 'active', liveStatus: 'active', ...over }) as any;
const reminder = (id: string, over: object = {}) => ({
  id, title: id, repeat: null, timezone: 'UTC', nextRunAt: NOW + 60_000, state: 'scheduled', paused: false, ...over,
});

describe('deleteRisk', () => {
  it('is quiet when nothing runs or is to come', () => {
    const all = [
      row('p', { reminders: [reminder('over', { state: 'failed' }), reminder('paused', { paused: true })] }),
      row('idle', { parentSessionId: 'p' }), row('else', { liveStatus: 'thinking', runningBgTasks: 2 }),
    ];
    const r = deleteRisk([all[0]], all, NOW);
    expect(r.grave).toBe(false);
    expect(r.idle.map((s) => s.id)).toEqual(['idle']);
  });

  it('counts the whole subtree, a sub-session at work never twice', () => {
    const all = [
      // The hub's count holds the two sub-sessions at work below it: 1 task is its own.
      row('p', { liveStatus: 'background', runningBgTasks: 3 }),
      row('kid', { parentSessionId: 'p', liveStatus: 'background', runningBgTasks: 1 }),
      row('grandkid', { parentSessionId: 'kid', liveStatus: 'thinking' }),
      row('asleep', { parentSessionId: 'p', liveStatus: 'sleeping', reminders: [reminder('r')] }),
    ];
    const r = deleteRisk([all[0]], all, NOW);
    expect(r.working.map((s) => s.id)).toEqual(['kid', 'grandkid']);
    expect(r.tasks).toBe(1);
    expect(r.scheduled.map((x) => x.id)).toEqual(['r']);
    expect(r.grave).toBe(true);
    // Ticked by hand with its parent, it is still one at work.
    expect(deleteRisk([all[0], all[1]], all, NOW).working.map((s) => s.id)).toEqual(['kid', 'grandkid']);
  });

  it("counts the CLI's own tasks only while it lives", () => {
    const tasks = { asOf: NOW, tasks: [{ id: 't', schedule: '0 9 * * *', recurring: false, prompt: 'x', nextFireAt: NOW + 1000, createdAt: NOW }] };
    expect(deleteRisk([row('a', { scheduledTasks: tasks })], [], NOW).grave).toBe(true);
    expect(deleteRisk([row('a', { scheduledTasks: tasks, liveStatus: 'sleeping' })], [], NOW).grave).toBe(false);
  });
});
