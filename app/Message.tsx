'use client';
import React, { memo, useCallback, useDeferredValue, useMemo, useState } from 'react';
import dynamic from '@/app/dynamic';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { AgentKind } from '@/lib/types/api';
import AgentLogo from './AgentLogo';
import { TurnLedgerLine } from './PromptCacheMarks';
import { providerName, providerText } from '@/lib/providerText';
import { apiErrorText, providerAccountLabel, type ProviderAccount } from '@/lib/providerAccounts';
import { useAccounts } from './accountsStore';
import { IconAlarm, IconBullseye, IconChatSide, IconClipboard, IconGitBranch, IconImage } from './icons';
import { hastText, hastCodeLanguage } from './hastText';
import { isClaudeAuthExpired } from '@/lib/authExpired';
import { isTurnInterrupted } from '@/lib/turnInterrupted';
import { parseSessionError, type SessionErrorPayload } from '@/lib/sessionError';
import { parseScheduledResume } from '@/lib/scheduledResume';
import { describeSchedule, parseScheduledFire, scheduledTaskBody, scheduledTaskTitle } from '@/lib/scheduledTasks';
import { parseProviderNotice } from '@/lib/providerNotice';
import { resolveResetAtMs } from '@/lib/rateLimitReset';
import { formatMessageTime, useTodayStart } from './messageTime';
import { findTextLinks, messageFileTarget, remarkCodeUrls, remarkFilePaths } from './messageLinks';
import type { MessageFileTarget } from './messageLinks';
import { rehypeTrimBlockEdges } from './rehypeTrimBlockEdges';
import { hasMathDelimiters, MATH_REMARK_PLUGINS, mathCodeKind } from './markdownMath';
import { splitMarkdownBlocks } from './markdownBlocks';
import MathFormula from './MathFormula';
import { openFileInGroup } from './fileTabs';
import { fileLinkViewUrl } from './fileViews';
import { api } from '@/lib/api';
import type { PeerPending } from '@/lib/peerPending';
import { splitQuotedLines } from './chatQuote';
import { FoldEdge, FoldLine, foldRootProps, foldText, textLines, useBubbleFold } from './bubbleFold';

// Shared desktop/mobile type defined in `./sessionTypes`. Re-exported here
// to preserve historical imports (`import { Msg } from './Message'`).
import type { Msg } from './sessionTypes';
import { settled } from './outcome';
export type { Msg };

/** Where a file link goes, for a host without Charon's explorer (the desk).
 *  No provider (the hub) = today's explorer reveal. A context, not a prop, so
 *  the shared MessageMarkdown tree cache stays host-neutral (§14.38). */
export type FileLinkHandler = {
  /** A page for this file, opened in a new browser tab; null = no page. */
  hrefFor: (file: MessageFileTarget) => string | null;
  /** A plain click on a file that has no page (`hrefFor` gave null). */
  onUnavailable?: (file: MessageFileTarget) => void;
};
export const FileLinkContext = React.createContext<FileLinkHandler | null>(null);

// Stable plugin/component identities. Besides avoiding small allocations on
// every bubble render, this lets react-markdown reuse more of its processing
// setup for completed messages.
export const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkCodeUrls];
const MermaidDiagram = dynamic(() => import('./MermaidDiagram'), {
  ssr: false,
  loading: () => <p className="mermaid-status" role="status">Rendering diagram…</p>,
});
export const MARKDOWN_REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeTrimBlockEdges,
  // `math` = a `$$` display or a ```math fence: CodeBlock draws it, never hljs.
  [rehypeHighlight, { detect: true, ignoreMissing: true, plainText: ['math'] }],
];
// An `http:` image on the `https:` hub is mixed content: the browser upgrades it
// to https and, when the host speaks only plain HTTP, draws a broken icon. A
// link still opens it (a top-level navigation is not mixed content). Never
// proxy it through the hub: an agent-written URL would make the hub fetch it.
export function MarkdownImage({ src, alt, ...props }: React.ComponentProps<'img'>) {
  if (typeof src === 'string' && /^http:\/\//i.test(src.trim())
    && typeof window !== 'undefined' && window.location.protocol === 'https:') {
    return (
      <a className="md-img-blocked" href={src} target="_blank" rel="noopener noreferrer"
        title="Open the image in a new tab — plain HTTP: this HTTPS page cannot show it">
        <IconImage /><span>{alt || 'image'}</span><span className="md-img-blocked-note">http · open</span>
      </a>
    );
  }
  return <img {...props} src={src} alt={alt ?? ''} />;
}

// Inline math (`markdownMath.ts`) arrives as a classed `code`; any other code
// renders as it always did.
function MarkdownCode({ node, ...props }: React.ComponentProps<'code'> & { node?: unknown }) {
  const math = mathCodeKind(props.className);
  return math ? <MathFormula tex={hastText(node)} display={math === 'display'} /> : <code {...props} />;
}

export const MARKDOWN_COMPONENTS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']> = {
  pre: CodeBlock,
  code: MarkdownCode,
  img: ({ node: _node, ...props }) => <MarkdownImage {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="md-table-scroll" role="region" aria-label="Scrollable table" tabIndex={0}>
      <table {...props} />
    </div>
  ),
};

type Props = {
  m: Msg;
  vpsId?: string;
  cwd?: string | null;
  streaming?: boolean;
  // If provided, the tool_result linked to this tool_use is rendered inline below (⎿ style)
  attachedResult?: Msg;
  // TRUE when this session can still produce a tool_result — i.e. a turn is in
  // flight. A tool_use with no result is only "running" while that holds: once
  // the session is idle, the turn that owned it is over and the result can
  // never come (the CLI was restarted, slept or killed under it, §14.91). The
  // parent computes it per message, so only the unresolved tool cards see the
  // value flip (memo, §14.38).
  orphaned?: boolean;
  // Which backend produced this session (Claude vs Codex). Drives the small
  // per-message agent logo next to the model chip so it's clear who's speaking.
  kind?: AgentKind;
  // Opens the sign-in modal for this session's account. Given ONLY to the
  // newest row, when it IS an auth-expiry error (§14.65): with `currentAccount`,
  // `onContinue` and `onContinueWithAccount` it draws that error's remedy
  // (`AuthExpiredCta`). MUST be a stable reference (memo, §14.38).
  onReauth?: () => void;
  // Sends "Continue" to this session. Rendered as a CTA under an assistant
  // bubble that IS the CLI's "connection closed mid-response" report (§14.68),
  // so resuming a turn the transport cut is one click instead of retyping.
  // The parent hands it ONLY to the last visible message (an interruption in
  // the middle of the history has already been dealt with) and never while a
  // turn is running. MUST be a stable reference (memo, §14.38).
  onContinue?: () => void;
  onScheduleResume?: () => Promise<void>;
  onCancelScheduledResume?: (scheduleId: string) => Promise<void>;
  // Usage-limit or auth error, newest row: switch this session to another hub
  // account and continue there (§14.115). `currentAccount` = the one that hit
  // it (or the VPS's own login: not a hub account id).
  onContinueWithAccount?: (accountId: string) => Promise<void>;
  currentAccount?: string;
  peerSessionId?: string | null;
  onOpenPeerSession?: (sessionId: string) => void;
  onPeerRequestHover?: (messageId: string | null) => void;
  onPeerRequestJump?: (messageId: string) => void;
  // A message traded with another session (§14.93): agent talk, not for the
  // reader, folded until opened.
  foldsByDefault?: boolean;
  // Set on the ONE bubble that shows the session's unread finish (§14.47):
  // it pulses like the sidebar card — green, red for a failed turn — until
  // the user acts on the session (SessionView reads it), leaves it or sends.
  finishCue?: 'unread' | 'error' | null;
  // A persisted user row: fork the conversation just BEFORE it (ForkModal).
  // MUST be a stable reference (memo, §14.38).
  onForkFrom?: (m: Msg) => void;
};

