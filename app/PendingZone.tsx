'use client';
import { useReducer, type ReactNode } from 'react';

export type PendingKind = 'question' | 'exit_plan' | 'permission';

/**
 * The zone that replaces the composer while an interaction waits (question,
 * plan, permission), with the composer's grip look (ComposerGrip.tsx): a click
 * folds the card away to see the chat, a click brings it back. No sizing.
 *
 * Folded, it is a REMINDER strip, never nothing: the agent is blocked until
 * this is answered, so it must stay in sight. A question or a plan hides the
 * composer; a permission keeps it under the card (SessionView): what is sent
 * there denies the permission and says what to do instead.
 *
 * Folding is per INTERACTION (a new one always arrives unfolded) and lives in
 * module memory: it survives a session switch (the view remounts), not an F5.
 */
const folded = new Set<string>();
const FOLDED_CAP = 50;
const foldListeners = new Set<() => void>();

/** Fold memory, shared with the async-question strip (AsyncQuestionStrip.tsx,
 *  keys `async:<questionId>`), whose transcript bubble unfolds it from afar. */
export function isPendingFolded(key: string): boolean {
  return folded.has(key);
}

export function setPendingFolded(key: string, fold: boolean): void {
  if (fold === folded.has(key)) return;
  if (!fold) folded.delete(key);
  else {
    folded.add(key);
    // Answered interactions never come back; keep the set from growing.
    if (folded.size > FOLDED_CAP) folded.delete(folded.values().next().value!);
  }
  for (const fn of [...foldListeners]) fn();
}

/** Re-render on any fold change (a component reading `isPendingFolded`). */
export function subscribePendingFold(fn: () => void): () => void {
  foldListeners.add(fn);
  return () => { foldListeners.delete(fn); };
}

const REMINDER: Record<PendingKind, string> = {
  question: 'question waiting',
  exit_plan: 'plan waiting for approval',
  permission: 'permission waiting',
};

const NOUN: Record<PendingKind, string> = {
  question: 'question',
  exit_plan: 'plan',
  permission: 'permission request',
};

export default function PendingZone({ id, kind, children }: {
  /** The interaction's own id — the fold follows it, not the session. */
  id: string;
  kind: PendingKind;
  children: ReactNode;
}) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const key = `${kind}:${id}`;
  const collapsed = folded.has(key);

  const toggle = () => {
    setPendingFolded(key, !collapsed);
    rerender();
  };

  return (
    <div className={`pz-wrap ${kind}${collapsed ? ' is-collapsed' : ''}`}>
      <button
        type="button"
        className="pz-toggle"
        aria-expanded={!collapsed}
        title={collapsed ? `show the ${NOUN[kind]}` : `hide the ${NOUN[kind]} — it keeps waiting`}
        onClick={toggle}
      >
        <span className="ci-grip-pill" aria-hidden="true" />
        {collapsed && (
          <span className="pz-reminder">
            <span className="pz-dot" aria-hidden="true" />
            {REMINDER[kind]}
            <span className="pz-hint">click to show</span>
          </span>
        )}
      </button>
      {/* Hidden, not unmounted: a half-filled answer survives the fold. */}
      <div className="app-pending-zone" hidden={collapsed}>{children}</div>
    </div>
  );
}
