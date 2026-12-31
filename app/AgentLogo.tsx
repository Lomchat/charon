'use client';
// Small per-agent-kind logo chip. Multi-agent: a session is driven by one of
// the providers declared in lib/sessionCapabilities § SESSION_PROVIDERS. Both
// the artwork path and the display name come from that registry, so a new
// backend needs no edit here — only its logo dropped under public/agents/ and
// a `.agent-logo-<id>` rule in the stylesheet.
// Used by the sidebar session cards, the chat header badge and the per-message
// chip.
import type { AgentKind } from '@/lib/types/api';
import { PROVIDERS, asSessionProvider } from '@/lib/sessionCapabilities';
import { providerName } from '@/lib/providerText';
import { accountBrandName, type AccountBrand } from '@/lib/accountGroups';

/** "Claude 2 · My endpoint": the logo's own label, for a row that speaks for
 *  it (the row's tooltip names the agent; the logo then passes `title=""`). */
export function agentLogoLabel(kind: AgentKind | null | undefined, profileNumber?: number, endpointName?: string | null): string {
  const label = `${providerName(asSessionProvider(kind))}${profileNumber && profileNumber > 1 ? ` ${profileNumber}` : ''}`;
  return endpointName ? `${label} · ${endpointName}` : label;
}

export default function AgentLogo({
  kind = 'claude', size = 16, className, title, endpointName, profileNumber,
}: {
  kind?: AgentKind | null;
  size?: number;
  className?: string;
  /** Override the tooltip; defaults to the kind's display name. `""` leaves
   *  the tooltip to the row the logo sits in. */
  title?: string;
  endpointName?: string | null;
  profileNumber?: number;
}) {
  const k = asSessionProvider(kind);
  const label = `${providerName(k)}${profileNumber && profileNumber > 1 ? ` ${profileNumber}` : ''}`;
  return (
    <span
      className={`agent-logo agent-logo-${k}${className ? ' ' + className : ''}${endpointName ? ' has-endpoint' : ''}${profileNumber && profileNumber > 1 ? ' has-profile' : ''}`}
      title={title ?? agentLogoLabel(k, profileNumber, endpointName)}
      aria-label={endpointName ? `${label} · custom endpoint: ${endpointName}` : label}
      style={{ ['--al-size' as any]: `${size}px` }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={PROVIDERS[k].logo} alt="" width={size} height={size} draggable={false} />
      {!!profileNumber && profileNumber > 1 && <span className="account-profile-badge" aria-hidden="true">{profileNumber}</span>}
      {endpointName && <svg className="endpoint-logo-badge" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 1v4m6-4v4M3 5h10v2a5 5 0 0 1-5 5v3M3 5v2a5 5 0 0 0 5 5" fill="none" stroke="currentColor" strokeWidth="2" /></svg>}
    </span>
  );
}

/** An account's mark: its provider's, or OpenCode's (an account with no agent). */
export function BrandLogo({ brand, size = 16, number }: { brand: AccountBrand; size?: number; number?: number }) {
  if (brand !== 'opencode') return <AgentLogo kind={brand} profileNumber={number} size={size} title="" />;
  const badge = !!number && number > 1;
  return (
    <span className={`agent-logo agent-logo-opencode${badge ? ' has-profile' : ''}`} aria-label={`${accountBrandName(brand)}${badge ? ` ${number}` : ''}`}
      style={{ ['--al-size' as any]: `${size}px` }}>
      <img src="/agents/opencode.svg" alt="" width={size} height={size} draggable={false} />
      {badge && <span className="account-profile-badge" aria-hidden="true">{number}</span>}
    </span>
  );
}

/** @deprecated Use `providerName` from `@/lib/providerText` — one atom, one
 *  implementation. Kept so historical imports keep resolving. */
export const agentKindLabel = providerName;
