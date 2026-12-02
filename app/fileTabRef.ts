/**
 * What a file tab is called (§14.78) — pure, shared by the tab bar, the panes
 * and the opener (`fileTabs.ts`).
 *
 * A file tab is `(group, ref)`. `ref` is relative to the group's folder, or,
 * for a file outside it, `<root>//<path inside root>`: absolute, with the
 * folder the editor works from (containment, language server, history) before
 * the only `//` a clean path never holds.
 */
import { normalizeWorkspacePath } from './workspaceScope';

const OUTSIDE = '//';

type FileTab = { path: string; ref: string };

const trim = (p: string) => normalizeWorkspacePath(p) ?? p;

/** `abs` relative to `base`, or null when it is not under it. */
export function relativeTo(base: string, abs: string): string | null {
  const b = trim(base);
  if (b === '/') return abs.startsWith('/') && abs.length > 1 ? abs.slice(1) : null;
  return abs.startsWith(`${b}/`) && abs.length > b.length + 1 ? abs.slice(b.length + 1) : null;
}

export function dirOf(abs: string): string {
  const i = abs.lastIndexOf('/');
  return i <= 0 ? (abs.startsWith('~') ? '~' : '/') : abs.slice(0, i);
}

/** Outside the group's folder: its tab says where it lives. */
export const isOutsideFileTab = (t: FileTab): boolean => t.ref.startsWith('/') || t.ref.startsWith('~/');

/** The tab ref of `abs` in `group`; outside it, rooted at `root` when that
 *  holds the file, else at the file's folder. */
export function fileTabRef(group: string, abs: string, root?: string | null): string {
  const inside = relativeTo(group, abs);
  if (inside != null) return inside;
  const base = root && relativeTo(root, abs) != null ? trim(root) : dirOf(abs);
  return `${base === '/' ? '' : base}${OUTSIDE}${relativeTo(base, abs) ?? abs}`;
}

/** The folder the editor works from, and the path inside it. */
export function fileTabLocation(t: FileTab): { root: string; path: string } {
  if (!isOutsideFileTab(t)) return { root: t.path, path: t.ref };
  const i = t.ref.indexOf(OUTSIDE);
  if (i < 0) return { root: dirOf(t.ref), path: t.ref.slice(t.ref.lastIndexOf('/') + 1) };
  return { root: t.ref.slice(0, i) || '/', path: t.ref.slice(i + OUTSIDE.length) };
}

/** The file's absolute path. */
export function fileTabAbs(t: FileTab): string {
  const { root, path } = fileTabLocation(t);
  const base = trim(root);
  return `${base === '/' ? '' : base}/${path}`;
}
