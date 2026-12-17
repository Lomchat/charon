'use client';

/**
 * Edge auto-scroll while a reorder drag is in flight (`useReorder`).
 *
 * A native HTML5 drag does not reliably scroll the list it happens in, and
 * the wheel is not reliably delivered mid-drag. So a row could only move as
 * far as the visible part of a long sidebar. While a drag runs, the nearest
 * scrollable ancestor of the dragged row scrolls when the pointer, over that
 * list, comes within `EDGE_PX` of its start or end — faster the closer it is.
 */

export const EDGE_PX = 56;
export const MAX_STEP_PX = 22;
/** How far past the list's ends the pointer may be and still scroll it. */
export const OVERSHOOT_PX = 40;
/** A held-still pointer gets `dragover` only every ~350 ms: a longer silence
 *  means it left (a `dragleave` out of the window says so at once). */
const STALE_MS = 1000;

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

type Box = { left: number; top: number; right: number; bottom: number };

/** The step for a pointer at (x, y) over a list laid out in `box`: nothing
 *  unless the pointer is over the list across its axis and at most
 *  `OVERSHOOT_PX` past its ends — a drag elsewhere in the window (the main
 *  pane, the header) never scrolls it. Pure (tested). */
export function autoScrollStep(x: number, y: number, box: Box, axis: 'x' | 'y'): number {
  const [pos, start, end, cross, cLo, cHi] = axis === 'y'
    ? [y, box.top, box.bottom, x, box.left, box.right]
    : [x, box.left, box.right, y, box.top, box.bottom];
  if (cross < cLo || cross > cHi) return 0;
  if (pos < start - OVERSHOOT_PX || pos > end + OVERSHOOT_PX) return 0;
  return edgeScrollDelta(pos, start, end);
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

/** Starts scrolling `origin`'s list near its edges; returns the stop (also
 *  run by itself when the drag ends, even if the dragged row was unmounted
 *  and its own `dragend` never reached React). */
export function startDragAutoScroll(origin: HTMLElement, axis: 'x' | 'y'): () => void {
  if (typeof window === 'undefined') return () => {};
  const box = scrollParent(origin, axis);
  if (!box) return () => {};
  let x = 0;
  let y = 0;
  let heardAt = 0;
  // Armed once the pointer has been away from both edges: a row grabbed in
  // an edge band must not send the list racing off at drag start.
  let armed = false;
  let frame = 0;
  let stopped = false;
  const stale = () => performance.now() - heardAt > STALE_MS;
  const tick = () => {
    frame = 0;
    if (stopped || stale() || !box.isConnected) return;
    const delta = autoScrollStep(x, y, box.getBoundingClientRect(), axis);
    if (delta) {
      if (axis === 'y') box.scrollTop += delta;
      else box.scrollLeft += delta;
    }
    frame = requestAnimationFrame(tick);
  };
  const onDragOver = (e: DragEvent) => {
    x = e.clientX;
    y = e.clientY;
    heardAt = performance.now();
    if (!armed) {
      if (autoScrollStep(x, y, box.getBoundingClientRect(), axis) !== 0) return;
      armed = true;
    }
    if (!frame) frame = requestAnimationFrame(tick);
  };
  const onLeave = (e: DragEvent) => {
    if (e.relatedTarget == null) heardAt = 0;   // out of the window
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.removeEventListener('dragover', onDragOver, true);
    window.removeEventListener('dragleave', onLeave, true);
    window.removeEventListener('drop', stop, true);
    window.removeEventListener('dragend', stop, true);
    window.removeEventListener('pointerdown', stop, true);
    window.removeEventListener('mousemove', stop, true);
    if (frame) cancelAnimationFrame(frame);
  };
  window.addEventListener('dragover', onDragOver, true);
  window.addEventListener('dragleave', onLeave, true);
  // The drag is over, whatever happened to the dragged row: no mouse event
  // fires during a native drag, so the first one means it ended.
  window.addEventListener('drop', stop, true);
  window.addEventListener('dragend', stop, true);
  window.addEventListener('pointerdown', stop, true);
  window.addEventListener('mousemove', stop, true);
  return stop;
}
