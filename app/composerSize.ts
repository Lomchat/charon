'use client';
import { useSyncExternalStore } from 'react';

/**
 * The composer's size, set by dragging the grip on its top edge
 * (`ComposerGrip.tsx`).
 *
 * Three states, not a continuum: HIDDEN (only the grip strip remains), the
 * DEFAULT size (whatever the stylesheet gives — density, phone layout and the
 * provider's mode column all decide it), or TALLER than that. There is nothing
 * between hidden and default: the default is a detent that holds the bar while
 * the pointer moves a little, and only a deliberate pull past half-way hides it.
 *
 * One value for every session — this is how the user likes to write, not a
 * property of a conversation. Browser-local ON PURPOSE (like `showPaused.ts`):
 * a height dragged on a desktop means nothing on a phone.
 */

export const COMPOSER_SIZE_KEY = 'hub.claude.composerSize.v1';

/** `height` = the textarea's min-height in px; `null` = the stylesheet's. */
export type ComposerSize = { readonly hidden: boolean; readonly height: number | null };

export const DEFAULT_COMPOSER_SIZE: ComposerSize = Object.freeze({ hidden: false, height: null });

/** The detent: this far above the default, the bar still sits AT the default. */
export const COMPOSER_DETENT_PX = 24;
/** One arrow-key press on the grip. Above the detent, or ↑ could never leave it. */
export const COMPOSER_KEY_STEP_PX = 32;
/** The tallest the textarea may grow, as a share of the viewport. ChatInputBar
 *  clamps the saved height with the same share (`min(…px, 60dvh)`), so a height
 *  saved on a tall window shrinks with a short one instead of eating the chat. */
export const COMPOSER_MAX_VIEWPORT_SHARE = 0.6;

/** What the grip measures before it moves anything (`measureComposer`). */
export type ComposerMetrics = {
  /** The footer's height at the default size. */
  baseFooter: number;
  /** The textarea's height at the default size. */
  baseText: number;
  /** The footer's height when hidden — the grip strip alone. */
  hiddenFooter: number;
  /** The tallest the textarea may get on this viewport. */
  maxText: number;
};

export function sameComposerSize(a: ComposerSize, b: ComposerSize): boolean {
  return a.hidden === b.hidden && a.height === b.height;
}

/**
 * Where a drag lands. `footer` is the height the bar WOULD have if it followed
 * the pointer exactly; the answer is the state it actually takes.
 */
export function snapComposer(footer: number, m: ComposerMetrics): ComposerSize {
  if (footer < (m.baseFooter + m.hiddenFooter) / 2) return { hidden: true, height: null };
  const extra = footer - m.baseFooter;
  if (extra < COMPOSER_DETENT_PX) return DEFAULT_COMPOSER_SIZE;
  return { hidden: false, height: Math.round(Math.min(m.maxText, m.baseText + extra)) };
}

/** One arrow key on the grip: ↑ grows (and un-hides), ↓ shrinks, then hides. */
export function stepComposer(s: ComposerSize, dir: 1 | -1, m: ComposerMetrics): ComposerSize {
  if (s.hidden) return dir > 0 ? DEFAULT_COMPOSER_SIZE : s;
  const h = Math.max(s.height ?? m.baseText, m.baseText);
  if (dir > 0) {
    return { hidden: false, height: Math.round(Math.min(m.maxText, h + COMPOSER_KEY_STEP_PX)) };
  }
  if (s.height == null) return { hidden: true, height: null };
  const next = h - COMPOSER_KEY_STEP_PX;
  return next < m.baseText + COMPOSER_DETENT_PX
    ? DEFAULT_COMPOSER_SIZE
    : { hidden: false, height: Math.round(next) };
}

/** A click on the grip: hidden or taller → the default; the default → hidden. */
export function clickComposer(s: ComposerSize): ComposerSize {
  return !s.hidden && s.height == null ? { hidden: true, height: null } : DEFAULT_COMPOSER_SIZE;
}

