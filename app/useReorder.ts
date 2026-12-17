'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { startDragAutoScroll } from './dragAutoScroll';

/**
 * Drag-to-reorder for a single list, on native HTML5 drag events.
 *
 * Native rather than @dnd-kit (which the repo already has, for the VPS/folder
 * DnD in DataModal): that library earns its weight for a two-dimensional
 * layout with cross-container moves. Here every list is one dimension with no
 * cross-container drops, and the native events do it in forty lines with no
 * pointer-sensor configuration and no bundle cost on the main page.
 *
 * The contract is deliberately narrow:
 *  - ids only, never elements. The caller stays in charge of rendering.
 *  - `onCommit` receives the FULL new order, because that is what both reorder
 *    endpoints take: a from/to pair is only meaningful against the list the
 *    dragger was looking at, and these lists are shared and polled.
 *  - a drop outside the list, or one that changes nothing, is a no-op — a
 *    reorder nobody asked for is worse than one that didn't happen.
 *  - a list stays transparent to a drag it did not start, which is what lets
 *    the sidebar nest one (session cards) inside another's drop target (the
 *    path group a heading drag lands on).
 *
 * Drops land BEFORE or AFTER the row under the pointer, decided by the row's
 * midpoint along `axis`. That is what makes the LAST slot reachable: an
 * insert-at-the-target's-index rule can only ever express "before this one",
 * so the end of the list has no target and the tail is unreachable — you could
 * put a row second-to-last and no further.
 */
export type ReorderItemProps = {
  draggable: true;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  'data-dragging'?: string;
  'data-over'?: string;
};

export type ReorderHandlers = {
  draggingId: string | null;
  overId: string | null;
  /** Spread onto each item element, or split when the handle is not the target. */
  itemProps: (id: string) => ReorderItemProps;
};

type Opts = {
  /** Layout direction of the list: 'x' for a strip of tabs, 'y' for a column. */
  axis?: 'x' | 'y';
  /** The part of an item that places a drop (default: the whole item). A
   *  sidebar folder is its heading AND its sessions; only the heading may say
   *  "before/after this folder" — over its sessions there is no slot, or the
   *  indicator would sit between two sessions a folder can never land in. */
  anchor?: (item: HTMLElement) => HTMLElement | null;
  /** "After X" is shown as "before the next item", on the boundary between
   *  them — not at the bottom of a tall X, far from the pointer. */
  preferBefore?: boolean;
};

/**
 * The whole ordering rule, pure so it can be tested without a DOM: move `from`
 * to just before (or after) `target`. Returns null when nothing would change —
 * a drop that reorders nothing must not round-trip to the server.
 */
export function insertRelative(
  ids: string[], from: string, target: string, after: boolean,
): string[] | null {
  // Dropping a row on itself: not a reorder, and `rest` wouldn't contain the
  // target, so the splice below would silently insert at the wrong end.
  if (from === target) return null;
  if (ids.indexOf(from) === -1 || ids.indexOf(target) === -1) return null;
  // Built against the list WITHOUT the dragged row, so "before/after this row"
  // means the same thing wherever the row came from.
  const rest = ids.filter((x) => x !== from);
  const at = rest.indexOf(target) + (after ? 1 : 0);
  rest.splice(at, 0, from);
  return rest.every((x, i) => x === ids[i]) ? null : rest;
}

/** Which side of an item a drop at `pos` takes, measured on its anchor's
 *  [lo, hi] span: true = after, false = before, null = past an anchor that is
 *  not the whole item (a folder's sessions: no slot there). Above the anchor
 *  — the item's own top margin — still means "before". Pure (tested). */
export function dropSide(pos: number, lo: number, hi: number, anchored: boolean): boolean | null {
  if (anchored && pos > hi) return null;
  return pos > lo + (hi - lo) / 2;
}

/** Where the indicator for "before/after `id`" shows: with `preferBefore`,
 *  "after X" is drawn as "before" the item that follows X. Pure (tested). */
export function shownSlot(ids: string[], id: string, after: boolean, preferBefore: boolean):
  { id: string; after: boolean } {
  if (after && preferBefore) {
    const next = ids[ids.indexOf(id) + 1];
    if (next != null) return { id: next, after: false };
  }
  return { id, after };
}