/** The bubble class of an unread finish (`.finish-cue`, app.css). */
function finishCueClass(cue: Props['finishCue']): string {
  return cue ? ` finish-cue${cue === 'error' ? ' is-error' : ''}` : '';
}

// The roles drawn by Message's own bubble below (the others have their own component).
const TEXT_BUBBLE_ROLES = new Set(['user', 'assistant', 'external', 'peer_status']);

function Message({ m, vpsId, cwd, streaming = false, attachedResult, kind = 'claude', onReauth, onContinue, onScheduleResume, onCancelScheduledResume, onContinueWithAccount, currentAccount, orphaned = false, peerSessionId, onOpenPeerSession, onPeerRequestHover, onPeerRequestJump, foldsByDefault = false, finishCue, onForkFrom }: Props) {
  const foldKey = TEXT_BUBBLE_ROLES.has(m.role) && !streaming ? m.id : null;
  const isFolded = useBubbleFold(foldKey, foldsByDefault);
  if (m.role === 'tool_use') return <ToolUseCard m={m} attachedResult={attachedResult} orphaned={orphaned} />;
  if (m.role === 'tool_result') return <ToolResultCard m={m} />;
  if (m.role === 'event' || m.role === 'edit_snapshot') return null;
  // user_question and exit_plan_request are already represented by the
  // AskUserQuestion / ExitPlanMode tool_use above — we don't render the raw duplicate.
  if (m.role === 'user_question' || m.role === 'exit_plan_request') return null;
  if (m.role === 'thinking') return <ThinkingBubble m={m} />;
  if (m.role === 'compaction') return <CompactionMarker m={m} kind={kind} finishCue={finishCue} />;
  if (m.role === 'scheduled_fire') return <ScheduledFireBubble m={m} />;
  if (m.role === 'provider_notice') return <ProviderNoticeMarker m={m} kind={kind} />;
  if (m.role === 'side') return <SideBubble m={m} vpsId={vpsId} cwd={cwd} />;
  if (m.role === 'forkpoint') return <ForkMarker m={m} />;
  if (m.role === 'plan') return <PlanCard m={m} />;
  if (m.role === 'scheduled_resume') {
    const scheduled = parseScheduledResume(m.content);
    return scheduled ? <ScheduledResumeMessage m={m} scheduled={scheduled} onCancel={onCancelScheduledResume} /> : null;
  }
  // Low-level Codex lifecycle signals used to render as expandable raw-JSON
  // cards. They are session state, not conversation, and are now deliberately
  // absent from the transcript (old cached rows included).
  if (m.role === 'activity') return null;
  if (m.role === 'error') {
    const parsed = parseSessionError(m.content);
    const error = parsed ?? {
      type: 'session_error', provider: kind, kind: 'api', message: m.content,
      action: null, fatal: false, resetAt: null,
    } satisfies SessionErrorPayload;
    return <SessionErrorLine m={m} error={error} onReauth={onReauth} onContinue={onContinue} onScheduleResume={onScheduleResume}
      onContinueWithAccount={onContinueWithAccount} currentAccount={currentAccount} finishCue={finishCue} />;
  }

  // Borderless until `stop` names the final answer (S2): a live bubble is
  // intermediate whatever it turns out to be; legacy NULL rows stay bordered.
  const isAssistant = m.role === 'assistant';
  // Peer inputs keep the input bubble but identify their sender by handle.
  const isExternal = m.role === 'external';
  const isPeerStatus = m.role === 'peer_status';
  // A reply (received, or the answer this session sent) points UP to its request;
  // a sent message that got one points DOWN to the reply.
  const requestId = isExternal || isAssistant ? m.replyTo ?? null : null;
  const replyId = isPeerStatus && m.peerStatus === 'replied' ? m.peerReplyId ?? null : null;
  const isPeerReply = isAssistant && !!requestId;
  const peerStatusLabel = m.peerStatus === 'accepted' ? 'accepted'
    : m.peerStatus === 'processing' ? 'processing'
    : m.peerStatus === 'replied' ? 'replied'
    : m.peerStatus === 'delivered' ? 'delivered'
    : m.peerStatus === 'timed_out' ? 'timed out'
    : m.peerStatus === 'failed' ? 'failed' : null;
  return (
    <div
      className={`bubble role-${m.role}${isPeerReply ? ' peer-reply' : ''}${isAssistant && (m.assistantFinal === 0 || streaming) ? ' intermediate' : ''}${streaming ? ' streaming' : ''}${finishCueClass(finishCue)}${isFolded ? ' is-folded' : ''}${m.substitutedFor ? ' is-substituted' : ''}`}
      data-msg-role={m.role}
      data-peer-message-id={m.messageId ?? (isExternal ? m.id : undefined)}
      {...foldRootProps(foldKey, foldsByDefault)}
    >
      {foldKey && <FoldEdge isFolded={isFolded} />}
      <header className="bubble-h">
        <span className="tag">{isPeerStatus ? 'sent' : isExternal ? 'received' : m.role}</span>
        {isExternal && (
          <PeerSessionLink sessionId={peerSessionId} onOpen={onOpenPeerSession}
            title={m.from ? `Open sender session @${m.from}` : 'Sent by another session'}>
            {m.from ? `from @${m.from}` : 'from peer session'}
          </PeerSessionLink>
        )}
        {isExternal && m.fromProvider && (
          <AgentLogo kind={m.fromProvider} size={12} className="bubble-agent-logo" />
        )}
        {isPeerStatus && (
          <PeerSessionLink sessionId={peerSessionId} onOpen={onOpenPeerSession} title="Open recipient session">
            {m.peerTarget ? `to @${m.peerTarget}` : 'to peer session'}
          </PeerSessionLink>
        )}
        {isPeerStatus && m.fromProvider && (
          <AgentLogo kind={m.fromProvider} size={12} className="bubble-agent-logo" />
        )}
        {isPeerStatus && peerStatusLabel && (
          replyId
            ? <PeerJumpLink targetId={replyId} className="peer-state replied" title="Show the reply"
              onHover={onPeerRequestHover} onJump={onPeerRequestJump}>replied ↓</PeerJumpLink>
            : m.peerStatus === 'processing' && m.peerPending
              ? <PeerHeldState pending={m.peerPending} />
              : <span className={`peer-state ${m.peerStatus}`}>{peerStatusLabel}</span>
        )}
        {requestId && (
          <PeerJumpLink targetId={requestId} className="from-chip" title="Show the original message"
            onHover={onPeerRequestHover} onJump={onPeerRequestJump}>↑ reply to</PeerJumpLink>
        )}
        {/* Per-message agent attribution (assistant only): a small Claude/Codex
            logo so it's always clear which backend is speaking, next to the
            API-confirmed model id (from AssistantMessage.model, NOT the model's
            own self-identification). The chip is absent on messages persisted
            before the feature / on old agents — the logo still shows. */}
        {isAssistant && (
          <AgentLogo kind={kind} size={12} className="bubble-agent-logo" />
        )}
        {isAssistant && m.model && (
          <span className={`model-chip${m.substitutedFor ? ' is-substituted' : ''}`}
            title={m.substitutedFor
              ? `${m.model} answered instead of ${m.substitutedFor}`
              : `API-confirmed model for this message: ${m.model}`}>
            {m.substitutedFor && <><s>{m.substitutedFor}</s> → </>}{m.model}
          </span>
        )}
        {foldKey && isFolded && <FoldLine foldKey={foldKey} text={foldText(m.content)}
          lines={foldsByDefault ? textLines(m.content) : undefined} />}
        {m.createdAt > 0 && (
          <span className="bubble-h-meta">
            {m.edited && <span className="bubble-edited" title="Edited history">edited</span>}
            <MessageTime ts={m.createdAt} />
            <CopyMessageButton content={m.content} />
          </span>
        )}
      </header>
      {isAssistant && m.turnUsage && <TurnLedgerLine ledger={m.turnUsage} provider={kind} />}
      <div className="content md">
        {isAssistant && streaming ? (
          <StreamingMarkdown content={m.content} vpsId={vpsId} cwd={cwd} />
        ) : isAssistant || isExternal || isPeerStatus ? (
          // A peer's message, and the one this session sent, are agent-written
          // Markdown like an answer.
          <MessageMarkdown content={m.content} vpsId={vpsId} cwd={cwd} />
        ) : (
          <span>{m.role === 'user'
            ? <QuotedText text={m.content} vpsId={vpsId} cwd={cwd} />
            : <LinkifiedText text={m.content} vpsId={vpsId} cwd={cwd} />}</span>
        )}
      </div>
      {isPeerStatus && m.peerError && (
        <div className="peer-error">{m.peerError}</div>
      )}
      {/* Bottom mirror of the header's date/time + copy — the same info at
          the end of a long message, so a reader doesn't have to scroll back
          up to see when it was sent or to copy it. */}
      {m.createdAt > 0 && (
        <footer className="bubble-f">
          {onForkFrom && (
            <button type="button" className="bubble-copy-btn bubble-fork-btn" onClick={() => onForkFrom(m)}
              title="Fork before this message" aria-label="Fork before this message"><IconGitBranch /></button>
          )}
          <MessageTime ts={m.createdAt} />
          <CopyMessageButton content={m.content} />
        </footer>
      )}
      {isAssistant && onReauth && kind === 'claude' && isClaudeAuthExpired(m.content) && (
        <AuthExpiredCta provider="claude" current={currentAccount ?? ''} onReauth={onReauth} onContinue={onContinue}
          onContinueWithAccount={onContinueWithAccount} />
      )}
      {isAssistant && onContinue && isTurnInterrupted(m.content, m.model) && (
        <ContinueCta onContinue={onContinue} />
      )}
    </div>
  );
}