/** Never trust storage: anything odd reads as the default. */
export function parseComposerSize(raw: string | null): ComposerSize {
  if (!raw) return DEFAULT_COMPOSER_SIZE;
  try {
    const v = JSON.parse(raw) as { hidden?: unknown; height?: unknown };
    const height = typeof v.height === 'number' && Number.isFinite(v.height)
      && v.height > 0 && v.height < 10_000 ? Math.round(v.height) : null;
    return { hidden: v.hidden === true, height };
  } catch {
    return DEFAULT_COMPOSER_SIZE;
  }
}

/**
 * How many lines of text the composer shows before it scrolls: below that, the
 * box grows with what is typed (`field-sizing`, app.css; SessionView measures
 * it where that is missing). A grip size taller than N lines still wins.
 * Browser-local like the size (Settings → General, "this browser").
 */
export const COMPOSER_MAX_LINES_KEY = 'hub.composerMaxLines.v1';
export const DEFAULT_COMPOSER_MAX_LINES = 3;
export const COMPOSER_MAX_LINES_MIN = 1;
export const COMPOSER_MAX_LINES_MAX = 30;

export function parseComposerMaxLines(raw: string | null): number {
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n >= COMPOSER_MAX_LINES_MIN && n <= COMPOSER_MAX_LINES_MAX
    ? n : DEFAULT_COMPOSER_MAX_LINES;
}

/** One localStorage value shared by every session of this browser, and kept in
 *  step with its other tabs. Read lazily on the client: the server snapshot is
 *  the default, and React re-renders after hydration when the stored one differs. */
type Pref<T> = { value?: T; subs: Set<() => void>; synced: boolean };
const g = globalThis as unknown as { __charonComposerPrefs?: Record<string, Pref<unknown>> };
g.__charonComposerPrefs ??= {};

function browserPref<T>(key: string, fallback: T, parse: (raw: string | null) => T,
  serialize: (v: T) => string, same: (a: T, b: T) => boolean) {
  const state = (g.__charonComposerPrefs![key] ??= { subs: new Set(), synced: false }) as Pref<T>;
  const notify = () => { for (const fn of state.subs) fn(); };
  const get = (): T => {
    if (state.value === undefined) {
      let raw: string | null = null;
      try { raw = localStorage.getItem(key); } catch {}
      state.value = parse(raw);
    }
    return state.value;
  };
  const subscribe = (fn: () => void) => {
    state.subs.add(fn);
    if (!state.synced && typeof window !== 'undefined') {
      state.synced = true;
      window.addEventListener('storage', (e) => {
        if (e.key !== key) return;
        state.value = parse(e.newValue);
        notify();
      });
    }
    return () => { state.subs.delete(fn); };
  };
  const set = (next: T) => {
    if (same(get(), next)) return;
    state.value = next;
    try { localStorage.setItem(key, serialize(next)); } catch {}
    notify();
  };
  const useValue = (): T => useSyncExternalStore(subscribe, get, () => fallback);
  return { get, set, useValue };
}

const sizePref = browserPref(COMPOSER_SIZE_KEY, DEFAULT_COMPOSER_SIZE, parseComposerSize,
  (v) => JSON.stringify(v), sameComposerSize);
const maxLinesPref = browserPref(COMPOSER_MAX_LINES_KEY, DEFAULT_COMPOSER_MAX_LINES,
  parseComposerMaxLines, String, (a, b) => a === b);

export function writeComposerSize(next: ComposerSize): void {
  sizePref.set(next);
}

/** Something is being put into the message (a drop, a path, a prefill): the
 *  user has to see it, so a hidden composer comes back. */
export function revealComposer(): void {
  const cur = sizePref.get();
  if (cur.hidden) sizePref.set({ ...cur, hidden: false });
}

export function useComposerSize(): [ComposerSize, (next: ComposerSize) => void] {
  return [sizePref.useValue(), writeComposerSize];
}

export function writeComposerMaxLines(n: number): void {
  maxLinesPref.set(Math.min(COMPOSER_MAX_LINES_MAX, Math.max(COMPOSER_MAX_LINES_MIN, Math.round(n))));
}

export function useComposerMaxLines(): number {
  return maxLinesPref.useValue();
}
