'use client';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { SessionAttachment } from '@/lib/types/api';
import { COMMIT_SHARE } from './attachmentTransfer';
import type { AttachmentUpload } from './attachmentUploads';
import { fmtSize } from './sessionAttachments';

// The files the composer's message names (§14.73), above the text: one chip
// each, from the drop until the message leaves. The thumbnail is the point —
// captures are all called image.png, image-2.png…

/** Past this, a hub copy is not downloaded just to draw a thumbnail. */
const THUMB_MAX_BYTES = 8 * 1024 * 1024;

function Thumb({ src, name }: { src: string | null; name: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (src && src !== broken) {
    return <img className="ci-file-thumb" src={src} alt="" decoding="async" draggable={false} onError={() => setBroken(src)} />;
  }
  const dot = name.lastIndexOf('.');
  return <span className="ci-file-thumb" aria-hidden>{dot > 0 ? name.slice(dot + 1, dot + 5) : 'file'}</span>;
}

export default function AttachmentChips({ sessionId, uploads, attachments, onRemove, onRetry }: {
  sessionId: string;
  /** Dropped in this browser since the last send. */
  uploads: AttachmentUpload[];
  /** Files already in the session that the text names too. */
  attachments: SessionAttachment[];
  onRemove: (path: string | null, uploadKey: string | null) => void;
  onRetry: (uploadKey: string) => void;
}) {
  // One scrolling line on a phone: the running (or failed) file stays in view.
  const rowRef = useRef<HTMLDivElement | null>(null);
  const current = (uploads.find((u) => u.state === 'failed') ?? uploads.find((u) => u.state === 'uploading'))?.key;
  useEffect(() => {
    const row = rowRef.current;
    const chip = row?.querySelector<HTMLElement>('[data-current]');
    if (row && chip && row.scrollWidth > row.clientWidth) row.scrollLeft = chip.offsetLeft - row.offsetLeft - 48;
  }, [current]);

  return (
    <div className="ci-files" ref={rowRef} role="group" aria-label="attached files">
      {attachments.map((a) => (
        <div key={a.id} className="ci-file" title={a.remotePath}>
          <Thumb name={a.name} src={a.previewMime?.startsWith('image/') && a.size <= THUMB_MAX_BYTES
            ? api.sessionAttachmentUrl(sessionId, a.id, { inline: true }) : null} />
          <span className="ci-file-text">
            <span className="ci-file-name">{a.name}</span>
            <span className="ci-file-state">{fmtSize(a.size)}</span>
          </span>
          <button type="button" className="ci-file-x" onClick={() => onRemove(a.remotePath, null)} aria-label={`remove ${a.name}`}>✕</button>
        </div>
      ))}
      {uploads.map((u) => (
        <div key={u.key} className={`ci-file is-${u.state}${u.state === 'uploading' && u.sent >= COMMIT_SHARE ? ' is-landing' : ''}`}
          data-current={u.key === current ? '' : undefined} title={u.error ?? u.path ?? undefined}>
          <Thumb name={u.name} src={u.previewUrl} />
          <span className="ci-file-text">
            <span className="ci-file-name">{u.name}</span>
            <span className="ci-file-state">
              {u.state === 'landed' ? fmtSize(u.size)
                : u.state === 'uploading' ? `${Math.floor(u.sent * 100)}% · ${fmtSize(u.size)}`
                : u.state === 'waiting' ? 'waiting'
                : u.retryable ? <>failed · <button type="button" onClick={() => onRetry(u.key)}>retry</button></>
                : u.error}
            </span>
          </span>
          <button type="button" className="ci-file-x" onClick={() => onRemove(u.path, u.key)} aria-label={`remove ${u.name}`}>✕</button>
          {u.state === 'uploading' && <span className="ci-file-bar" style={{ width: `${u.sent * 100}%` }} />}
        </div>
      ))}
    </div>
  );
}