function PeerSessionLink({ sessionId, onOpen, title, children, className = 'from-chip' }: {
  sessionId?: string | null; onOpen?: (id: string) => void;
  title: string; children: React.ReactNode; className?: string;
}) {
  if (!sessionId) return <span className={className} title={title}>{children}</span>;
  return <a className={`${className} peer-session-link`} href={`/?session=${encodeURIComponent(sessionId)}`}
    title={title} onClick={(event) => {
      if (!onOpen || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onOpen(sessionId);
    }}>{children}</a>;
}

/** Held (§14.93): the recipient's turn is over, what it started still runs —
 *  the answer comes once it ends. */
function PeerHeldState({ pending }: { pending: PeerPending }) {
  const bg = pending.backgroundTasks ?? 0;
  const facts = [
    bg ? `${bg} background task${bg === 1 ? '' : 's'}` : null,
    pending.waitingOn?.length ? `Waiting on ${pending.waitingOn.join(', ')}` : null,
    pending.subSessionsStarting ? `${pending.subSessionsStarting} sub-session${pending.subSessionsStarting === 1 ? '' : 's'} starting` : null,
  ].filter((f): f is string => !!f);
  return (
    <span className="peer-state held" title={`Answer once done\n${facts.join('\n')}`}>
      {bg ? 'background' : 'waiting'}
      {bg > 0 && <span className="peer-held-n">{bg}</span>}
      {pending.waitingOn?.map((h) => <span key={h} className="peer-held-h">{h}</span>)}
    </span>
  );
}

/** A jump to another peer bubble of this chat (`data-peer-message-id`):
 *  hover lights it, a click scrolls to it. */
function PeerJumpLink({ targetId, className, title, onHover, onJump, children }: {
  targetId: string; className: string; title: string;
  onHover?: (id: string | null) => void; onJump?: (id: string) => void; children: React.ReactNode;
}) {
  return <button type="button" className={`${className} peer-request-link`}
    title={title} onMouseEnter={() => onHover?.(targetId)}
    onMouseLeave={() => onHover?.(null)} onFocus={() => onHover?.(targetId)}
    onBlur={() => onHover?.(null)} onClick={() => onJump?.(targetId)}>{children}</button>;
}

// Memoized on its three strings: a bubble re-render (a new prop on <Message>)
// must not re-run remark/rehype + language detection on unchanged text.
// Rendered Markdown by (vps, cwd, text): a bubble remounted by a session
// switch reuses its tree instead of parsing and highlighting again — most of
// a switch's cost (§14.38). The output depends on nothing else (the plugins
// and components below derive from vps + cwd), and a completed message's text
// IS its version. LRU, bounded in entries and in source characters.
const MD_CACHE_ENTRIES = 400;
const MD_CACHE_CHARS = 2_000_000;
const MD_CACHEABLE_CHARS = 100_000;
const mdGlobals = globalThis as unknown as { __charonMarkdownCache?: { map: Map<string, { el: React.ReactElement; chars: number }>; chars: number } };
const mdCache = (mdGlobals.__charonMarkdownCache ??= { map: new Map(), chars: 0 });
function cachedMarkdown(key: string, chars: number, render: () => React.ReactElement): React.ReactElement {
  const hit = mdCache.map.get(key);
  if (hit) {
    mdCache.map.delete(key);
    mdCache.map.set(key, hit);
    return hit.el;
  }
  const el = render();
  if (chars <= MD_CACHEABLE_CHARS) {
    mdCache.map.set(key, { el, chars });
    mdCache.chars += chars;
    for (const [k, v] of mdCache.map) {
      if (mdCache.map.size <= MD_CACHE_ENTRIES && mdCache.chars <= MD_CACHE_CHARS) break;
      mdCache.map.delete(k);
      mdCache.chars -= v.chars;
    }
  }
  return el;
}

// The open tail of a streaming answer (§14.17): no language auto-detection
// (every grammar, per commit), and a mermaid/math fence stays source till its
// block closes — no diagram or formula redrawn from half a text.
const LIVE_REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeTrimBlockEdges,
  [rehypeHighlight, { detect: false, ignoreMissing: true, plainText: ['math'] }],
];
function LiveCodeBlock(props: React.ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const language = hastCodeLanguage(props.node);
  if (language !== 'mermaid' && language !== 'math') return <CodeBlock {...props} />;
  const { node: _node, children, ...rest } = props;
  return <div className="code-block"><pre {...rest}>{children}</pre></div>;
}

