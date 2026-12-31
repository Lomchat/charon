// Motion of a message on its way in (CLAUDE.md §14.132): the composer's text
// lifts away, the bubble glides into the chat from under its bottom edge, and
// the bars around the chat (pending tray, thinking bar) open and close by
// height. All one-shot Web Animations started by the event itself — never a
// CSS animation on mount: a kept-alive pane shown again (<Activity>), a row
// re-mounted by the transcript window or a bubble renamed `u-…` → `m…` would
// replay it. Nothing moves under `prefers-reduced-motion`.

export const MOTION_MS = 280;
export const MOTION_EASE = 'cubic-bezier(0.2, 0.8, 0.3, 1)';
/** The text leaving the composer: quicker than the bubble it becomes. */
const LIFT_MS = 220;
const LIFT_PX = 26;

export function motionOK(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Opens `el` from `from` px to its natural height (clipped meanwhile). */
export function growIn(el: HTMLElement, from = 0): Animation | null {
  if (!motionOK()) return null;
  const h = el.getBoundingClientRect().height;
  if (h <= from) return null;   // hidden pane, or nothing to open
  return el.animate(
    [{ height: `${from}px`, overflow: 'hidden' }, { height: `${h}px`, overflow: 'hidden' }],
    { duration: MOTION_MS, easing: MOTION_EASE },
  );
}

/** Closes `el` to 0 px and keeps it there (`fill`) until it is unmounted. */
export function collapse(el: HTMLElement): Animation | null {
  if (!motionOK()) return null;
  const h = el.getBoundingClientRect().height;
  if (h <= 0) return null;
  return el.animate(
    [{ height: `${h}px`, overflow: 'hidden' }, { height: '0px', overflow: 'hidden' }],
    { duration: MOTION_MS, easing: MOTION_EASE, fill: 'forwards' },
  );
}

/** Rows just appeared at the chat's live end (bottom origin)
 *  and what was on screen moved by `d` px (up: > 0; down when something
 *  taller left in the same commit, the recap): every row in view starts where
 *  it was and slides to its place; the new ones rise together from under the
 *  bottom edge (the scroller clips them), fading in. Transforms only: the
 *  layout is final. */
export function glideChat(scroller: HTMLElement, d: number, arrivals: readonly HTMLElement[]): void {
  if (!motionOK() || !arrivals.length || Math.abs(d) > scroller.clientHeight) return;
  const box = scroller.getBoundingClientRect();
  const incoming = new Set<Element>(arrivals);
  const top = Math.min(...arrivals.map((el) => el.getBoundingClientRect().top));
  // At least to the edge, as one block: they keep their spacing.
  const rise = Math.max(d, box.bottom - top);
  const slide = (el: HTMLElement, by: number) => el.animate(
    [{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration: MOTION_MS, easing: MOTION_EASE });
  for (const child of Array.from(arrivals[0]!.parentElement?.children ?? []) as HTMLElement[]) {
    if (incoming.has(child)) { slide(child, rise); continue; }
    if (Math.abs(d) < 0.5) continue;
    const r = child.getBoundingClientRect();
    // Seen at some point of the slide: between its final box and that box
    // moved by `d`.
    if (r.height === 0 || r.bottom + Math.max(0, d) <= box.top || r.top + Math.min(0, d) >= box.bottom) continue;
    slide(child, d);
  }
  for (const el of arrivals) {
    el.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: MOTION_MS * 0.6, easing: 'linear' });
  }
}

/** The composer's text, about to be cleared, lifts away from the field: a copy
 *  drawn over the textarea rises and fades while the bubble glides in. The
 *  placeholder stays hidden until it is gone. */
export function liftComposerText(ta: HTMLTextAreaElement | null): void {
  if (!ta || !ta.value.trim() || !motionOK()) return;
  const r = ta.getBoundingClientRect();
  if (r.height === 0) return;
  const cs = getComputedStyle(ta);
  const ghost = document.createElement('div');
  ghost.className = 'composer-lift';
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, {
    left: `${r.left + ta.clientLeft}px`, top: `${r.top + ta.clientTop}px`,
    width: `${ta.clientWidth}px`, height: `${ta.clientHeight}px`,
    padding: cs.padding, fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
    lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, color: cs.color, textAlign: cs.textAlign,
  });
  const text = document.createElement('div');
  text.textContent = ta.value;
  if (ta.scrollTop) text.style.transform = `translateY(${-ta.scrollTop}px)`;
  ghost.append(text);
  document.body.append(ghost);
  ta.classList.add('is-lifting');
  const end = () => { ghost.remove(); ta.classList.remove('is-lifting'); };
  ghost.animate(
    [{ transform: 'none', opacity: 1 }, { transform: `translateY(${-LIFT_PX}px)`, opacity: 0 }],
    { duration: LIFT_MS, easing: 'cubic-bezier(0.4, 0, 0.8, 0.6)', fill: 'forwards' },
  ).finished.then(end, end);
}
