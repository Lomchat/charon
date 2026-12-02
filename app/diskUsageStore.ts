'use client';
import { useEffect, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import type { FsUsageNode, FsUsageResponse } from '@/lib/types/api';

/**
 * Disk usage answers (`fs_usage`, §14.136), shared by the explorer's menu
 * line and the disk-usage modal: a right-click starts the walk, so the modal
 * a click later opens on an answer already there.
 *
 * Keyed `(vps, tree root, folder)`. An answer is re-asked after a minute (a
 * size is a snapshot; ↻ asks at once), and the previous one stays on screen
 * until the new one lands. Reads never look at the clock: only `loadUsage`
 * does, so a snapshot changes only with a notification.
 *
 * A folder inside one already measured needs no walk to be SHOWN: its node
 * is in the ancestor's tree when that tree kept it (`derivedUsage`). The walk
 * still runs for what only a scan of that folder carries (its largest files,
 * its extensions, the branches the ancestor's answer cut).
 */
const TTL_MS = 60_000;
const MAX_ANSWERS = 24;

type Entry = {
  at: number;
  value: FsUsageResponse | null;
  /** The last good answer, shown while this walk runs. */
  prev: FsUsageResponse | null;
  promise: Promise<FsUsageResponse>;
};
const g = globalThis as unknown as {
  __charonDiskUsage?: Map<string, Entry>;
  __charonDiskUsageSubs?: Set<() => void>;
};
const cache = (g.__charonDiskUsage ??= new Map<string, Entry>());
const subs = (g.__charonDiskUsageSubs ??= new Set<() => void>());

const keyOf = (vpsId: string, root: string, path: string) => `${vpsId}\u0000${root}\u0000${path}`;
const notify = () => { for (const cb of subs) cb(); };

function fresh(e: Entry | undefined): e is Entry {
  return !!e && Date.now() - e.at < TTL_MS;
}

/** Start (or join) the walk of `path` under `root`. */
export function loadUsage(vpsId: string, root: string, path: string, force = false): Promise<FsUsageResponse> {
  const key = keyOf(vpsId, root, path);
  const prev = cache.get(key);
  // A failed walk is asked again at the next open.
  if (!force && fresh(prev) && prev.value?.ok !== false) return prev.promise;
  const entry: Entry = {
    at: Date.now(), value: null, promise: Promise.resolve({ ok: false }),
    prev: prev?.value?.ok ? prev.value : prev?.prev ?? null,
  };
  entry.promise = api.fsUsage(vpsId, root, path)
    .catch((e: unknown): FsUsageResponse => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
    .then((v) => {
      if (cache.get(key) === entry) {
        entry.value = v;
        notify();
      }
      return v;
    });
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_ANSWERS) cache.delete(cache.keys().next().value!);
  notify();
  return entry.promise;
}

/** The answer for exactly this folder (the previous one while re-asked). */
function peekUsage(vpsId: string, root: string, path: string): { value: FsUsageResponse | null; loading: boolean; at: number } | null {
  const e = cache.get(keyOf(vpsId, root, path));
  if (!e) return null;
  return { value: e.value ?? e.prev, loading: e.value === null, at: e.at };
}

/**
 * `path`'s node inside a COMPLETE answer for one of its ancestors — the
 * nearest one that kept it. Null when none did.
 */
export function derivedUsage(vpsId: string, root: string, path: string): FsUsageNode | null {
  if (!path) return null;
  const parts = path.split('/');
  for (let cut = parts.length - 1; cut >= 0; cut--) {
    const e = cache.get(keyOf(vpsId, root, parts.slice(0, cut).join('/')));
    const v = e?.value ?? e?.prev ?? null;
    if (!v?.ok || v.partial || !v.tree) continue;
    let node: FsUsageNode | undefined = v.tree;
    for (const name of parts.slice(cut)) {
      node = node?.c?.find((c) => c.n === name && c.d);
      if (!node) break;
    }
    if (node) return node;
  }
  return null;
}

/** Re-render on any answer landing; the snapshot below is what changed. */
function subscribe(cb: () => void): () => void {
  subs.add(cb);
  return () => { subs.delete(cb); };
}

export type UsageView = {
  /** The walk of this very folder, once answered. */
  answer: FsUsageResponse | null;
  /** Its walk is running — since this epoch ms (null when not). */
  loading: boolean;
  since: number | null;
  /** Its node from an ancestor's answer, to show meanwhile. */
  derived: FsUsageNode | null;
};

const EMPTY: UsageView = { answer: null, loading: false, since: null, derived: null };
const views = new Map<string, UsageView>();

/** A stable object per state, for useSyncExternalStore. */
function viewFor(vpsId: string, root: string, path: string): UsageView {
  const key = keyOf(vpsId, root, path);
  const peek = peekUsage(vpsId, root, path);
  const answer = peek?.value ?? null;
  const loading = peek?.loading ?? false;
  const since = loading ? peek?.at ?? null : null;
  const derived = answer?.ok ? null : derivedUsage(vpsId, root, path);
  const prev = views.get(key);
  if (prev && prev.answer === answer && prev.loading === loading && prev.since === since
    && prev.derived === derived) return prev;
  const next = { answer, loading, since, derived };
  views.set(key, next);
  if (views.size > 200) views.delete(views.keys().next().value!);
  return next;
}

/** Usage of `path` (null = nothing to measure): starts the walk if needed. */
export function useDiskUsage(vpsId: string | null, root: string | null, path: string | null): UsageView {
  const view = useSyncExternalStore(
    subscribe,
    () => (vpsId && root && path !== null ? viewFor(vpsId, root, path) : EMPTY),
    () => EMPTY,
  );
  useEffect(() => {
    if (vpsId && root && path !== null) void loadUsage(vpsId, root, path);
  }, [vpsId, root, path]);
  return view;
}

/** 1.23 GB — three significant digits, binary units as the tree's tooltips. */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(n || 0))} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function fmtCount(n: number): string {
  return n.toLocaleString();
}