/** A streaming answer as Markdown: its closed blocks render once each (memo),
 *  only the open tail is parsed again per commit (markdownBlocks.ts). None of
 *  it enters the tree cache: `stop` renders the whole text once. */
function StreamingMarkdown({ content, vpsId, cwd }: { content: string; vpsId?: string; cwd?: string | null }) {
  // Lower priority than input: a burst of text never delays a keystroke.
  const text = useDeferredValue(content);
  const { closed, tail } = useMemo(() => splitMarkdownBlocks(text), [text]);
  return <>
    {closed.map((block, i) => <MessageMarkdown key={i} content={block} vpsId={vpsId} cwd={cwd} live="block" />)}
    {tail && <MessageMarkdown key="tail" content={tail} vpsId={vpsId} cwd={cwd} live="tail" />}
  </>;
}

export const MessageMarkdown = memo(function MessageMarkdown({ content, vpsId, cwd, live }: {
  content: string; vpsId?: string; cwd?: string | null;
  /** A piece of a streaming answer (StreamingMarkdown): never cached. */
  live?: 'block' | 'tail';
}) {
  // Bare paths become explorer links too — only where a VPS can open them.
  // Math parsing only for a text that holds a delimiter (markdownMath.ts).
  const math = hasMathDelimiters(content);
  const remarkPlugins = useMemo<NonNullable<React.ComponentProps<typeof ReactMarkdown>['remarkPlugins']>>(
    () => {
      const plugins: NonNullable<React.ComponentProps<typeof ReactMarkdown>['remarkPlugins']> = vpsId
        ? [...MARKDOWN_REMARK_PLUGINS, [remarkFilePaths, { accept: (href: string) => !!messageFileTarget(href, vpsId, cwd) }]]
        : MARKDOWN_REMARK_PLUGINS;
      return math ? [...plugins, ...MATH_REMARK_PLUGINS] : plugins;
    },
    [vpsId, cwd, math],
  );
  const urlTransform = useCallback<NonNullable<React.ComponentProps<typeof ReactMarkdown>['urlTransform']>>(
    (url, key) => (key === 'href' || key === 'src') && messageFileTarget(url, vpsId, cwd) ? url : defaultUrlTransform(url),
    [vpsId, cwd],
  );
  const tail = live === 'tail';
  const components = useMemo(() => ({
    ...MARKDOWN_COMPONENTS,
    ...(tail ? { pre: LiveCodeBlock } : null),
    a: ({ node: _node, ...props }: React.ComponentProps<'a'> & { node?: unknown }) => (
      <MessageLink {...props} vpsId={vpsId} cwd={cwd} />
    ),
    // `![](/root/shot.png)` names a file ON THE VPS: the hub origin has no
    // such URL, so it is read through the cookie-authed file route, like the
    // Markdown file view does (inline MIME = the route's extension allow-list).
    img: ({ node: _node, src, ...props }: React.ComponentProps<'img'> & { node?: unknown }) => {
      const file = typeof src === 'string' ? messageFileTarget(src, vpsId, cwd) : null;
      const url = file ? api.fsFileUrl(file.vpsId, file.root, file.path, { inline: true }) : src;
      return <MarkdownImage {...props} src={url} loading="lazy" />;
    },
  }), [vpsId, cwd, tail]);
  // react-markdown's sync `Markdown` is a plain function (no hooks): its tree
  // can be computed here and kept.
  return useMemo(() => {
    const render = () => ReactMarkdown({
      children: content, remarkPlugins, rehypePlugins: tail ? LIVE_REHYPE_PLUGINS : MARKDOWN_REHYPE_PLUGINS, components, urlTransform,
    });
    return live ? render() : cachedMarkdown(`${vpsId ?? ''}\u0000${cwd ?? ''}\u0000${content}`, content.length, render);
  }, [content, vpsId, cwd, live, tail, remarkPlugins, components, urlTransform]);
});

/** YOUR bubble's body, where `> ` lines (a quote made from the chat,
 *  chatQuote.ts) render as a quote block. Spans
 *  only: this sits inside the bubble's inline wrapper; `.msg-quote` is
 *  display:block. */
function QuotedText({ text, vpsId, cwd }: { text: string; vpsId?: string; cwd?: string | null }) {
  const segs = useMemo(() => splitQuotedLines(text), [text]);
  if (!segs.some((x) => x.quote)) return <LinkifiedText text={text} vpsId={vpsId} cwd={cwd} />;
  return <>{segs.map((x, i) => x.quote
    ? <span key={i} className="msg-quote"><LinkifiedText text={x.text} vpsId={vpsId} cwd={cwd} /></span>
    : <LinkifiedText key={i} text={x.text} vpsId={vpsId} cwd={cwd} />)}</>;
}

/** Plain text (your bubble, an agent's question): web URLs, and file
 *  paths where a VPS can open them. */
export function LinkifiedText({ text, vpsId, cwd }: { text: string; vpsId?: string; cwd?: string | null }) {
  const parts = useMemo(() => {
    const hits = findTextLinks(text, vpsId ? (href) => !!messageFileTarget(href, vpsId, cwd) : undefined);
    if (!hits.length) return null;
    const nodes: React.ReactNode[] = [];
    let at = 0;
    for (const h of hits) {
      if (h.start > at) nodes.push(text.slice(at, h.start));
      nodes.push(
        <MessageLink key={h.start} className={h.kind === 'path' ? 'file-path-link' : undefined}
          href={h.href} vpsId={vpsId} cwd={cwd}>
          {text.slice(h.start, h.end)}
        </MessageLink>,
      );
      at = h.end;
    }
    if (at < text.length) nodes.push(text.slice(at));
    return nodes;
  }, [text, vpsId, cwd]);
  return <>{parts ?? text}</>;
}

export function MessageLink({ href, vpsId, cwd, ...props }: React.ComponentProps<'a'> & {
  vpsId?: string; cwd?: string | null;
}) {
  const links = React.useContext(FileLinkContext);
  // Its address was dropped (a scheme react-markdown refuses): an empty href
  // would open this very page.
  if (!href) return <span className={props.className} title={props.title}>{props.children}</span>;
  const file = messageFileTarget(href, vpsId, cwd);
  if (!file) return <a {...props} href={href} target="_blank" rel="noopener noreferrer" />;
  const abs = `${file.root.replace(/\/$/, '')}/${file.path}${file.line ? `:${file.line}` : ''}`;
  if (links) {
    const url = links.hrefFor(file);
    if (url) return <a title={abs} {...props} href={url} target="_blank" rel="noopener" />;
    return <a title={abs} {...props} href={href}
      onClick={(e) => { e.preventDefault(); links.onUnavailable?.(file); }} />;
  }
  // A line means the source at that line; a bare file is opened to be READ:
  // HTML live, Markdown rendered, when the file has such a view. It opens
  // in THIS session's tab group, wherever it lives (fileTabs.ts).
  const openInExplorer = () => void openFileInGroup({
    vpsId: file.vpsId, group: cwd || file.root, abs: `${file.root.replace(/\/$/, '')}/${file.path}`,
    line: file.line, view: file.line ? undefined : 'rendered', pin: false, offerRoot: !!cwd,
  });
  // A plain (or Alt) click is the explorer's. What a browser does with a link
  // on its own (middle click, Ctrl/Cmd/Shift-click, its menu, copy address)
  // gets the file's `/view` page, the pane's New tab. No page (`~/…`): a
  // middle click is the explorer's too, never a dead URL.
  const page = fileLinkViewUrl(file);
  return <a title={`Open ${abs} in the explorer`} {...props} href={page ?? href}
    target={page ? '_blank' : undefined} rel={page ? 'noopener' : undefined}
    onClick={(event) => {
      if (page && (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey)) return;
      event.preventDefault();
      openInExplorer();
    }}
    onAuxClick={page ? undefined : (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      openInExplorer();
    }} />;
}

