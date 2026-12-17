// What a request would have cost at the public API price (§14.141). Pure: the
// price list comes from models.dev (catalog.ts), tokens from the ledger.

/** $ per million tokens. `tiers`: the whole request at these prices once its
 *  prompt passes `above` tokens (ascending). */
export type ModelPrice = {
  input: number; output: number; read: number; write: number;
  tiers?: Array<{ above: number; input: number; output: number; read: number; write: number }>;
};
export type RequestTokens = {
  input: number; output: number; read: number; write5m: number; write1h: number; miss: number; fast: boolean;
};
export type RequestCost = {
  input: number; output: number; read: number; write: number;
  /** The same tokens with no cache at all, and what its misses added. */
  noCache: number; miss: number;
};

/** Anthropic's fast mode bills twice the price (lib/speedCosts.ts). */
const FAST = 2;

export function requestCost(price: ModelPrice, t: RequestTokens): RequestCost {
  const prompt = t.input + t.read + t.write5m + t.write1h;
  let p: Omit<ModelPrice, 'tiers'> = price;
  for (const tier of price.tiers ?? []) if (prompt > tier.above) p = tier;
  const k = (t.fast ? FAST : 1) / 1e6;
  // A 1-hour cache write costs twice the input price (Anthropic only has them).
  const hour = 2 * p.input;
  const write = t.write1h > 0 ? hour : p.write;
  return {
    input: t.input * p.input * k,
    output: t.output * p.output * k,
    read: t.read * p.read * k,
    write: (t.write5m * p.write + t.write1h * hour) * k,
    noCache: (prompt * p.input + t.output * p.output) * k,
    miss: Math.max(0, t.miss * (write - p.read)) * k,
  };
}

// ── models.dev ───────────────────────────────────────────────────────────────

/** Whose list is the official one, by model name; then the resellers. */
const VENDORS: Array<[RegExp, string]> = [
  [/^claude/, 'anthropic'], [/^(gpt|o\d|codex|chatgpt)/, 'openai'], [/^gemini/, 'google'], [/^grok/, 'xai'],
  [/^deepseek/, 'deepseek'], [/^(mistral|codestral|devstral|magistral)/, 'mistral'],
];
const RESELLERS = ['opencode-go', 'opencode', 'openrouter', 'kilo'];

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100_000 ? v : null);

function readPrice(cost: unknown): ModelPrice | null {
  const c = cost as Record<string, unknown> | null | undefined;
  const input = num(c?.input); const output = num(c?.output);
  if (!c || input == null || !output) return null;
  const tiers = (Array.isArray(c.tiers) ? c.tiers : []).flatMap((raw) => {
    const t = raw as Record<string, any>;
    const above = typeof t?.tier?.size === 'number' && t.tier.size > 0 ? t.tier.size : null;
    const i = num(t?.input); const o = num(t?.output);
    if (t?.tier?.type !== 'context' || !above || i == null || o == null) return [];
    return [{ above, input: i, output: o, read: num(t.cache_read) ?? i, write: num(t.cache_write) ?? i }];
  }).sort((a, b) => a.above - b.above);
  return { input, output, read: num(c.cache_read) ?? input, write: num(c.cache_write) ?? input, ...(tiers.length ? { tiers } : {}) };
}

/** `claude-opus-4-5-20251101`, `deepseek/deepseek-v4`, `claude-x[1m]` → what a list may call them. */
export function modelAliases(model: string): string[] {
  const bare = model.replace(/\[[^\]]*\]$/, '');
  const leaf = bare.split('/').pop()!;
  return [...new Set([bare, leaf, leaf.replace(/-\d{8}$/, '')])];
}

export function findPrice(catalog: unknown, model: string): ModelPrice | null {
  const all = catalog as Record<string, { models?: Record<string, { cost?: unknown }> }> | null;
  if (!all || typeof all !== 'object') return null;
  const names = modelAliases(model);
  const vendor = VENDORS.find(([re]) => re.test(names[1] ?? names[0]!))?.[1];
  const order = [...(vendor ? [vendor] : []), ...RESELLERS, ...Object.keys(all)];
  for (const id of new Set(order)) {
    for (const name of names) {
      const price = readPrice(all[id]?.models?.[name]?.cost);
      if (price) return price;
    }
  }
  return null;
}
