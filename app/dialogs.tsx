'use client';
import { useSyncExternalStore, type ReactNode } from 'react';
import ConfirmModal from './ConfirmModal';
import PromptModal from './PromptModal';

// `confirm()` / `prompt()` / `alert()` in Charon's own frame (§14.80): call
// them from any handler, `<DialogHost>` (one per page, web/mount.tsx) draws
// the question over whatever is open.

type Ask =
  | { kind: 'confirm'; title: string; body?: ReactNode; confirmLabel: string; tone?: 'danger' | 'neutral'; icon?: ReactNode; done: (v: boolean) => void }
  | { kind: 'text'; title: string; hint?: ReactNode; initial?: string; placeholder?: string; confirmLabel: string; icon?: ReactNode; optional?: boolean; done: (v: string | null) => void }
  | { kind: 'notice'; title: string; body: ReactNode; done: () => void };
type Entry = { id: number; ask: Ask };

let queue: readonly Entry[] = [];
let nextId = 1;
const subs = new Set<() => void>();
const publish = (next: readonly Entry[]) => { queue = next; for (const cb of subs) cb(); };
const open = (ask: Ask) => publish([...queue, { id: nextId++, ask }]);
const drop = (id: number) => publish(queue.filter((e) => e.id !== id));

/** A yes/no question. Resolves false when dismissed. */
export function askConfirm(q: { title: string; body?: ReactNode; confirmLabel: string; tone?: 'danger' | 'neutral'; icon?: ReactNode }): Promise<boolean> {
  return new Promise((done) => open({ kind: 'confirm', ...q, done }));
}

/** One line of text, trimmed; null when dismissed. `optional` accepts ''. */
export function askText(q: { title: string; hint?: ReactNode; initial?: string; placeholder?: string; confirmLabel: string; icon?: ReactNode; optional?: boolean }): Promise<string | null> {
  return new Promise((done) => open({ kind: 'text', ...q, done }));
}

/** Something the user must read before going on. */
export function showNotice(title: string, body: ReactNode): Promise<void> {
  return new Promise((done) => open({ kind: 'notice', title, body, done }));
}

const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
const EMPTY: readonly Entry[] = [];

export default function DialogHost() {
  const entry = useSyncExternalStore(subscribe, () => queue, () => EMPTY)[0];
  if (!entry) return null;
  const { id, ask } = entry;
  if (ask.kind === 'text') {
    return <PromptModal key={id} title={ask.title} hint={ask.hint} initial={ask.initial} placeholder={ask.placeholder}
      confirmLabel={ask.confirmLabel} icon={ask.icon} optional={ask.optional}
      onSubmit={(v) => { drop(id); ask.done(v); }} onClose={() => { drop(id); ask.done(null); }} />;
  }
  if (ask.kind === 'notice') {
    const close = () => { drop(id); ask.done(); };
    return <ConfirmModal key={id} title={ask.title} tone="neutral" notice confirmLabel="OK" confirmOnEnter onConfirm={close} onClose={close}>
      <p className="confirm-text">{ask.body}</p>
    </ConfirmModal>;
  }
  return <ConfirmModal key={id} title={ask.title} tone={ask.tone} icon={ask.icon} confirmLabel={ask.confirmLabel}
    onConfirm={() => { drop(id); ask.done(true); }} onClose={() => { drop(id); ask.done(false); }}>
    {ask.body && <p className="confirm-text">{ask.body}</p>}
  </ConfirmModal>;
}
