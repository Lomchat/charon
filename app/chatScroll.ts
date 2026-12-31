// Walking up a chat column message by message (SessionView's ↑ pills, and the
// desk drawer's). Browser-only, no state.

/** Slides the chat to `top` in 240 ms, whatever the distance. Never the
 *  browser's own smooth scroll: rows measured on the way (chatWindow.ts)
 *  correct `scrollTop`, which stops it there. Each frame sets the position
 *  again, the last one exactly. */
export function slideChatTo(el: HTMLElement, top: number, from = el.scrollTop): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { el.scrollTop = top; return; }
  const t0 = performance.now();
  const step = (now: number) => {
    const p = Math.min(1, Math.max(0, (now - t0) / 240));
    el.scrollTop = top + (from - top) * (1 - p) ** 3; // ease-out cubic
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** The newest mounted bubble (of `role`, if given): `flow` is the chat's
 *  column, oldest first. Cheap: looked for from its end. */
export function newestBubble(flow: HTMLElement | null, role?: 'user' | 'assistant'): HTMLElement | null {
  const wanted = role ? `[data-msg-role="${role}"]` : '[data-msg-role]';
  for (let row = flow?.lastElementChild; row; row = row.previousElementSibling) {
    const inside = row.querySelectorAll<HTMLElement>(wanted);
    if (inside.length) return inside[inside.length - 1]!;
    if (row.matches(wanted)) return row as HTMLElement;
  }
  return null;
}

/**
 * The closest bubble of `role` whose top sits ABOVE the visible area of the
 * chat column `el` — the one an "up" step lands on — or null when none is
 * left above.
 *
 * Roles come from Message.tsx's `data-msg-role`: only the rendered chat
 * bubbles carry it (tool/thinking cards don't), which is exactly the set worth
 * stopping on. Measured in SCREEN coordinates, so the sign of `scrollTop` in a
 * reversed column (negative in Chrome) never matters.
 */
export function chatBubbleAbove(el: HTMLElement, role: 'user' | 'assistant'): HTMLElement | null {
  const top = el.getBoundingClientRect().top;
  let target: HTMLElement | null = null;
  let bestGap = Infinity;
  for (const bubble of el.querySelectorAll<HTMLElement>(`[data-msg-role="${role}"]`)) {
    const gap = top - bubble.getBoundingClientRect().top;
    // gap > 4: at least 4px above the visible top (not the bubble that sits
    // exactly at the limit).
    if (gap > 4 && gap < bestGap) {
      bestGap = gap;
      target = bubble;
    }
  }
  return target;
}
