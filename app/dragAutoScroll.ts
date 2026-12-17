'use client';

/**
 * Edge auto-scroll while a reorder drag is in flight (`useReorder`).
 *
 * A native HTML5 drag does not scroll the list it happens in: browsers only
 * scroll the page, and the wheel is not reliably delivered mid-drag. So a row
 * could only move as far as the visible part of a long sidebar. While a drag
 * runs, the nearest scrollable ancestor of the dragged row scrolls when the
 * pointer comes within `EDGE_PX` of its start or end, faster the closer it is.
 */

export const EDGE_PX = 56;
export const MAX_STEP_PX = 22;
/** A pointer not heard of for this long (it left the window) stops scrolling. */
const STALE_MS = 150;

/** Pixels to scroll this frame: < 0 toward the start, > 0 toward the end, 0
 *  outside both edge bands. Pure (tested). */
export function edgeScrollDelta(pos: number, start: number, end: number,
  edge = EDGE_PX, max = MAX_STEP_PX): number {
  if (!(end > start)) return 0;
  const band = Math.min(edge, (end - start) / 3);
  if (pos < start + band) return -Math.ceil(max * Math.min(1, (start + band - pos) / band));
  if (pos > end - band) return Math.ceil(max * Math.min(1, (pos - (end - band)) / band));
  return 0;
}

function scrollParent(el: HTMLElement | null, axis: 'x' | 'y'): HTMLElement | null {
  for (let cur = el?.parentElement ?? null; cur; cur = cur.parentElement) {
    const style = getComputedStyle(cur);
    const overflow = axis === 'y' ? style.overflowY : style.overflowX;
    const scrolls = axis === 'y' ? cur.scrollHeight > cur.clientHeight : cur.scrollWidth > cur.clientWidth;
    if (scrolls && (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay')) return cur;
  }
  return null;
}

/** Starts scrolling `origin`'s list near its edges; returns the stop. */
export function startDragAutoScroll(origin: HTMLElement, axis: 'x' | 'y'): () => void {
  if (typeof window === 'undefined') return () => {};
  const box = scrollParent(origin, axis);
  if (!box) return () => {};
  let pointer: number | null = null;
  let heardAt = 0;
  let frame = 0;
  const onDragOver = (e: DragEvent) => {
    pointer = axis === 'y' ? e.clientY : e.clientX;
    heardAt = performance.now();
  };
  const tick = () => {
    frame = requestAnimationFrame(tick);
    if (pointer == null || performance.now() - heardAt > STALE_MS) return;
    const r = box.getBoundingClientRect();
    const delta = axis === 'y' ? edgeScrollDelta(pointer, r.top, r.bottom) : edgeScrollDelta(pointer, r.left, r.right);
    if (!delta) return;
    if (axis === 'y') box.scrollTop += delta;
    else box.scrollLeft += delta;
  };
  window.addEventListener('dragover', onDragOver, true);
  frame = requestAnimationFrame(tick);
  return () => {
    window.removeEventListener('dragover', onDragOver, true);
    cancelAnimationFrame(frame);
  };
}
