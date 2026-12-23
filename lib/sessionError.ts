import { PROVIDERS, isSessionProvider, type SessionProvider } from './sessionCapabilities';

// Durable, provider-neutral description of a blocking session error. Stored in
// session_messages with role='error': the historical table name is a
// compatibility detail, while this payload is shared by Claude and Codex.
// `interrupted`: a turn stopped on purpose (stop button, a parent's
// interrupt_sub_session) — a card, never a failure (`interruptedSessionError`).
// `refusal`: the provider's safeguards declined and no other model took over
// (`refusalSessionError`).
export type SessionErrorKind = 'authentication' | 'rate_limit' | 'transport' | 'api' | 'interrupted' | 'refusal';
export type SessionErrorAction = 'sign_in' | 'continue' | null;

export type SessionErrorPayload = {
  type: 'session_error';
  provider: SessionProvider;
  kind: SessionErrorKind;
  message: string;
  action: SessionErrorAction;
  fatal: boolean;
  /** Canonical UTC unix milliseconds; never a timezone-less wall clock. */
  resetAt: number | null;
};

const MAX_MESSAGE = 16 * 1024;

const AUTH_RE = /(?:\b(?:auth(?:entication)?|oauth|credential|unauthori[sz]ed|sign[\s-]?in|log(?:ged)?[\s-]?in)\b|\b401\b|api[ _-]?key|token[^\n]{0,80}(?:expired|invalid|revoked|missing))/i;
const LIMIT_RE = /(?:\b429\b|rate[\s_-]?limit|too many requests|quota|session limit|usage limit|limit (?:reached|exceeded)|insufficient[\s_-]?quota|credits? (?:exhausted|depleted)|billing (?:limit|quota))/i;
const TRANSPORT_RE = /(?:connection (?:closed|reset|aborted|error|timed out)|transport|stream (?:closed|disconnected|ended|failed)|network error|broken pipe|connection refused|temporar(?:y|ily) unavailable|service unavailable|\b(?:502|503|504|529)\b|overload(?:ed)?)/i;

function cleanMessage(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  return (text || 'The turn ended with an API error.').slice(0, MAX_MESSAGE);
}

/** Classify a trusted provider/SDK error, not arbitrary model prose. */
export function classifySessionError(input: {
  provider: SessionProvider;
  message?: string | null;
  turnFailure?: boolean;
  fatal?: boolean;
  hint?: string | null;
  apiStatus?: string | number | null;
  resetAt?: number | null;
  /** The provider typed this failure as something else than a login one: its
   *  prose ("max_tokens … invalid") must not sign the account out. */
  notAuth?: boolean;
}): SessionErrorPayload {
  const message = cleanMessage(input.message);
  const evidence = `${input.hint ?? ''}\n${input.apiStatus ?? ''}\n${message}`;
  const kind: SessionErrorKind = !input.notAuth && AUTH_RE.test(evidence)
    ? 'authentication'
    : LIMIT_RE.test(evidence)
      ? 'rate_limit'
      : TRANSPORT_RE.test(evidence)
        ? 'transport'
        : 'api';
  const fatal = input.fatal === true;
  const action: SessionErrorAction = kind === 'authentication'
    ? 'sign_in'
    : input.turnFailure && !fatal && kind !== 'rate_limit'
      ? 'continue'
      : null;
  return {
    type: 'session_error', provider: input.provider, kind, message, action, fatal,
    resetAt: kind === 'rate_limit' && Number.isFinite(input.resetAt) ? Math.round(input.resetAt!) : null,
  };
}

/** The card of an interrupted turn: no action, no failure. */
export function interruptedSessionError(provider: SessionProvider, by: string | null): SessionErrorPayload {
  return {
    type: 'session_error', provider, kind: 'interrupted',
    message: by ? `Interrupted by ${by}.` : 'Interrupted manually.',
    action: null, fatal: false, resetAt: null,
  };
}

/** The agent's word on a refusal that ended the turn (§14.143). */
export type DeclinedTurn = {
  model: string;
  /** "safeguards: bio" */
  why: string;
  /** The user chose to stop rather than switch models. */
  by_setting?: boolean;
  /** The provider dropped the refused message from its context. */
  withdrawn?: boolean;
};

/** The card of a turn the safeguards ended: every line is shown, no Continue
 *  (the same context would be declined again). */
export function refusalSessionError(provider: SessionProvider, d: DeclinedTurn): SessionErrorPayload {
  const model = d.model.replace(/^claude-/, '') || 'The model';
  const category = /^safeguards: (.+)$/.exec(d.why)?.[1];
  return {
    type: 'session_error', provider, kind: 'refusal',
    message: [
      `Stopped: ${model}'s safeguards flagged this conversation${category ? ` (${category})` : ''}.`,
      d.by_setting ? `No other model took over, as set in Settings › ${PROVIDERS[provider].label}.` : 'No other model could take over.',
      d.withdrawn ? 'Your last message was not kept: send it again.' : 'What was done before the stop is kept.',
      'To go on: another model here, or a new session.',
    ].join('\n'),
    action: null, fatal: false, resetAt: null,
  };
}

export function parseSessionError(value: string | null | undefined): SessionErrorPayload | null {
  if (!value) return null;
  try {
    const p = JSON.parse(value) as Partial<SessionErrorPayload>;
    if (p?.type !== 'session_error') return null;
    if (!isSessionProvider(p.provider)) return null;
    if (!['authentication', 'rate_limit', 'transport', 'api', 'interrupted', 'refusal'].includes(String(p.kind))) return null;
    if (typeof p.message !== 'string' || !p.message.trim()) return null;
    const action = p.action === 'sign_in' || p.action === 'continue' ? p.action : null;
    return {
      type: 'session_error', provider: p.provider,
      kind: p.kind as SessionErrorKind,
      message: p.message.slice(0, MAX_MESSAGE), action, fatal: p.fatal === true,
      resetAt: typeof p.resetAt === 'number' && Number.isFinite(p.resetAt) ? Math.round(p.resetAt) : null,
    };
  } catch {
    return null;
  }
}
