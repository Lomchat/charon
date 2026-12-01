'use client';
/**
 * Fold any chat bubble to one line (CLAUDE.md §11). The bubble's LEFT EDGE is
 * the button, clickable over its whole height, so a long message folds from
 * wherever the reader is in it; its HEADER row folds it too (unless that row is
 * the card's own toggle: `data-head-toggle`); a click anywhere on a folded line
 * unfolds it; Alt+click on an edge or header folds (or unfolds) every bubble of
 * that chat.
 *
 * In memory only, keyed by row id: a reload unfolds everything, but a bubble
 * folded BY DEFAULT (a parent's talk with its sub-sessions, §14.93) folds again.
 * A streaming bubble has no key (its id changes when it lands), so it cannot fold.
 */
import { useCallback, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

// key → the bubble's body height in text lines when it was folded: the "N lines"
// its folded line shows (measured, so a long single-paragraph message counts).
const folded = new Map<string, number>();
// Bubbles folded by default that the reader opened.
const opened = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

// A chat's rows that may not be mounted (the transcript's window, §14.128):
// Alt+fold reaches them too, with a line count from their text.
type ScopeRow = readonly [key: string, lines: number, byDefault?: boolean];
const scopes = new WeakMap<Element, () => ReadonlyArray<ScopeRow>>();

/** Register (or drop, `rows` null) the loaded rows of chat column `chat`. */
export function setFoldScope(chat: Element, rows: (() => ReadonlyArray<ScopeRow>) | null): void {
  if (rows) scopes.set(chat, rows); else scopes.delete(chat);
}

function notify(key: string) {
  listeners.get(key)?.forEach((l) => l());
}

function isFolded(key: string, byDefault: boolean): boolean {
  return folded.has(key) || (byDefault && !opened.has(key));
}

/** Fold or unfold row `key`; false = it already was. */
function setFolded(key: string, fold: boolean, lines: number, byDefault: boolean): boolean {
  if (fold === isFolded(key, byDefault)) return false;
  if (fold) { folded.set(key, lines); opened.delete(key); } else { folded.delete(key); if (byDefault) opened.add(key); }
  notify(key);
  return true;
}

/** A text's height in lines, before it was ever measured. */
export function textLines(text: string): number {
  return Math.max(1, text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 100)), 0));
}

/** Whether row `key`'s bubble is folded; null = this bubble cannot fold.
 *  `byDefault`: folded until the reader opens it. */
