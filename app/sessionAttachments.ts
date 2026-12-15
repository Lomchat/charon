'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { SessionAttachment } from '@/lib/types/api';
import { subscribeLanded } from './attachmentUploads';

// The files attached to a session, as the hub lists them. Owned by SessionView:
// <ChatInputBar> shows a chip for each one its message names, <ToolPanel>
// "files" lists them all. What is still on its way lives in attachmentUploads.ts.

export type SessionAttachmentsApi = {
  attachments: SessionAttachment[];
  remove: (id: string) => Promise<void>;
};

export function useSessionAttachments(sessionId: string): SessionAttachmentsApi {
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  // A late answer must not overwrite a newer one (or another session's).
  const seqRef = useRef(0);

  const refresh = useCallback(() => {
    if (!sessionId) return;
    const mySeq = ++seqRef.current;
    api.listSessionAttachments(sessionId)
      .then((r) => { if (mySeq === seqRef.current) setAttachments(r.attachments ?? []); })
      .catch(() => {
        // Non-critical surface: an empty Files tab is a far better failure than
        // a red banner over the chat. The next upload or refresh self-heals.
      });
  }, [sessionId]);

  useEffect(() => {
    refresh();
    const off = subscribeLanded(sessionId, (att) => {
      setAttachments((prev) => (prev.some((a) => a.id === att.id) ? prev : [...prev, att]));
    });
    return () => { off(); seqRef.current++; };
  }, [sessionId, refresh]);

  const remove = useCallback(async (id: string) => {
    // Optimistic: the row disappears immediately, and is restored by the
    // refresh below if the server disagreed.
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    try {
      await api.deleteSessionAttachment(sessionId, id);
    } catch {
      refresh();
    }
  }, [sessionId, refresh]);

  return { attachments, remove };
}

/** Human-readable size for the chips and the Files tab. */
export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
