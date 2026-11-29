// KaTeX and its stylesheet: a chunk of their own, loaded by `MathFormula` the
// first time a formula is on screen. `copy-tex` makes a copied selection carry
// the TeX source instead of KaTeX's doubled glyph soup (it acts only on a
// selection holding KaTeX output).
import katex from 'katex';
import 'katex/dist/katex.min.css';
import 'katex/contrib/copy-tex';

// The agent writes the TeX, so it is untrusted input: `trust` stays off (no
// `\href`, `\htmlClass`, `\includegraphics`…), sizes and macro expansion are
// capped, and a parse error draws the source in red rather than throwing.
const OPTIONS = {
  throwOnError: false,
  strict: 'ignore' as const,
  trust: false,
  maxSize: 25,
  maxExpand: 500,
  errorColor: 'var(--danger-strong)',
  output: 'htmlAndMathml' as const,
};

const CACHE_ENTRIES = 1000;
const cache = new Map<string, string | null>();

/** KaTeX's HTML for one formula; null = KaTeX refused it (shown as source). */
export function renderTex(tex: string, display: boolean): string | null {
  const key = `${display ? 'D' : 'I'}${tex}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let html: string | null;
  try {
    html = katex.renderToString(tex, { ...OPTIONS, displayMode: display });
  } catch {
    html = null;
  }
  cache.set(key, html);
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
  return html;
}
