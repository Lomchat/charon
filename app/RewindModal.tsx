'use client';

import { useEffect, useMemo, useState } from 'react';
import Modal, { ModalError } from './Modal';
import { IconRewind } from './icons';
import type { Msg } from './sessionTypes';

export type RewindChoice = {
  id: string;
  user: string;
  assistant: string;
  createdAt: number;
};

/** Build newest-first, human-readable turn anchors from the visible replay. */
export function buildRewindChoices(messages: Msg[]): RewindChoice[] {
  const chronological: RewindChoice[] = [];
  let current: RewindChoice | null = null;
  for (const message of messages) {
    // Optimistic/local user bubbles have no durable row yet. A destructive
    // rewind may only target the `m<SQLite id>` anchors returned by the API.
    if (message.role === 'user' && /^m\d+$/.test(message.id)) {
      current = {
        id: message.id,
        user: message.content.trim() || '(empty message)',
        assistant: '',
        createdAt: message.createdAt,
      };
      chronological.push(current);
    } else if (message.role === 'assistant' && current && message.content.trim()) {
      current.assistant = current.assistant
        ? `${current.assistant}\n${message.content.trim()}`
        : message.content.trim();
    }
  }
  return chronological.slice(-100).reverse();
}

export default function RewindModal({ messages, provider, busy, error, onConfirm, onClose }: {
  messages: Msg[];
  /** Provider DISPLAY name, from `agentKindLabel` (see ReviewModal). */
  provider: string;
  busy: boolean;
  error: string | null;
  onConfirm: (messageId: string) => void;
  onClose: () => void;
}) {
  const choices = useMemo(() => buildRewindChoices(messages), [messages]);
  const [selectedId, setSelectedId] = useState(() => choices[0]?.id ?? '');
  const selected = choices.find((choice) => choice.id === selectedId) ?? choices[0] ?? null;
  useEffect(() => {
    if (!selectedId && choices[0]) setSelectedId(choices[0].id);
  }, [choices, selectedId]);
  return (
    <Modal title={`Rewind ${provider} history`} sub="Choose the first message to remove" icon={<IconRewind />} tone="danger"
      locked={busy} onClose={onClose}
      foot={<>
        <button type="button" className="st-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="st-btn danger" onClick={() => selected && onConfirm(selected.id)} disabled={busy || !selected}>
          {busy ? 'Rewinding…' : 'Rewind before this message'}
        </button>
      </>}>
      {choices.length > 0 ? (
        <div className="st-picks" role="radiogroup" aria-label="Conversation point">
          {choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              role="radio"
              aria-checked={selected?.id === choice.id}
              className={`st-pick rewind-choice${selected?.id === choice.id ? ' on' : ''}`}
              disabled={busy}
              onClick={() => setSelectedId(choice.id)}
            >
              <span className="st-radio" aria-hidden="true" />
              <span className="st-pick-tx">
                <span className="rewind-user"><span>{choice.user}</span><time>{new Date(choice.createdAt * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</time></span>
                {choice.assistant && <small className="rewind-assistant">{choice.assistant}</small>}
              </span>
            </button>
          ))}
        </div>
      ) : <p className="am-empty">No user message is available to rewind.</p>}
      <p className="am-hint">This message and everything after it are removed from {provider} and Charon. File changes stay.</p>
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}
