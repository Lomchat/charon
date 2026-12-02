'use client';
// The Memory tab's notification dot: which of a session's writes to Claude's
// auto-memory this browser has already shown. Browser-local like a tab's
// focus (§14.78), kept in localStorage so a reload or a later visit still
// knows what is new.
//
// A memory write is an ordinary edit snapshot (Write/Edit on a note) whose
// path is a Claude memory folder; its SIGNATURE is a hash of the content
// after the write, so a second write to the same note lights the dot again.
// The first time a browser sees a session (no record yet) everything already
// there is the BASELINE: an old session does not light up for writes made
// before anyone here looked at it.
import { useSyncExternalStore } from 'react';
import type { EditSnapshot } from './sessionTypes';

const KEY = 'charon.memorySeen.v1';
const MAX_SESSIONS = 200;
/** Seen before its content was known: whatever it held then. */
const BASELINE = '*';

type SessionSeen = { at: number; files: Record<string, string> };
type Store = Record<string, SessionSeen>;

/** `<config>/projects/<key>/memory/…md`: the CLI's auto-memory layout (a key
 *  is an absolute path, so it starts with `-`). */
const MEMORY_PATH = /\/projects\/-[^/]*\/memory\/(?:[^/]+\/)*[^/]+\.md$/;

export function isMemoryPath(path: string): boolean {
  return MEMORY_PATH.test(path);
}

/** The memory folder a memory path sits in. */
export function memoryDirOf(path: string): string | null {
  const m = /^(.*\/projects\/-[^/]*\/memory)\//.exec(path);
  return m ? m[1] : null;
}

function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** What the note holds after this session's last write, or null while the
 *  snapshot's content has not been fetched. */
export function memoryEditSig(e: EditSnapshot): string | null {
  if (e.before == null && e.after == null) return null;
  return e.after == null ? 'deleted' : `${e.after.length}:${hash(e.after)}`;
}

let cache: Store | null = null;
const subs = new Set<() => void>();

function read(): Store {
  if (cache) return cache;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    const parsed = raw ? JSON.parse(raw) : {};
    cache = parsed && typeof parsed === 'object' ? parsed as Store : {};
  } catch { cache = {}; }
  return cache;
}

function write(next: Store): void {
  const ids = Object.keys(next);
  if (ids.length > MAX_SESSIONS) {
    ids.sort((a, b) => next[a].at - next[b].at);
    for (const id of ids.slice(0, ids.length - MAX_SESSIONS)) delete next[id];
  }
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: memory only */ }
  for (const fn of subs) fn();
}

if (typeof window !== 'undefined') {
  // Another tab of this browser saw them: so did this one.
  window.addEventListener('storage', (ev) => {
    if (ev.key !== KEY) return;
    cache = null;
    for (const fn of subs) fn();
  });
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

/** This browser's record for a session; undefined = never seen here. */
export function useMemorySeen(sessionId: string | null): SessionSeen | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? read()[sessionId] : undefined),
    () => undefined,
  );
}

/** The session's memory writes not shown yet (the record is the baseline). */
export function unseenMemoryEdits(seen: SessionSeen | undefined, edits: readonly EditSnapshot[]): EditSnapshot[] {
  if (!seen) return [];
  return edits.filter((e) => {
    const was = seen.files[e.filePath];
    if (was === undefined) return true;
    if (was === BASELINE) return false;
    const now = memoryEditSig(e);
    return now != null && now !== was;
  });
}

/** First sight: everything there is the baseline. Later: a baseline entry
 *  whose content arrived takes its real signature, silently. */
export function reconcileMemorySeen(sessionId: string, edits: readonly EditSnapshot[]): void {
  const store = read();
  const cur = store[sessionId];
  if (!cur) {
    const files: Record<string, string> = {};
    for (const e of edits) files[e.filePath] = memoryEditSig(e) ?? BASELINE;
    write({ ...store, [sessionId]: { at: Date.now(), files } });
    return;
  }
  let changed = false;
  const files = { ...cur.files };
  for (const e of edits) {
    if (files[e.filePath] !== BASELINE) continue;
    const sig = memoryEditSig(e);
    if (sig) { files[e.filePath] = sig; changed = true; }
  }
  if (changed) write({ ...store, [sessionId]: { at: cur.at, files } });
}

/** The Memory tab is on screen: these writes are seen. */
export function markMemorySeen(sessionId: string, edits: readonly EditSnapshot[]): void {
  const store = read();
  const cur = store[sessionId] ?? { at: Date.now(), files: {} };
  const files = { ...cur.files };
  let changed = !store[sessionId];
  for (const e of edits) {
    const sig = memoryEditSig(e) ?? BASELINE;
    if (files[e.filePath] !== sig) { files[e.filePath] = sig; changed = true; }
  }
  if (changed) write({ ...store, [sessionId]: { at: Date.now(), files } });
}