export function useReorder(
  ids: string[],
  onCommit: (ordered: string[]) => void,
  opts: Opts = {},
): ReorderHandlers {
  const axis = opts.axis ?? 'x';
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  // The dragged id ALSO lives in a ref. The state copy exists only to drive
  // the styling; the logic must not depend on React having re-rendered between
  // `dragstart` and `drop`, which is true in a real drag (frames apart) but
  // not when the events arrive in one task.
  const draggingRef = useRef<string | null>(null);
  // Same for the drop side: `drop` must not read a `setState` that React has
  // not flushed yet.
  const overRef = useRef<{ id: string; after: boolean } | null>(null);
  // The live list is read at drop time, not captured at drag start: another
  // device can add a tab mid-drag and the commit must be against what is
  // actually on screen now.
  const idsRef = useRef(ids);
  idsRef.current = ids;
  // Read at drop time: callers pass an inline closure every render.
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const axisRef = useRef(axis);
  axisRef.current = axis;
  const anchorRef = useRef(opts.anchor);
  anchorRef.current = opts.anchor;
  const preferBeforeRef = useRef(opts.preferBefore === true);
  preferBeforeRef.current = opts.preferBefore === true;
  // The list scrolls near its edges while one of its rows is dragged.
  const stopScrollRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { stopScrollRef.current?.(); }, []);

  const finish = useCallback(() => {
    stopScrollRef.current?.();
    stopScrollRef.current = null;
    draggingRef.current = null;
    overRef.current = null;
    setDraggingId(null);
    setOver(null);
  }, []);

  // ONE props object per id while its drag state is unchanged: the handlers
  // read everything through refs, so a memoized row (a sidebar card) keeps
  // its identity across renders and only the rows the drag touches redraw.
  const cache = useRef(new Map<string, { handlers: Omit<ReorderItemProps, 'data-dragging' | 'data-over'>; state: string; props: ReorderItemProps }>());
  if (cache.current.size > 2 * ids.length + 16) {
    const live = new Set(ids);
    for (const key of cache.current.keys()) if (!live.has(key)) cache.current.delete(key);
  }

  const itemProps = useCallback((id: string): ReorderItemProps => {
    let entry = cache.current.get(id);
    if (!entry) {
      /** Is the pointer past the midpoint of the row it is over? null: it is
       *  over the item but outside its anchor — no slot there. */
      const isAfter = (e: React.DragEvent): boolean | null => {
        const item = e.currentTarget as HTMLElement;
        const anchor = anchorRef.current?.(item) ?? item;
        const r = anchor.getBoundingClientRect();
        const y = axisRef.current === 'y';
        return y ? dropSide(e.clientY, r.top, r.bottom, anchor !== item)
          : dropSide(e.clientX, r.left, r.right, anchor !== item);
      };
      const shown = (after: boolean) => shownSlot(idsRef.current, id, after, preferBeforeRef.current);
      const handlers = {
        draggable: true as const,
        onDragStart: (e: React.DragEvent) => {
          draggingRef.current = id;
          setDraggingId(id);
          stopScrollRef.current?.();
          stopScrollRef.current = startDragAutoScroll(e.currentTarget as HTMLElement, axisRef.current);
          e.dataTransfer.effectAllowed = 'move';
          // Firefox refuses to start a drag without some payload.
          try { e.dataTransfer.setData('text/plain', id); } catch { /* ignore */ }
        },
        onDragOver: (e: React.DragEvent) => {
          if (!draggingRef.current) return;
          const after = isAfter(e);
          if (after == null || insertRelative(idsRef.current, draggingRef.current, id, after) == null) {
            // Not a slot, or one that moves nothing (right beside the dragged
            // row): no indicator, and (no preventDefault) no drop.
            if (overRef.current) { overRef.current = null; setOver(null); }
            return;
          }
          // Without preventDefault the browser never fires `drop`.
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const target = shown(after);
          const cur = overRef.current;
          if (cur?.id === target.id && cur.after === target.after) return;   // no re-render per pixel
          overRef.current = target;
          setOver(target);
        },
        onDrop: (e: React.DragEvent) => {
          const from = draggingRef.current;
          // Not this list's drag: stay transparent so it reaches whatever is
          // listening outside. A session card sits INSIDE the path group that is
          // the drop target for a heading drag, and swallowing the event here is
          // exactly how that drop would silently do nothing.
          if (!from) { finish(); return; }
          e.preventDefault();
          e.stopPropagation();
          // The drop side comes from this event, not from the last dragover: a
          // pointer can move between the two, and the indicator the user saw must
          // be the one that lands.
          const after = isAfter(e);
          finish();
          if (after == null) return;
          const next = insertRelative(idsRef.current, from, id, after);
          if (next) onCommitRef.current(next);
        },
        onDragEnd: finish,
      };
      entry = { handlers, state: '', props: handlers };
      cache.current.set(id, entry);
    }
    const dragging = draggingId === id;
    const overSide = over?.id === id && over.id !== draggingId ? (over.after ? 'after' : 'before') : null;
    const state = `${dragging ? 'd' : ''}${overSide ?? ''}`;
    if (entry.state !== state) {
      entry.state = state;
      entry.props = {
        ...entry.handlers,
        ...(dragging ? { 'data-dragging': 'true' } : {}),
        ...(overSide ? { 'data-over': overSide } : {}),
      };
    }
    return entry.props;
  }, [draggingId, over, finish]);

  return { draggingId, overId: over?.id ?? null, itemProps };
}