/** Longest error said on the line itself; the rest is one click away. */
const ERROR_LINE_MAX = 180;

/** THE look of every error in the chat: a line across the column, like a
 *  provider's notice, never a bubble (nobody said it). The remedy, if any,
 *  sits under it. */
function SessionErrorLine({ m, error, onReauth, onContinue, onScheduleResume, onContinueWithAccount, currentAccount, finishCue }: {
  m: Msg;
  error: SessionErrorPayload;
  finishCue?: Props['finishCue'];
  onReauth?: () => void;
  onContinue?: () => void;
  onScheduleResume?: () => Promise<void>;
  onContinueWithAccount?: (accountId: string) => Promise<void>;
  currentAccount?: string;
}) {
  const [first, ...rest] = error.message.trim().split('\n');
  const headline = first.length > ERROR_LINE_MAX ? `${first.slice(0, ERROR_LINE_MAX).trimEnd()}…` : first.replace(/\.$/, '');
  // A refusal's other lines are the hub's, for the user: shown as they are.
  const facts = error.kind === 'refusal' ? rest : [];
  const hasDetails = !facts.length && (rest.length > 0 || first.length > ERROR_LINE_MAX);
  const resetAt = error.kind === 'rate_limit' ? resolveResetAtMs(error.resetAt, error.message) : null;
  return (
    <div className={`compaction-marker provider-notice is-error${finishCueClass(finishCue)}`} data-msg-role="error" role="note">
      <div className="cm-label">
        <span title={m.createdAt > 0 ? new Date(m.createdAt * 1000).toLocaleString() : undefined}>
          ⚠ {providerName(error.provider)} · {headline}
        </span>
        {facts.map((line) => <div key={line} className="pn-fact">{line}</div>)}
        {hasDetails && <details className="pn-details"><summary>details</summary>{error.message}</details>}
        {error.action === 'sign_in' && onReauth && (
          <AuthExpiredCta provider={error.provider} current={currentAccount ?? ''} onReauth={onReauth} onContinue={onContinue}
            onContinueWithAccount={onContinueWithAccount} />
        )}
        {error.action === 'continue' && onContinue && <ContinueCta onContinue={onContinue} bare />}
        {error.kind === 'rate_limit' && onContinueWithAccount && (
          <ContinueWithAccountCta provider={error.provider} current={currentAccount ?? ''} onPick={onContinueWithAccount} />
        )}
        {resetAt && onScheduleResume && (
          <ScheduleResumeCta resetAt={resetAt} onSchedule={onScheduleResume} />
        )}
      </div>
    </div>
  );
}

/** The provider's signed-in hub accounts other than `current`, least used
 *  first when their gauges are known: who can take a session over (§14.115). */
function useTakeoverAccounts(provider: AgentKind, current: string): ProviderAccount[] {
  const { data } = useAccounts();
  const load = (id: string) => {
    const u = data.usage[id];
    return Math.max(u?.fiveHour?.utilization ?? 0, u?.sevenDay?.utilization ?? 0);
  };
  return data.accounts.filter((a) => a.provider === provider && a.id !== current && a.status !== 'expired')
    .sort((a, b) => load(a.id) - load(b.id));
}

/** One "Continue with <account>" button per account (switch, then Continue). */
function TakeoverButtons({ provider, accounts, onPick }: {
  provider: AgentKind; accounts: ProviderAccount[]; onPick: (accountId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return <>
    {accounts.map((a) => (
      <button key={a.id} type="button" className="wiz-btn primary" disabled={!!busy} onClick={async () => {
        setBusy(a.id); setError(null);
        try { await onPick(a.id); } catch (e) { setError(apiErrorText(e)); setBusy(null); }
      }}>
        {busy === a.id ? 'switching…' : `Continue with ${providerAccountLabel(providerName(provider), a)}`}
      </button>
    ))}
    {error && <span className="runtime-choice-error" role="alert">{error}</span>}
  </>;
}

/** "Continue with <account>" under a usage-limit error (§14.115). */
function ContinueWithAccountCta({ provider, current, onPick }: {
  provider: AgentKind; current: string; onPick: (accountId: string) => Promise<void>;
}) {
  const others = useTakeoverAccounts(provider, current);
  if (!others.length) return null;
  return (
    <div className="bubble-continue continue-with-account">
      <span>Another account can take over — same conversation:</span>
      <TakeoverButtons provider={provider} accounts={others} onPick={onPick} />
    </div>
  );
}

/** The auth-expiry remedy (§14.65), on the newest such row only. It depends on
 *  the login the session runs on (§14.115): its hub account signed out ⇒ sign
 *  it in again; still signed in ⇒ the hub re-sent the token, Continue. A
 *  session never moved to a hub account runs on the VPS's own login, which a
 *  sign-in does NOT fix (it signs a hub account in, the session stays put) ⇒
 *  the accounts that can take over, sign-in only when there is none. */
function AuthExpiredCta({ provider, current, onReauth, onContinue, onContinueWithAccount }: {
  provider: AgentKind; current: string; onReauth: () => void; onContinue?: () => void;
  onContinueWithAccount?: (accountId: string) => Promise<void>;
}) {
  const { data } = useAccounts();
  const others = useTakeoverAccounts(provider, current);
  const own = data.accounts.find((a) => a.provider === provider && a.id === current);
  const signedIn = !!own && own.status !== 'expired';
  const canMove = !!onContinueWithAccount && others.length > 0 && !signedIn;
  const on = own ? { account: providerAccountLabel(providerName(provider), own), signedIn } : null;
  return (
    <div className="bubble-reauth">
      <span>{providerText.signInExpired(provider, on, canMove)}</span>
      {signedIn
        ? onContinue && <button type="button" className="wiz-btn primary" onClick={onContinue}>Continue</button>
        : (own || !canMove) && (
          <button type="button" className="wiz-btn primary" onClick={onReauth}>
            {own ? 'Sign in again' : providerText.signInAction(provider)}
          </button>
        )}
      {canMove && <TakeoverButtons provider={provider} accounts={others} onPick={onContinueWithAccount!} />}
    </div>
  );
}

function formatReset(instant: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium', timeStyle: 'long',
  }).format(new Date(instant));
}

