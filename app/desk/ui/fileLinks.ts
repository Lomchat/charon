'use client';
// File links on the desk (C4): no explorer here, so a file opens in its own
// browser tab (`/view`) when it has a page, else its path is copied.
import type { FileLinkHandler } from '@/app/Message';
import { fileLinkViewUrl } from '@/app/fileViews';
import type { MessageFileTarget } from '@/app/messageLinks';

function absPath(file: MessageFileTarget): string {
  return `${file.root.replace(/\/$/, '')}/${file.path}${file.line ? `:${file.line}` : ''}`;
}

export function makeDeskFileLinks(note: (text: string) => void): FileLinkHandler {
  return {
    hrefFor: fileLinkViewUrl,
    onUnavailable: (file) => {
      const abs = absPath(file);
      // No clipboard (a hub reached over plain HTTP): the path is at least shown.
      const clipboard = navigator.clipboard;
      if (!clipboard) { note(abs); return; }
      void clipboard.writeText(abs).then(() => note(`copied ${abs}`), () => note(abs));
    },
  };
}
