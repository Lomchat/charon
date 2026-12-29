/**
 * Dictation into the composer (§14.146): the language it listens in
 * (`app.dictation_lang`, hub-wide like the file icons: rendered onto
 * `<html data-dictation-lang>`, followed through `settings_changed`) and where
 * its words land in a text the user may be editing meanwhile.
 *
 * Plain on purpose (no hook): the server reads it too. The recogniser is the
 * browser's own, see useDictation.ts.
 */
export const DICTATION_LANGS = [
  { id: 'en-US', label: 'English' },
  { id: 'fr-FR', label: 'French' },
] as const;
export type DictationLang = (typeof DICTATION_LANGS)[number]['id'];
export const DEFAULT_DICTATION_LANG: DictationLang = 'en-US';

export function isDictationLang(value: unknown): value is DictationLang {
  return DICTATION_LANGS.some((l) => l.id === value);
}

export function resolveDictationLang(value: unknown): DictationLang {
  return isDictationLang(value) ? value : DEFAULT_DICTATION_LANG;
}

export function dictationLangLabel(lang: DictationLang): string {
  return DICTATION_LANGS.find((l) => l.id === lang)!.label;
}

export function currentDictationLang(): DictationLang {
  return typeof document === 'undefined'
    ? DEFAULT_DICTATION_LANG
    : resolveDictationLang(document.documentElement.dataset.dictationLang);
}

const g = globalThis as unknown as { __charonDictationSubs?: Set<() => void> };
const subs = (g.__charonDictationSubs ??= new Set<() => void>());

export function applyDictationLang(value: unknown): void {
  const next = resolveDictationLang(value);
  if (document.documentElement.dataset.dictationLang === next) return;
  document.documentElement.dataset.dictationLang = next;
  for (const fn of subs) fn();
}

export function subscribeDictationLang(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

// ── Words into a text being edited ──────────────────────────────────────────

/** Where the words still being recognised sit in the text: `[start, end)`. */
export type SpeechSpan = { readonly start: number; readonly end: number };

/**
 * The span after the user's own edit turned `prev` into `next`: moved by an
 * edit before it, untouched by one after it, null when the edit reached into
 * it — those words are then the user's, never written over.
 */
export function moveSpan(prev: string, next: string, span: SpeechSpan): SpeechSpan | null {
  if (prev === next) return span;
  const max = Math.min(prev.length, next.length);
  let head = 0;
  while (head < max && prev[head] === next[head]) head++;
  let tail = 0;
  while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const delta = next.length - prev.length;
  if (prev.length - tail <= span.start) return { start: span.start + delta, end: span.end + delta };
  return head >= span.end ? span : null;
}

/** `words` after `before`, a space between unless punctuation wants none. */
export function glue(before: string, words: string): string {
  if (!words) return before;
  const tight = !before || /[\s([{"«'’]$/.test(before) || /^[\s,.;:!?…)\]}'’]/.test(words);
  return before + (tight ? '' : ' ') + words;
}

/**
 * `at` replaced by what was just heard: `finals` are there to stay, `interim`
 * is the guess the next result replaces (`span`, null when there is none).
 * The caret follows the words, unless the user put it elsewhere.
 */
export function spliceSpeech(text: string, at: SpeechSpan, finals: string, interim: string, caret: number): {
  text: string; span: SpeechSpan | null; caret: number;
} {
  const after = text.slice(at.end);
  const kept = glue(text.slice(0, at.start), finals);
  const heard = glue(kept, interim);
  const gap = (finals || interim) && after && !/^[\s,.;:!?…)\]}]/.test(after) ? ' ' : '';
  const next = heard + gap + after;
  return {
    text: next,
    span: interim ? { start: kept.length, end: heard.length + gap.length } : null,
    caret: caret > at.end ? caret + next.length - text.length : caret < at.start ? caret : heard.length,
  };
}
