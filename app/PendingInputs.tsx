'use client';
// What the user sent that the provider has not read yet (lib/waitingInputs.ts,
// §14.125): docked above the thinking bar, out of the conversation until
// read — then the row rises out of the tray where it stood while its bubble
// glides into the chat (ChatArrivals, motion §14.132). "Send now" (Claude) has
// the CLI read one at once.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HeightPresence } from './HeightPresence';
import { IconSend } from './icons';
import { collapse, growIn, motionOK, MOTION_EASE, MOTION_MS } from './motion';

export type PendingItem = {
  /** The message id (`m<rowId>` / `u-<clientMessageId>`). */
  id: string;
  /** Stable across the `u-` → `m` rename at the send's answer: identity here. */
  key: string;
  content: string;
  /** held = a compaction holds it; waiting = at the provider, unread;
   *  sending = on its way. */
  state: 'held' | 'waiting' | 'sending';
  /** A held one's last delivery failure (retried by the hub). */
  error?: string | null;
  /** Epoch ms it started waiting. */
  since?: number;
  /** Its clientMessageId when it can be read now (Claude). */
  sendNowId?: string | null;
};

/** A row gone from the list (read): drawn where it stood until `due`. */
type Leaving = { item: PendingItem; before: string | null; due: number };
/** How a new row enters: its own slot opens, or it rides the tray opening. */
type Entry = 'slot' | 'content';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const NOW_KEYS = IS_MAC ? ['⌘', '⇧', '↵'] : ['Ctrl', '⇧', '↵'];

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const PendingInputs = memo(function PendingInputs({ items, turnRunning, compacting, onSendNow }: {
  items: PendingItem[];
  /** A turn runs: it is read at its next step (else: the next turn). */
  turnRunning: boolean;
  compacting: boolean;
  onSendNow: (clientMessageId: string) => Promise<void>;
}) {
  // Rows listed when the tray was first drawn (a session opened) never
  // animate in; later ones do.
  const [initial] = useState(() => new Set(items.map((i) => i.key)));
  const [prevItems, setPrevItems] = useState(items);
  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(() => new Map());
  if (prevItems !== items) {
    setPrevItems(items);
    const now = new Set(items.map((i) => i.key));
    const before = new Set(prevItems.map((i) => i.key));
    const gone = motionOK() ? prevItems.filter((i) => !now.has(i.key)) : [];
    if (gone.length || leaving.some((l) => now.has(l.item.key))) {
      const due = Date.now() + MOTION_MS;
      setLeaving((l) => [
        ...l.filter((x) => !now.has(x.item.key)),
        // Kept in place: before the next row that stays.
        ...gone.map((g) => ({
          item: g, due,
          before: prevItems.slice(prevItems.indexOf(g) + 1).find((i) => now.has(i.key))?.key ?? null,
        })),
      ]);
    }
    const added = items.filter((i) => !before.has(i.key) && !initial.has(i.key));
    if (added.length || entries.size > items.length) {
      // Into an open tray its slot opens; into an empty one the tray opens.
      const how: Entry = prevItems.length > 0 ? 'slot' : 'content';
      setEntries((m) => {
        const next = new Map<string, Entry>();
        for (const i of items) { const e = m.get(i.key); if (e) next.set(i.key, e); }
        for (const a of added) next.set(a.key, how);
        return next;
      });
    }
  }
  useEffect(() => {
    if (!leaving.length) return;
    const due = Math.min(...leaving.map((l) => l.due));
    const t = setTimeout(() => {
      const at = Date.now();
      setLeaving((l) => l.filter((x) => x.due > at));
    }, Math.max(0, due - Date.now()) + 20);
    return () => clearTimeout(t);
  }, [leaving]);

  const [, tick] = useState(0);
  const live = items.length > 0;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [live]);

  const [pressed, setPressed] = useState<string | null>(null);
  useEffect(() => {
    if (pressed && !items.some((i) => i.sendNowId === pressed)) setPressed(null);
  }, [items, pressed]);

  const nowMs = Date.now();
  // Leaving rows where they stood: before the row that followed them.
  const liveKeys = new Set(items.map((i) => i.key));
  const rows: Array<{ item: PendingItem; gone: boolean }> = [];
  for (const it of items) {
    for (const l of leaving) if (l.before === it.key) rows.push({ item: l.item, gone: true });
    rows.push({ item: it, gone: false });
  }
  for (const l of leaving) if (l.before == null || !liveKeys.has(l.before)) rows.push({ item: l.item, gone: true });
  // One button: the CLI reads everything queued along with the one pressed.
  const nowId = items.find((i) => i.sendNowId)?.sendNowId ?? null;
  const press = (id: string) => {
    setPressed(id);
    onSendNow(id).catch(() => {}).finally(() => {
      // Still listed after the CLI answered: it is on its way.
      setTimeout(() => setPressed((p) => (p === id ? null : p)), 4000);
    });
  };
  return (
    <HeightPresence show={live} className="pending-shell">
      <div className="pending-inputs" aria-live="polite">
        {rows.map(({ item, gone }) => {
          const when = item.state === 'held'
            ? (item.error ? 'not sent · retrying' : 'after compaction')
            : item.state === 'sending' ? 'sending'
            : compacting ? 'after compaction'
            : turnRunning ? 'next step' : 'next turn';
          return (
            <PendingRow key={item.key} item={item} gone={gone} when={when}
              clock={item.since != null && item.since > 0 && item.state === 'waiting' ? clock(nowMs - item.since) : null}
              entry={entries.get(item.key) ?? null}
              // The tray closing as a whole folds this row with it.
              closeSlot={live}
              busy={pressed != null && pressed === item.sendNowId}
              offersNow={!gone && item.sendNowId != null && item.sendNowId === nowId}
              onNow={press} />
          );
        })}
      </div>
    </HeightPresence>
  );
});

