import type { ModelPrice } from './types/api';

/**
 * Per-model token prices: parsing them, keying them, and saying them.
 *
 * Pure and client-safe, so the parser is testable against the real document and
 * the browser formats the same numbers the server stored. The fetching and
 * caching half lives in `lib/server/hub/grokPricing.ts`.
 *
 * Why a document at all: the model CATALOG carries no price, no multiplier and
 * no tier (§14.103), while Grok Build publishes `models-and-pricing.md` — listed
 * in its own `llms.txt`, plain markdown, $/million tokens per model, and which
 * models the plan includes. Parsing that
 * beats checking a table into this repo, which would keep rendering confident
 * numbers long after they stopped being true.
 */

export type PricingTable = Record<string, ModelPrice>;

/** Match a catalog display name to a doc row.
 *
 *  The two vocabularies differ in punctuation only: both meet on a lowercase
 *  alphanumeric key. */
export function priceKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * The same name with its WORDS SORTED — a fallback key.
 *
 * The two sources disagree on word ORDER for the whole Anthropic family: the
 * catalog says "Claude Sonnet 4.6", the doc says "Claude 4.6 Sonnet". That is
 * seven models silently unpriced, which looks exactly like "not
 * published". Sorting the tokens makes both spellings meet, and it can
 * only merge names built from the same words — a weaker claim than an alias
 * table, and one that needs no maintenance when the next family lands.
 */
export function sortedPriceKey(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter(Boolean)
    .sort()
    .join('');
}

/** A doc row's `(Fast)` suffix is a SEPARATE price, not a separate model — the
 *  fast lane costs 2-3x the standard one, which is the single most useful thing
 *  this table knows. Keyed apart so one model can carry both. */
export function fastPriceKey(name: string): string {
  return `${priceKey(name)}#fast`;
}

const FAST_SUFFIX = /\(\s*fast(?:\s+mode)?\s*\)/i;

function money(cell: string): number | null {
  const m = cell.replace(/[,\s]/g, '').match(/\$?(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** `* Grok 4.7 (Fast) (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M` */
const ROW = /^[*-]\s+(.+?)\s+\(([^()]+)\):\s*(input\s.+)$/;
const rate = (facts: string, name: string): number | null => {
  const cell = new RegExp(`\\b${name} ([^,]+)`).exec(facts)?.[1]?.trim();
  return !cell || cell === '-' ? null : cell === 'free' ? 0 : money(cell);
};

/** Parse the document's price lines. What stands under "Included models" draws
 *  from the plan; everything else is billed on top of it. */
export function parsePricingDoc(markdown: string): PricingTable {
  const out: PricingTable = {};
  let included = false;
  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#')) { included = /\bincluded models\b/i.test(line); continue; }
    const row = ROW.exec(line);
    if (!row) continue;
    const [, name, provider, facts] = row as unknown as [string, string, string, string];
    const input = rate(facts, 'input');
    const output = rate(facts, 'output');
    if (input === null || output === null) continue;
    const fast = FAST_SUFFIX.test(name);
    const bare = name.replace(FAST_SUFFIX, '').trim();
    const price: ModelPrice = {
      input, output, cacheRead: rate(facts, 'cache read'), cacheWrite: rate(facts, 'cache write'),
      provider, included,
    };
    // Indexed under both keys. The exact one wins on lookup; the word-sorted
    // one only ever fills a gap, and never overwrites an exact row.
    const exact = fast ? fastPriceKey(bare) : priceKey(bare);
    const loose = fast ? `${sortedPriceKey(bare)}#fast` : sortedPriceKey(bare);
    out[exact] = price;
    if (!(loose in out)) out[loose] = price;
  }
  return out;
}

/** Attach prices to one catalog entry, by display name then by id. */
export function priceFor(
  table: PricingTable, label: string, id: string,
): { price?: ModelPrice; fastPrice?: ModelPrice } {
  const hit = table[priceKey(label)] ?? table[priceKey(id)]
    ?? table[sortedPriceKey(label)] ?? table[sortedPriceKey(id)];
  const fast = table[fastPriceKey(label)] ?? table[fastPriceKey(id)]
    ?? table[`${sortedPriceKey(label)}#fast`] ?? table[`${sortedPriceKey(id)}#fast`];
  return { ...(hit ? { price: hit } : {}), ...(fast ? { fastPrice: fast } : {}) };
}

// ── Saying it ───────────────────────────────────────────────────────────────

/** `$5 in · $25 out /Mtok` — the rate line under a model.
 *
 *  `$0.5`, not `$0.50`: these are rates, and the doc's own precision is the
 *  honest one to echo — which is why the numbers are stringified as parsed
 *  rather than fixed to a width. */
export function formatPrice(p: ModelPrice | null | undefined): string | null {
  if (!p) return null;
  return `$${p.input} in · $${p.output} out /Mtok`;
}

/**
 * What the fast lane costs, as a multiplier.
 *
 * A multiplier rather than a second rate line because that is the decision:
 * "fast costs 2x" is actionable where "$4 in · $12 out" needs the reader to do
 * the division. Uses OUTPUT, which dominates a coding turn's bill.
 */
export function fastMultiplier(
  price: ModelPrice | null | undefined, fast: ModelPrice | null | undefined,
): string | null {
  if (!price || !fast || price.output <= 0) return null;
  const ratio = fast.output / price.output;
  if (!Number.isFinite(ratio) || ratio <= 1.01) return null;
  return `${Math.round(ratio * 10) / 10}x`;
}

/**
 * A coarse tier, for sorting expensive from cheap at a glance.
 *
 * The bands are round numbers on OUTPUT rate, chosen against the shipped
 * catalog so each holds a meaningful group rather than splitting it evenly:
 * a small model, a workhorse, a frontier model, and the ones that cost real
 * money to run for an hour.
 */
export function priceTier(p: ModelPrice | null | undefined): '$' | '$$' | '$$$' | '$$$$' | null {
  if (!p) return null;
  if (p.output < 5) return '$';
  if (p.output < 15) return '$$';
  if (p.output < 40) return '$$$';
  return '$$$$';
}