function ScheduleResumeCta({ resetAt, onSchedule }: { resetAt: number; onSchedule: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'saving' | 'error'>('idle');
  return (
    <div className="bubble-continue scheduled-resume-cta">
      <span>The limit resets at {formatReset(resetAt)}. Charon will wait an extra two minutes before sending.</span>
      <button type="button" className="wiz-btn primary" disabled={state === 'saving'} onClick={async () => {
        setState('saving');
        try { await onSchedule(); } catch { setState('error'); }
      }}>
        {state === 'saving' ? 'scheduling…' : state === 'error' ? 'retry scheduling' : 'Resume after reset'}
      </button>
    </div>
  );
}

function ScheduledResumeMessage({ m, scheduled, onCancel }: {
  m: Msg;
  scheduled: NonNullable<ReturnType<typeof parseScheduledResume>>;
  onCancel?: (scheduleId: string) => Promise<void>;
}) {
  const [cancelling, setCancelling] = useState(false);
  const isFolded = useBubbleFold(m.id);
  const label = scheduled.status === 'sent' ? 'automatic resume sent'
    : scheduled.status === 'sending' ? 'sending automatic resume…'
    : scheduled.status === 'cancelled' ? 'automatic resume cancelled'
    : scheduled.attempts ? 'automatic resume retry scheduled' : 'automatic resume scheduled';
  return (
    <div className={`bubble role-scheduled-resume${isFolded ? ' is-folded' : ''}`} data-msg-role="scheduled_resume"
      {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h">
        <span className="tag">scheduled</span>
        {isFolded && <FoldLine foldKey={m.id} text={`${label} — “${scheduled.content}”`} />}
        {m.createdAt > 0 && <MessageTime ts={m.createdAt} />}
      </header>
      <div className="content">
        <strong>{label}</strong>
        {scheduled.status === 'scheduled' && <span> for {formatReset(scheduled.runAt)}</span>}
        {scheduled.status === 'sent' && scheduled.sentAt && <span> at {formatReset(scheduled.sentAt)}</span>}
        <div className="scheduled-resume-prompt">“{scheduled.content}”</div>
        {scheduled.lastError && <div className="scheduled-resume-error">Last attempt failed: {scheduled.lastError}</div>}
      </div>
      {scheduled.status === 'scheduled' && onCancel && (
        <button type="button" className="wiz-btn" disabled={cancelling} onClick={async () => {
          setCancelling(true);
          await settled(() => onCancel(scheduled.scheduleId));
          setCancelling(false);
        }}>{cancelling ? 'cancelling…' : 'Cancel'}</button>
      )}
    </div>
  );
}

// "The turn was cut mid-response" affordance (§14.68). Its own component
// because <Message> returns early for the non-bubble roles — a useState at the
// top of Message would break the rules of hooks.
//
// The button disables itself on click and is NOT re-enabled: `send` is
// optimistic (it appends the user bubble + flips the status to 'thinking'
// synchronously), so the parent stops passing `onContinue` a tick later and
// this whole node unmounts. The flag only has to cover the double-click window.
/** `bare`: under an error line, which said what happened: the button alone. */
function ContinueCta({ onContinue, bare = false }: { onContinue: () => void; bare?: boolean }) {
  const [sent, setSent] = useState(false);
  return (
    <div className="bubble-continue">
      {!bare && <span>The connection dropped mid-answer — this turn stopped early.</span>}
      <button
        type="button"
        className="wiz-btn primary"
        disabled={sent}
        onClick={() => { setSent(true); onContinue(); }}
        title="send &quot;Continue&quot; to resume where it stopped"
      >
        {sent ? 'sending…' : 'Continue'}
      </button>
    </div>
  );
}

// Memoized on purpose. The chat renders one <Message> per history item, and
// any parent re-render (streaming token, status change — and, before the input
// was isolated, every keystroke) would otherwise re-run this for ALL messages,
// re-parsing markdown + re-running syntax highlighting → O(N) work that made
// long sessions lag by seconds. Props (m / attachedResult) come from a useMemo
// in the parent, so their references stay stable until the message actually
// changes, letting memo's shallow compare skip the re-render. See CLAUDE.md §11.
export default memo(Message);

/**
 * Full-width rule marking where the CLI compacted the conversation.
 *
 * The distinction it draws is the whole point: everything ABOVE is still here
 * and still readable — Charon's transcript lives in its own SQLite, not in the
 * CLI's file — but the MODEL no longer remembers it. Without this, a session
 * that suddenly stops knowing what was agreed ten minutes ago just reads as
 * broken, and the user's next move is to re-explain into a void.
 *
 * A rule rather than a bubble: it is a boundary between two regions of the
 * conversation, not something anyone said.
 */
function CompactionMarker({ m, kind, finishCue }: { m: Msg; kind: AgentKind; finishCue?: Props['finishCue'] }) {
  const auto = m.content === 'auto';
  // A turn that ended on its compaction (the button, `/compact`): the marker
  // IS the finish, and pulses like an answer would (§14.47).
  return (
    <div className={`compaction-marker${finishCueClass(finishCue)}`} role="separator">
      <span className="cm-label">
        Conversation compacted{auto ? ' automatically' : ''} — {providerName(kind)} no longer
        remembers the messages above
      </span>
    </div>
  );
}

/** A provider's own warning (deprecation, config): one line, its details
 *  folded. A `connection` notice (Codex handover, §14.131) is information. */
function ProviderNoticeMarker({ m, kind }: { m: Msg; kind: AgentKind }) {
  const notice = parseProviderNotice(m.content);
  if (!notice) return null;
  const info = notice.kind === 'connection';
  return (
    <div className={`compaction-marker provider-notice${info ? ' is-info' : ''}${notice.kind === 'refusal' ? ' is-error' : ''}`} role="note">
      <span className="cm-label">
        {info ? '' : '⚠ '}{providerName(kind)} · {notice.summary}
        {notice.details && (
          <details className="pn-details"><summary>details</summary>{notice.details}</details>
        )}
      </span>
    </div>
  );
}

/** The turn a scheduled task's prompt started (lib/scheduledTasks.ts): in the
 *  user's place, since the CLI spoke for them, with the prompt folded. */
function ScheduledFireBubble({ m }: { m: Msg }) {
  const isFolded = useBubbleFold(m.id);
  const fire = parseScheduledFire(m.content);
  if (!fire) return null;
  // An active goal re-opened the session (§14.119): its objective, not a task.
  const goal = fire.source === 'goal';
  // Charon's own (§14.142): named, its schedule already in words.
  const reminder = fire.source === 'reminder';
  const title = goal ? fire.prompt : reminder && fire.title ? fire.title : scheduledTaskTitle({ prompt: fire.prompt, id: fire.taskId ?? '' });
  const body = goal ? '' : reminder ? fire.prompt : scheduledTaskBody(fire);
  const when = goal ? 'checking back on its goal' : reminder ? fire.schedule : fire.schedule ? describeSchedule(fire.schedule, fire.recurring ?? true)
    : fire.source === 'loop_wakeup' ? 'loop wake-up' : null;
  return (
    <div className={`bubble role-scheduled_fire${isFolded ? ' is-folded' : ''}`} data-msg-role="scheduled_fire"
      {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h">
        <span className="sf-ico" aria-hidden>{goal ? <IconBullseye /> : <IconAlarm />}</span>
        <span className="tag">{goal ? 'goal check-in' : reminder ? 'reminder' : 'scheduled task'}</span>
        {when && <span className="sf-when">{when}</span>}
        {fire.taskId && !reminder && <span className="sf-id">{fire.taskId}</span>}
        {isFolded && <FoldLine foldKey={m.id} text={title} />}
        {m.createdAt > 0 && <MessageTime ts={m.createdAt} />}
      </header>
      <div className="sf-title">{title}</div>
      {body && body !== title && (
        <details className="sf-prompt">
          <summary>prompt it sent</summary>
          <div className="content">{body}</div>
        </details>
      )}
    </div>
  );
}

/** A question asked beside the conversation (§14.119) and its answer: set
 *  off (indented), because neither is in the model's context. */
function SideBubble({ m, vpsId, cwd }: { m: Msg; vpsId?: string; cwd?: string | null }) {
  const isFolded = useBubbleFold(m.id);
  let v: { question?: string; status?: string; answer?: string; error?: string } = {};
  try { v = JSON.parse(m.content); } catch {}
  const question = typeof v.question === 'string' ? v.question : '';
  return (
    <div className={`bubble role-side${isFolded ? ' is-folded' : ''}`} data-msg-role="side" {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h">
        <span className="side-ico" aria-hidden><IconChatSide /></span>
        <span className="tag">aside</span>
        <span className="side-note" title="Answered on a copy of the context: neither the question nor the answer enters the conversation">
          not in the conversation
        </span>
        {isFolded && <FoldLine foldKey={m.id} text={question} />}
        {m.createdAt > 0 && <MessageTime ts={m.createdAt} />}
      </header>
      <div className="side-q">{question}</div>
      <div className={`side-a ${v.status ?? 'pending'}`}>
        {v.status === 'answered'
          ? <div className="content md"><MessageMarkdown content={v.answer ?? ''} vpsId={vpsId} cwd={cwd} /></div>
          : v.status === 'failed'
            ? <span className="side-err">{v.error || 'No answer.'}</span>
            : <span className="side-wait">answering…</span>}
      </div>
    </div>
  );
}

function PlanCard({ m }: { m: Msg }) {
  const isFolded = useBubbleFold(m.id);
  let plan: any = {};
  try { plan = JSON.parse(m.content); } catch {}
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const foldedText = plan.explanation ? String(plan.explanation)
    : steps.map((s: any) => String(s.step ?? '')).join(' · ') || String(plan.text ?? '');
  return (
    <div className={`codex-plan-card${isFolded ? ' is-folded' : ''}`} {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header>
        <span className="tag">plan</span>
        {isFolded && <FoldLine foldKey={m.id} text={foldText(foldedText)}
          size={steps.length ? `${steps.length} step${steps.length === 1 ? '' : 's'}` : undefined} />}
        {plan.partial && <span className="plan-live">live</span>}
      </header>
      {plan.explanation && <p>{String(plan.explanation)}</p>}
      {steps.length > 0 ? (
        <ol>{steps.map((s: any, i: number) => {
          const status = String(s.status ?? 'pending').toLowerCase();
          const mark = status.includes('complete') ? '✓' : status.includes('progress') ? '●' : '○';
          return <li key={i} className={`plan-${status}`}><span>{mark}</span>{String(s.step ?? '')}</li>;
        })}</ol>
      ) : <pre>{String(plan.text ?? '')}</pre>}
    </div>
  );
}

/**
 * The fork boundary. Deliberately the OPPOSITE message to the compaction
 * marker above: there, the history is intact and the model's memory is not;
 * here, both are — the branch inherited the transcript AND the context.
 */
function ForkMarker({ m }: { m: Msg }) {
  return (
    <div className="fork-marker" role="separator">
      <span className="fm-label">
        Conversation forked{m.content ? ` from “${m.content}”` : ''} — all
        earlier history is inherited
      </span>
    </div>
  );
}

function ThinkingBubble({ m }: { m: Msg }) {
  const [open, setOpen] = useState(false);
  const isFolded = useBubbleFold(m.id);
  const first = m.content.split('\n')[0].slice(0, 110);
  const hasMore = m.content.length > first.length;
  return (
    <div className={`bubble thinking${isFolded ? ' is-folded' : ''}`} {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h" data-head-toggle={hasMore || undefined} onClick={() => setOpen((v) => !v)}>
        {hasMore && <span className="caret">{open ? '▾' : '▸'}</span>}
        <span className="tag">thinking</span>
        {isFolded && <FoldLine foldKey={m.id} text={first} />}
        {m.createdAt > 0 && <MessageTime ts={m.createdAt} />}
      </header>
      {!open ? (
        <div className="thinking-preview">{first}{hasMore ? '…' : ''}</div>
      ) : (
        <div className="thinking-full">{m.content}</div>
      )}
    </div>
  );
}

function ToolUseCard({ m, attachedResult, orphaned = false }: { m: Msg; attachedResult?: Msg; orphaned?: boolean }) {
  const [openInput, setOpenInput] = useState(false);
  const [openResult, setOpenResult] = useState(false);
  const isFolded = useBubbleFold(m.id);
  let parsed: any = null;
  try { parsed = JSON.parse(m.content); } catch {}
  const name = parsed?.name ?? '?';
  const input = parsed?.input ?? {};
  const summary = summarizeToolInput(name, input);

  // Parse the attached result
  const resultObj = attachedResult ? parseAttachedResult(attachedResult.content) : null;

  const resultPreview = resultObj
    ? (() => {
        const lines = resultObj.content.split('\n').filter((l) => l.trim().length > 0);
        return lines.slice(0, 3).join(' · ').slice(0, 200);
      })()
    : null;
  const resultIsLong = resultObj && (resultObj.content.length > 200 || resultObj.content.split('\n').length > 3);

  return (
    <div className={`bubble tool-use ${resultObj ? 'has-result' : orphaned ? 'interrupted' : 'running'}${resultObj?.isError ? ' err' : ''}${isFolded ? ' is-folded' : ''}`}
      {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h" data-head-toggle onClick={() => setOpenInput((v) => !v)}>
        <span className="caret">{openInput ? '▾' : '▸'}</span>
        <span className="tu-glyph">⚒</span>
        <span className="tu-name">{name}</span>
        <span className="tu-summary">{summary}</span>
        {/* A pulsing "running" on a tool whose CLI is gone is the single most
            misleading thing the chat can show — it reads as work in progress
            on a session the sidebar calls ready. Same card, honest label. */}
        {!resultObj && (orphaned
          ? <span className="tu-orphan" title="the session ended before this tool returned — its result can never arrive">⚠ interrupted</span>
          : <span className="tu-running"><span className="dot" /> running</span>)}
        {isFolded && resultObj && (resultObj.isError
          ? <span className="r-status err">✗</span> : <span className="r-status ok">✓</span>)}
        {isFolded && <FoldLine foldKey={m.id} />}
        {m.createdAt > 0 && <MessageTime ts={m.createdAt} />}
      </header>
      {openInput && <DetailPre className="tu-detail" text={JSON.stringify(input, null, 2)} />}
      {resultObj && (
        <div className="tu-result">
          <div className="tr-line" onClick={() => resultIsLong && setOpenResult((v) => !v)} style={{ cursor: resultIsLong ? 'pointer' : 'default' }}>
            <span className="elbow">⎿</span>
            {resultObj.isError ? <span className="r-status err">✗</span> : <span className="r-status ok">✓</span>}
            <span className="r-preview">{resultPreview || '(empty)'}</span>
            {resultIsLong && <span className="caret">{openResult ? '▾' : '▸'}</span>}
          </div>
          {openResult && resultIsLong && (
            <DetailPre
              className="tr-detail"
              text={
                resultObj.content.slice(0, 8000) +
                (resultObj.content.length > 8000
                  ? `\n[…truncated ${resultObj.content.length - 8000} chars]`
                  : '')
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

/** A paired tool_result row's text and error flag (raw text when unparsable). */
function parseAttachedResult(raw: string): { content: string; isError: boolean } {
  try {
    const rp = JSON.parse(raw);
    return { content: String(rp.content ?? ''), isError: !!rp.is_error };
  } catch {
    return { content: raw, isError: false };
  }
}

/** A standalone tool_result row's text: its `content` field, else the raw row. */
function orphanResultText(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed?.content != null) return String(parsed.content);
  } catch { /* not JSON: shown as is */ }
  return raw;
}

function ToolResultCard({ m }: { m: Msg }) {
  // Displayed standalone when we couldn't link it to a tool_use
  // (should be rare). Discreet style.
  const [open, setOpen] = useState(false);
  const isFolded = useBubbleFold(m.id);
  const content = orphanResultText(m.content);
  const preview = content.split('\n').slice(0, 2).join(' ').slice(0, 120);
  const isLong = content.length > 240 || content.split('\n').length > 3;
  return (
    <div className={`bubble tool-result orphan${isFolded ? ' is-folded' : ''}`} {...foldRootProps(m.id)}>
      <FoldEdge isFolded={isFolded} />
      <header className="bubble-h" data-head-toggle={isLong || undefined} onClick={() => isLong && setOpen((v) => !v)}>
        {isLong && <span className="caret">{open ? '▾' : '▸'}</span>}
        <span className="tag">tool_result</span>
        <span className="tr-preview">{preview}{content.length > 120 ? '…' : ''}</span>
        {isFolded && <FoldLine foldKey={m.id} />}
      </header>
      {(open || !isLong) && (
        <DetailPre
          className="tr-detail"
          text={content.slice(0, 8000) + (content.length > 8000 ? `\n[…truncated ${content.length - 8000} chars]` : '')}
        />
      )}
    </div>
  );
}

export function summarizeToolInput(name: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  switch (name) {
    // ── Claude tools ──
    case 'Read':       return String(input.file_path ?? '');
    case 'Edit':       return String(input.file_path ?? '') + (input.replace_all ? ' (replace_all)' : '');
    case 'Write':      return String(input.file_path ?? '');
    case 'MultiEdit':  return String(input.file_path ?? '') + ` (${(input.edits ?? []).length} edits)`;
    case 'Bash':       return String(input.command ?? '').slice(0, 100);
    case 'Grep':       return `"${input.pattern ?? ''}" in ${input.path ?? '.'}`;
    case 'Glob':       return String(input.pattern ?? '');
    case 'WebFetch':   return String(input.url ?? '');
    case 'WebSearch':  return String(input.query ?? '');
    // ── Codex tools (OpenAI) ──
    // `shell`: input.command is an argv array (or a plain string) — show the
    // command line the model is about to run.
    case 'shell':
    case 'local_shell': {
      const c = input.command ?? input.cmd;
      const cmd = Array.isArray(c) ? c.join(' ') : String(c ?? '');
      return cmd.slice(0, 100);
    }
    // `apply_patch`: the file(s) touched, parsed out of the patch envelope.
    case 'apply_patch': {
      const patch = String(input.input ?? input.patch ?? '');
      const files = extractPatchFiles(patch);
      return files.length ? files.join(', ') : 'patch';
    }
    case 'web_search':  return String(input.query ?? input.q ?? '');
    // Codex's plan tool — rendered as a plain tool card (the hub keeps no
    // plan/todo state of its own).
    case 'update_plan': return `${(input.plan ?? input.steps ?? []).length} steps`;
    default: {
      // MCP tools surface as `mcp__server__tool` / `server__tool` / `server/tool`
      // — the tool NAME already shows in the card; summarize the first argument.
      const keys = Object.keys(input);
      if (keys.length === 0) return '';
      const first = keys[0];
      const v = input[first];
      return `${first}=${typeof v === 'string' ? v.slice(0, 80) : JSON.stringify(v).slice(0, 80)}`;
    }
  }
}

// Extract the file paths from an `apply_patch` envelope. Codex patches use
// `*** Add/Update/Delete File: <path>` markers (and sometimes unified `+++ b/…`
// headers). Best-effort — returns [] when nothing recognizable is found.
function extractPatchFiles(patch: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\* (?:Add|Update|Delete|Move) File:\s*(.+?)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(patch)) !== null) out.push(m[1]);
  if (out.length === 0) {
    const re2 = /^\+\+\+ b\/(.+?)\s*$/gm;
    while ((m = re2.exec(patch)) !== null) out.push(m[1]);
  }
  return out.slice(0, 4);
}

// Every bubble timestamp (header + footer, all roles). Its own component so
// the midnight tick re-renders these few nodes, not the memoized bubbles.
function MessageTime({ ts }: { ts: number }) {
  const todayStart = useTodayStart();
  return <time dateTime={new Date(ts * 1000).toISOString()}>{formatMessageTime(ts, todayStart)}</time>;
}

// THE clipboard action, shared by every copy affordance in a bubble (whole
// message, fenced code block, tool JSON/output pane). One component (not
// inlined in Message) so the `copied` flash is a local hook with no
// rules-of-hooks entanglement with Message's early returns for the other
// roles — and so the three anchors can't drift apart.
function CopyButton({ text, className, title }: { text: string; className: string; title: string }) {
  const [copied, setCopied] = useState(false);
  const onClick = async (e: React.MouseEvent) => {
    // Several of these sit inside cards whose header/line toggles open on
    // click; copying must not also fold the thing you're copying.
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API needs a secure context — nothing sensible to fall back
      // to inline here (unlike copyPath's alert(), a whole message or code
      // block is too long for a prompt), so this quietly no-ops.
    }
  };
  return (
    <button
      type="button"
      className={`${className}${copied ? ' copied' : ''}`}
      onClick={onClick}
      title={copied ? 'copied' : title}
    >
      {copied ? '✓' : <IconClipboard />}
    </button>
  );
}

// "copy the whole message" — sits next to the timestamp, top and bottom of
// the main chat bubble (§ CLAUDE.md 11).
function CopyMessageButton({ content }: { content: string }) {
  return <CopyButton text={content} className="bubble-copy-btn" title="copy the message text" />;
}

// A fenced code block in an assistant answer (`<pre><code class="hljs
// language-js">`) gets its OWN copy button: the bubble-level one copies the
// surrounding prose too, which is exactly wrong when the block is a snippet
// you're about to paste into a file or a shell. The button hangs off the
// WRAPPER, never inside the `<pre>` — that element scrolls horizontally
// (`.content.md pre`), and a button inside it slides out of view on the first
// long line.
function CodeBlock({ node, children, ...props }: React.ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const text = hastText(node);
  const language = hastCodeLanguage(node);
  if (language === 'math') return <MathFormula tex={text} display />;
  const mermaid = language === 'mermaid';
  return (
    <div className={`code-block${mermaid ? ' mermaid-block' : ''}`}>
      {mermaid ? <MermaidDiagram source={text} /> : <pre {...props}>{children}</pre>}
      {text.trim() !== '' && (
        <CopyButton text={text} className="code-copy-btn" title="copy this code block" />
      )}
    </div>
  );
}

// The tool cards' raw panes — the request JSON and the tool output — are code
// blocks too, just not markdown ones: same wrapper, same corner button, so
// "copy that" means one thing everywhere in the transcript.
function DetailPre({ className, text }: { className: string; text: string }) {
  return (
    <div className="code-block">
      <pre className={className}>{text}</pre>
      <CopyButton text={text} className="code-copy-btn" title="copy this block" />
    </div>
  );
}