const PendingRow = memo(function PendingRow({ item, gone, when, clock, entry, closeSlot, busy, offersNow, onNow }: {
  item: PendingItem;
  gone: boolean;
  when: string;
  clock: string | null;
  /** Set when it arrived while the tray was drawn: it animates in, once. */
  entry: Entry | null;
  closeSlot: boolean;
  busy: boolean;
  offersNow: boolean;
  onNow: (clientMessageId: string) => void;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const itemRef = useRef<HTMLDivElement | null>(null);
  // Done-markers: a kept-alive pane shown again re-runs these effects.
  const entered = useRef(false);
  useLayoutEffect(() => {
    if (entered.current) return;
    entered.current = true;
    const it = itemRef.current;
    if (!entry || !it || !motionOK()) return;
    if (entry === 'slot' && slotRef.current) growIn(slotRef.current);
    it.animate([{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }],
      { duration: MOTION_MS, easing: MOTION_EASE });
  }, [entry]);
  const left = useRef(false);
  useLayoutEffect(() => {
    if (!gone || left.current) return;
    left.current = true;
    const it = itemRef.current;
    if (!it || !motionOK()) return;
    // Rises out of the tray, toward the chat it is entering.
    const h = it.getBoundingClientRect().height;
    it.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateY(${-(h + 8)}px)` }],
      { duration: MOTION_MS, easing: MOTION_EASE, fill: 'forwards' });
    if (closeSlot && slotRef.current) collapse(slotRef.current);
  }, [gone, closeSlot]);

  return (
    <div ref={slotRef} className="pi-slot">
      <div ref={itemRef}
        className={`pending-item is-${item.state}${item.error ? ' is-error' : ''}${gone ? ' is-leaving' : ''}${busy ? ' is-pressed' : ''}`}
        title={item.error ?? undefined}>
        <span className="pi-dot" aria-hidden />
        <span className="pi-text">{item.content}</span>
        <span className="pi-when">
          {when}
          {clock != null ? <span className="pi-clock">{clock}</span> : null}
        </span>
        {offersNow && (
          <button type="button" className="pi-now" disabled={busy}
            title="Stops the current step"
            onClick={() => onNow(item.sendNowId!)}>
            <IconSend aria-hidden />
            <span className="pi-now-label">{busy ? 'sending' : 'Send now'}</span>
            <span className="pi-keys" aria-hidden>{NOW_KEYS.map((k) => <kbd key={k}>{k}</kbd>)}</span>
          </button>
        )}
      </div>
    </div>
  );
});
