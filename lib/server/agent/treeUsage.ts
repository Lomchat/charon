import 'server-only';

// A Claude turn's `tree` (ResultMessage.model_usage, sub-agents included)
// counts the whole SESSION so far — the CLI restores it on resume — never the
// turn: a turn is worth what it added. Adding trees up counted the first turn
// once per later turn.

export type TreeUsage = {
  input_tokens?: number | null; output_tokens?: number | null;
  cache_read_tokens?: number | null; cache_write_tokens?: number | null;
  cost_usd?: number | null; models?: unknown;
};
const KEYS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_usd'] as const;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** What a turn added on top of `previous` (the session's last tree). A counter
 *  that fell = a CLI that started over: the tree is the turn's own. */
export function treeTurn(previous: TreeUsage | null, tree: TreeUsage): TreeUsage {
  if (!previous || KEYS.some((k) => num(tree[k]) < num(previous[k]))) return tree;
  const out: TreeUsage = { models: tree.models };
  for (const k of KEYS) out[k] = typeof tree[k] === 'number' ? num(tree[k]) - num(previous[k]) : tree[k];
  return out;
}
