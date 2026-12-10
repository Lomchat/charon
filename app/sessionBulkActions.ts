import { isDozing } from '@/lib/autoSleep';

export type SessionLifecycleLike = {
  status: string;
  liveStatus?: string | null;
  autoSleptAt?: number | null;
};

const SLEEPABLE = new Set(['active', 'thinking', 'starting', 'failed', 'background']);
const RESUMABLE = new Set(['sleeping', 'error']);

export function sessionLifecycleStatus(session: SessionLifecycleLike): string {
  return session.liveStatus ?? session.status;
}

/** A dozing session (auto-slept, §14.137) can still be paused BY HAND: it
 *  then leaves the normal view for the moon's. */
export function canSleepSession(session: SessionLifecycleLike): boolean {
  return SLEEPABLE.has(sessionLifecycleStatus(session)) || isDozing(session);
}

export function canResumeSession(session: SessionLifecycleLike): boolean {
  return RESUMABLE.has(sessionLifecycleStatus(session));
}
