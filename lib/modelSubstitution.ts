// Another model answers instead of the chosen one (CLAUDE.md §14.143): the
// provider's safeguards declined it (Claude, sticky for the session; Codex
// "rerouted"), or its fallback took over. Browser-safe.
//
// Judged when a model ANSWERS, never by comparing today's picker with a past
// answer: a new pick only makes it `pending`, the next answer settles it. `sameModel` alone cannot
// see a refusal behind an alias (`opus` → claude-opus-5 is "an opus"), so the
// provider's own notice outranks it.

export type ModelSubstitution = {
  /** The model that should have answered. */
  asked: string;
  /** The one that did; null = none: the turn was stopped instead. */
  got: string | null;
  /** The provider's reason, in a few words; null = it gave none. */
  why: string | null;
  /** A model was picked since, and nothing has answered yet. */
  pending?: true;
};

export function parseModelSubstitution(json: string | null | undefined): ModelSubstitution | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Partial<ModelSubstitution> | null;
    if (!v || typeof v.asked !== 'string' || !v.asked || (v.got !== null && (typeof v.got !== 'string' || !v.got))) return null;
    return { asked: v.asked, got: v.got, why: typeof v.why === 'string' && v.why ? v.why : null, ...(v.pending ? { pending: true } : {}) };
  } catch {
    return null;
  }
}

export function sameSubstitution(a: ModelSubstitution | null, b: ModelSubstitution | null): boolean {
  return a === b || (!!a && !!b && a.asked === b.asked && a.got === b.got && a.why === b.why && !a.pending === !b.pending);
}

export function shortModelName(id: string): string {
  return id.replace(/^claude-/, '');
}

/** The notification's body. */
export function substitutionText(s: ModelSubstitution & { got: string }): string {
  return `${shortModelName(s.got)} answers instead of ${shortModelName(s.asked)}${s.why ? ` (${s.why})` : ''}`;
}

/** The sidebar mark's tooltip, one fact per row; `model` = the one picked now. */
export function substitutionFacts(s: ModelSubstitution, model: string | null): string[] {
  const asked = shortModelName(s.asked);
  const category = /^safeguards: (.+)$/.exec(s.why ?? '')?.[1];
  return [
    s.got === null ? `Stopped: ${asked} declined`
      : `${shortModelName(s.got)} ${s.pending ? 'answered' : 'answers'} instead of ${asked}`,
    s.why ? `Flagged by its safeguards${category ? ` (${category})` : ''}` : 'Fallback model',
    ...(s.pending ? [`Now on ${shortModelName(model ?? 'the default model')}, no answer yet`] : []),
  ];
}
