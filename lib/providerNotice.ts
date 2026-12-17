// A provider's own non-blocking warning (Codex deprecation / config / warning
// notifications), shown as one line in the transcript. Browser-safe.

export type ProviderNotice = { provider?: string; kind?: string; summary: string; details?: string };

/** The row/frame payload ⇒ the Msg content (JSON). */
export function providerNoticeContent(ev: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const notice: ProviderNotice = {
    summary: str(ev.summary) ?? '',
    ...(str(ev.provider) ? { provider: str(ev.provider) } : {}),
    ...(str(ev.kind) ? { kind: str(ev.kind) } : {}),
    ...(str(ev.details) ? { details: str(ev.details) } : {}),
  };
  return JSON.stringify(notice);
}

/** Codex questions a resume on another model than the one the thread was
 *  recorded with. When that model is the one picked in Charon, it only repeats
 *  the user's own choice; any other model (a config.toml default) is news. */
export function isChosenModelNotice(summary: string, model: string | null): boolean {
  const resumed = /^This session was recorded with model `[^`]+` but is resuming with `([^`]+)`/.exec(summary)?.[1];
  return !!resumed && resumed === model;
}

export function parseProviderNotice(content: string): ProviderNotice | null {
  try {
    const v = JSON.parse(content) as ProviderNotice;
    return v && typeof v.summary === 'string' && v.summary ? v : null;
  } catch {
    return null;
  }
}
