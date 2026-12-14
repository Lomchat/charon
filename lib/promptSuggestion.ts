// The user's likely next message after a finished turn (§14.138), shown in
// grey in the empty composer; Tab writes it. Claude's CLI sends its own
// (`--prompt-suggestions`); for Codex the hub asks the agent
// (`prompt_suggestion`, a `thread/sample` on an ephemeral fork). Not a
// message: no row, no unread, no notification.

export type PromptSuggestion = {
  text: string;
  /** The final assistant row it follows: shown only while that row is the
   *  conversation's last word. */
  afterRowId: number;
  at: number;
};

export const PROMPT_SUGGESTION_MAX_CHARS = 500;

/** The providers that suggest, and the setting that turns each off
 *  ('false' = off). */
const SUGGESTION_SETTINGS = {
  claude: 'claude.prompt_suggestions',
  codex: 'codex.prompt_suggestions',
} as const;

export function promptSuggestionSetting(kind: string): (typeof SUGGESTION_SETTINGS)[keyof typeof SUGGESTION_SETTINGS] | null {
  return Object.hasOwn(SUGGESTION_SETTINGS, kind) ? SUGGESTION_SETTINGS[kind as keyof typeof SUGGESTION_SETTINGS] : null;
}

export function parsePromptSuggestion(json: string | null | undefined): PromptSuggestion | null {
  if (!json) return null;
  try {
    const r = JSON.parse(json) as Partial<PromptSuggestion>;
    if (typeof r.text !== 'string' || !r.text.trim() || typeof r.afterRowId !== 'number') return null;
    return { text: r.text, afterRowId: r.afterRowId, at: typeof r.at === 'number' ? r.at : 0 };
  } catch { return null; }
}
