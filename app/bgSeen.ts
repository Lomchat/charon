'use client';
// Which failed background tasks this browser has already shown. A failure is
// "to check" until it is opened (or all are marked seen). Browser-local, like
// the Memory tab's dot (`memorySeen.ts`).
import { useSyncExternalStore } from 'react';

const KEY = 'charon.bgSeen.v1';
const MAX_SESSIONS = 100;
const MAX_IDS = 200;
/** Never opened here: only what failed lately is news. */
const FIRST_SIGHT_MS = 3_600_000;
const NEWS_MS = 6 * 3_600_000;

type Seen = { at: number; since: number; ids: string[] };
type Store = Record<string, Seen>;

let cache: Store | null = null;
const subs = new Set<() => void>();

function read(): Store {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    cache = parsed && typeof parsed === 'object' ? parsed as Store : {};
  } catch { cache = {}; }
  return cache;
}

function write(sessionId: string, seen: Seen): void {
  const all = Object.entries({ ...read(), [sessionId]: seen }).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SESSIONS);
  cache = Object.fromEntries(all);
  try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch { /* private mode: memory only */ }
  for (const fn of subs) fn();
}

if (typeof window !== 'undefined') window.addEventListener('storage', (ev) => {
  if (ev.key !== KEY) return;
  cache = null;
  for (const fn of subs) fn();
});

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

export function useBgSeen(sessionId: string): Seen | undefined {
  return useSyncExternalStore(subscribe, () => read()[sessionId], () => undefined);
}

export function isUnseenFailure(seen: Seen | undefined, id: string, endMs: number, nowMs: number): boolean {
  return endMs >= Math.max(nowMs - NEWS_MS, seen?.since ?? nowMs - FIRST_SIGHT_MS) && !seen?.ids.includes(id);
}

/** Opened: it is seen. */
export function markBgSeen(sessionId: string, id: string): void {
  const now = Date.now(), cur = read()[sessionId];
  if (cur?.ids.includes(id)) return;
  write(sessionId, { at: now, since: cur?.since ?? now - FIRST_SIGHT_MS, ids: [id, ...(cur?.ids ?? [])].slice(0, MAX_IDS) });
}

export function markAllBgSeen(sessionId: string): void {
  write(sessionId, { at: Date.now(), since: Date.now(), ids: [] });
}