export function useBubbleFold(key: string | null | undefined, byDefault = false): boolean {
  const subscribe = useCallback((listener: () => void) => {
    if (!key) return () => {};
    let set = listeners.get(key);
    if (!set) listeners.set(key, set = new Set());
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(key);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, () => !!key && isFolded(key, byDefault), () => byDefault);
}

/** The props a foldable bubble's root carries (with `is-folded` in its class). */
export function foldRootProps(key: string | null | undefined, byDefault = false) {
  if (!key) return {};
  return byDefault
    ? { 'data-fold-key': key, 'data-fold-default': '', onClickCapture: onFoldClickCapture }
    : { 'data-fold-key': key, onClickCapture: onFoldClickCapture };
}

/** A bubble's header row, as a direct child (the recap's is its label). */
const HEAD = '.bubble-h, header, .recap-label';

/** The bubble's body height in lines of its own font (header and footer left out). */
function bodyLines(bubble: HTMLElement): number {
  let height = 0;
  for (const child of Array.from(bubble.children) as HTMLElement[]) {
    if (child.matches(`${HEAD}, .bubble-edge, .bubble-f`)) continue;
    height += child.offsetHeight;
  }
  const fontSize = parseFloat(getComputedStyle(bubble).fontSize) || 14;
  return Math.max(1, Math.round(height / (fontSize * 1.5)));
}

const foldsByDefault = (el: HTMLElement) => el.hasAttribute('data-fold-default');

function toggle(bubble: HTMLElement, all: boolean) {
  if (!bubble.dataset.foldKey) return;
  const fold = !bubble.classList.contains('is-folded');
  const chat = bubble.closest<HTMLElement>('.app-chat');
  const targets = all && chat ? Array.from(chat.querySelectorAll<HTMLElement>('[data-fold-key]')) : [bubble];
  const sizes = targets.map((el) => (fold && !el.classList.contains('is-folded') ? bodyLines(el) : 0));
  const mounted = new Set(targets.map((el) => el.dataset.foldKey!));
  const unmounted = all && chat ? (scopes.get(chat)?.() ?? []).filter(([k]) => !mounted.has(k)) : [];
  const top = bubble.getBoundingClientRect().top;
  flushSync(() => {
    targets.forEach((el, i) => { setFolded(el.dataset.foldKey!, fold, sizes[i], foldsByDefault(el)); });
    for (const [k, lines, byDefault] of unmounted) setFolded(k, fold, lines, !!byDefault);
  });
  if (!chat) return;
  // Folding: the line stays where the eye is, in place or at the top of the
  // chat when its start was scrolled away (the column-reverse chat, §14.92,
  // would leave it where the bubble ENDED, often below the screen). Unfolding:
  // the bubble's top, header included, goes as high as the chat allows, so the
  // whole message reads downward.
  const chatTop = chat.getBoundingClientRect().top + 8;
  const want = fold ? Math.max(top, chatTop) : chatTop;
  chat.scrollTop += bubble.getBoundingClientRect().top - want;
}

function onFoldClickCapture(e: MouseEvent<HTMLElement>) {
  const bubble = e.currentTarget;
  const target = e.target as Element;
  const onEdge = target.closest('.bubble-edge')?.parentElement === bubble;
  const head = onEdge ? null : target.closest(HEAD);
  const onHead = !!head && head.parentElement === bubble && !head.hasAttribute('data-head-toggle');
  if (!onEdge) {
    if (!onHead && !bubble.classList.contains('is-folded')) return;
    // A header's own controls (copy, peer links) still work, and a drag that
    // selected text in it is no click.
    if (target.closest('a, button, input, textarea, select, summary')) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.anchorNode && bubble.contains(sel.anchorNode)) return;
  }
  // Capture phase: a folded card's own header toggle (tool input, thinking)
  // never sees the click that unfolds it.
  e.preventDefault();
  e.stopPropagation();
  toggle(bubble, (onEdge || onHead) && e.altKey);
}

/** Unfold the bubble holding `el` before a jump scrolls to it. */
export function unfoldBubbleAt(el: Element) {
  const bubble = el.closest<HTMLElement>('[data-fold-key]');
  if (bubble) setFolded(bubble.dataset.foldKey!, false, 0, foldsByDefault(bubble));
}

/** The edge: first child of a foldable bubble. */
export function FoldEdge({ isFolded }: { isFolded: boolean }) {
  return (
    <span className="bubble-edge" role="button" aria-expanded={!isFolded}
      aria-label={isFolded ? 'Expand' : 'Fold to one line'}
      title={isFolded ? 'Expand · Alt+click: expand all' : 'Fold to one line · Alt+click: fold all'} />
  );
}

/** What a folded bubble's header adds: the start of its text, then its size
 *  (`lines` when it folded unmeasured, by default). */
export function FoldLine({ foldKey, text, size, lines: unmeasured }: { foldKey: string; text?: ReactNode; size?: string; lines?: number }) {
  const lines = folded.get(foldKey) ?? unmeasured ?? 1;
  return <>
    {text ? <span className="bubble-fold-text">{text}</span> : null}
    <span className="bubble-fold-size">{size ?? `${lines} line${lines === 1 ? '' : 's'}`}</span>
  </>;
}

/** The first line worth reading in a message: headings, code fences, rules
 *  and quoted lines skipped, Markdown markers dropped. */
export function foldText(content: string): string {
  const lines = content.split('\n');
  const pick = (skipQuotes: boolean) => {
    let fence = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (/^(```|~~~)/.test(line)) { fence = !fence; continue; }
      if (fence || !line || /^#{1,6}\s/.test(line) || /^([-*_])(\s*\1){2,}$/.test(line)) continue;
      if (/^\|?[\s:|-]+\|[\s:|-]*$/.test(line)) continue;
      if (skipQuotes && line.startsWith('>')) continue;
      return line;
    }
    return '';
  };
  const line = pick(true) || pick(false) || content.trim().split('\n')[0] || '';
  return line
    .replace(/^>\s?/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .slice(0, 300);
}
