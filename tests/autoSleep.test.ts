import { describe, expect, it } from 'vitest';
import { autoSleepBlocker, scheduledTaskStillFires, type AutoSleepFacts } from '@/lib/autoSleep';

// §14.137: auto-sleep stops a session's processes. Putting one to sleep while
// it still has work (a background task, a cron the CLI would fire, a card
// waiting on the user, unread input) loses that work — the one failure that
// matters here.
const NOW = Date.UTC(2026, 11, 10, 12);
const IDLE = 48 * 3_600_000;
const idle: AutoSleepFacts = {
  status: 'active', unreadStop: false, exempt: false, lastTouchMs: NOW - IDLE - 1,
  pendingBlocking: 0, unreadInputs: false, scheduledTasks: 0, scheduledResume: false,
  onScreen: false, backgroundWork: () => false,
};

describe('autoSleepBlocker', () => {
  it('lets an idle session doze, an unread finish included', () => {
    expect(autoSleepBlocker(idle, NOW, IDLE)).toBeNull();
    expect(autoSleepBlocker({ ...idle, unreadStop: true }, NOW, IDLE)).toBeNull();
    expect(autoSleepBlocker({ ...idle, status: 'failed' }, NOW, IDLE)).toBeNull();
  });

  it('never stops a session with work, a user, or an unread failure', () => {
    const awake: Array<[Partial<AutoSleepFacts>, string]> = [
      [{ lastTouchMs: NOW - IDLE + 60_000 }, 'recent'],
      [{ status: 'thinking' }, 'status'],
      [{ status: 'background' }, 'status'],
      [{ status: 'starting' }, 'status'],
      [{ status: 'sleeping' }, 'status'],
      [{ status: 'failed', unreadStop: true }, 'status'],
      [{ exempt: true }, 'exempt'],
      [{ onScreen: true }, 'on-screen'],
      [{ pendingBlocking: 1 }, 'gate'],
      [{ unreadInputs: true }, 'inputs'],
      [{ scheduledTasks: 1 }, 'scheduled'],
      [{ scheduledResume: true }, 'scheduled-resume'],
      [{ backgroundWork: () => true }, 'background'],
    ];
    for (const [patch, reason] of awake) {
      expect(autoSleepBlocker({ ...idle, ...patch }, NOW, IDLE), reason).toBe(reason);
    }
  });

  it('counts only the CLI tasks that would still fire', () => {
    const base = { id: 't', schedule: '0 9 * * *', prompt: 'p', createdAt: NOW - 86_400_000 };
    expect(scheduledTaskStillFires({ ...base, recurring: true, nextFireAt: null }, NOW)).toBe(true);
    expect(scheduledTaskStillFires({ ...base, recurring: true, nextFireAt: null, expiresAt: NOW - 1 }, NOW)).toBe(false);
    expect(scheduledTaskStillFires({ ...base, recurring: false, nextFireAt: NOW + 60_000 }, NOW)).toBe(true);
    expect(scheduledTaskStillFires({ ...base, recurring: false, nextFireAt: NOW - 60_000 }, NOW)).toBe(false);
    expect(scheduledTaskStillFires({ ...base, recurring: false, nextFireAt: null }, NOW)).toBe(false);
  });
});
