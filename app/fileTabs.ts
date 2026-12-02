'use client';
/**
 * Where a file opens (§14.78).
 *
 * A file opened from INSIDE a tab group — a chat link, the memory tab, another
 * explorer root, go-to-definition — stays in that group: you came from that
 * session, you are still working on it, and the panel beside the file stays
 * that workspace's. Only the global entry points (Ctrl+K, the sidebar) open a
 * file in a group of its own.
 *
 * Outside the group's folder, the tab carries the file's root (`fileTabRef.ts`):
 * an explorer root of the group holding it, else its checkout, else its folder
 * — never its folder by default, or every file would start a language server
 * of its own.
 */
import { api } from '@/lib/api';
import type { GitWorkspaceResponse } from '@/lib/types/api';
import { offerExplorerRoot, readExplorerRoots } from './explorerRoots';
import { dirOf, fileTabLocation, fileTabRef, relativeTo } from './fileTabRef';
import { peekGitWorkspace, repoForPath } from './gitStore';
import { isMemoryPath } from './memorySeen';
import { revealLine, revealView, type FileViewIntent } from './revealLine';
import { openTab } from './tabStore';

/** A checkout lookup slower than this falls back to the file's folder. */
const ROOT_LOOKUP_MS = 2_000;

// Checkout roots already looked up, per (vps, folder): the same link lands on
// the same tab all along, even if a later lookup would answer otherwise.
const rootCache = new Map<string, string>();
const ROOT_CACHE_MAX = 200;

async function checkoutRoot(vpsId: string, abs: string): Promise<string> {
  const dir = dirOf(abs);
  if (!dir.startsWith('/')) return dir;
  const key = `${vpsId}\u0000${dir}`;
  const hit = rootCache.get(key);
  if (hit) return hit;
  let w: GitWorkspaceResponse | null = peekGitWorkspace(vpsId, dir);
  if (!w) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    w = await Promise.race([
      api.getGitWorkspace(vpsId, dir).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ROOT_LOOKUP_MS); }),
    ]);
    clearTimeout(timer);
  }
  const repo = repoForPath(w, abs, dir)?.repo;
  const root = repo && relativeTo(repo, abs) != null ? repo : dir;
  rootCache.set(key, root);
  if (rootCache.size > ROOT_CACHE_MAX) rootCache.delete(rootCache.keys().next().value!);
  return root;
}

/** The deepest explorer root of the group holding `abs`. */
function explorerRootOf(vpsId: string, group: string, abs: string): string | null {
  let best: string | null = null;
  for (const f of readExplorerRoots(vpsId, group).folders) {
    if (relativeTo(f, abs) != null && (!best || f.length > best.length)) best = f;
  }
  return best;
}

/**
 * Open the file `abs` as a tab of the group `group`.
 *
 * `root`: the folder it was found in (an explorer root's tree or search).
 * `offerRoot`: outside the group, offer its root as the explorer's temporary
 * folder tab — not for the agent's memory notes, which the memory tab shows.
 * `line` / `view`: what the editor shows once open (`revealLine.ts`).
 */
export async function openFileInGroup(opts: {
  vpsId: string; group: string; abs: string; pin?: boolean;
  root?: string | null; offerRoot?: boolean; line?: number; view?: FileViewIntent;
}): Promise<void> {
  const { vpsId, group, abs } = opts;
  const outside = relativeTo(group, abs) == null;
  const known = opts.root && relativeTo(opts.root, abs) != null ? opts.root : null;
  const root = !outside ? group
    : known ?? explorerRootOf(vpsId, group, abs) ?? await checkoutRoot(vpsId, abs);
  const ref = fileTabRef(group, abs, root);
  const at = fileTabLocation({ path: group, ref });
  if (opts.line) revealLine(vpsId, at.root, at.path, opts.line);
  else if (opts.view) revealView(vpsId, at.root, at.path, opts.view);
  void openTab({ vpsId, path: group, kind: 'file', ref, pin: opts.pin });
  if (outside && opts.offerRoot && !isMemoryPath(abs)) offerExplorerRoot(vpsId, group, at.root);
}
