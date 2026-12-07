/** A session the composer's `@` menu can offer (HubPanel builds them). */
export type MentionSibling = {
  id: string;
  name: string | null;
  handle: string;
  confirmed?: boolean;
  status: string;
  cwd?: string | null;
  /** Started by another Charon session: reached through its parent, never offered. */
  subSession?: boolean;
};

export type MentionGroup = 'This folder' | 'Other folders';
export type MentionRow = MentionSibling & { group: MentionGroup };

const folder = (p: string | null | undefined) => (p ?? '').replace(/\/+$/, '') || '/';

/** Every matching session, sub-sessions left out: this folder's first, then
 *  the others, each in list order. No cap: the menu scrolls. */
export function mentionMenu(
  siblings: readonly MentionSibling[] | undefined,
  cwd: string | null,
  query: string,
): MentionRow[] {
  if (!siblings?.length) return [];
  const q = query.toLowerCase();
  const here = cwd ? folder(cwd) : null;
  const rows: MentionRow[] = [];
  const others: MentionRow[] = [];
  for (const s of siblings) {
    if (s.subSession) continue;
    if (q && !s.handle.toLowerCase().includes(q) && !(s.name ?? '').toLowerCase().includes(q)) continue;
    if (here !== null && s.cwd && folder(s.cwd) === here) rows.push({ ...s, group: 'This folder' });
    else others.push({ ...s, group: 'Other folders' });
  }
  return rows.concat(others);
}
