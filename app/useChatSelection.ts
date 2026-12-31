'use client';
import { useEffect, type RefObject } from 'react';

// A text selection made in the chat stays in the chat (§14.92). A finger that
// drags a selection handle lands on what surrounds the text as soon as it
// scrolls: the header, the composer. The browser then selects every message on
// the way. An end that leaves the chat is brought back:
//   · the moving end, to the last (or first) line on screen;
//   · the fixed end, to where it was: scrolled out of sight, a touch browser
//     may look for it again at its screen position, where the header is now.
// What floats OVER the text lets the pointer through (`is-selecting`, app.css).

type End = { node: Node; offset: number };

function caretAt(x: number, y: number): End | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos) return { node: pos.offsetNode, offset: pos.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** Lines at the very edge are half cut: aim this far inside the chat. */
const EDGE_PX = 12;

export function useChatSelection(chatRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    // The two ends of the last selection wholly in the chat, in reading order.
    let held: { first: End; last: End } | null = null;
    const isAfterChat = (node: Node) =>
      (chat.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const onSelection = () => {
      const sel = document.getSelection();
      const { anchorNode, focusNode } = sel ?? {};
      if (!sel || sel.isCollapsed || !anchorNode || !focusNode) {
        held = null;
        chat.classList.remove('is-selecting');
        return;
      }
      const anchorIn = chat.contains(anchorNode);
      const focusIn = chat.contains(focusNode);
      chat.classList.toggle('is-selecting', anchorIn || (focusIn && held != null));
      if (anchorIn && focusIn) {
        const range = sel.getRangeAt(0);
        held = {
          first: { node: range.startContainer, offset: range.startOffset },
          last: { node: range.endContainer, offset: range.endOffset },
        };
      } else if (anchorIn) {
        const box = chat.getBoundingClientRect();
        const end = isAfterChat(focusNode)
          ? caretAt(box.right - EDGE_PX, box.bottom - EDGE_PX)
          : caretAt(box.left + EDGE_PX, box.top + EDGE_PX);
        if (end && chat.contains(end.node)) sel.extend(end.node, end.offset);
      } else if (focusIn && held) {
        const end = isAfterChat(anchorNode) ? held.last : held.first;
        if (end.node.isConnected) sel.setBaseAndExtent(end.node, end.offset, focusNode, sel.focusOffset);
      }
    };
    document.addEventListener('selectionchange', onSelection);
    return () => {
      document.removeEventListener('selectionchange', onSelection);
      chat.classList.remove('is-selecting');
    };
  }, [chatRef]);
}
