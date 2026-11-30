'use client';
// The rows that ENTER the chat at its live end — the user's own send (its
// optimistic `u-…` bubble) or a message the provider read out of the pending
// tray (PendingInputs) — glide in (motion.ts, §14.132): what was on screen
// starts where it was and slides up, the new row rises from under the chat's
// bottom edge. Only for a reader at the bottom.
//
// A class for one reason: `getSnapshotBeforeUpdate` reads where the newest row
// was BEFORE the commit moves it, whatever else moved in the same commit (a
// recap gone, rows arriving together). Rendered AFTER the chat so the
// transcript window has measured (and can name) the new rows by then.
import { Component, type RefObject } from 'react';
import type { ChatWindowController } from './chatWindow';
import { glideChat, motionOK } from './motion';

type Props = {
  /** The live transcript's rows, oldest first (what MessageHistory draws). */
  renderable: ReadonlyArray<{ msg: { id: string } }>;
  /** Ids waiting in the tray, out of the chat. */
  pending: ReadonlySet<string>;
  scrollerRef: RefObject<HTMLElement | null>;
  windowRef: { current: ChatWindowController | null };
  /** False on a read-only window around a search hit. */
  enabled: boolean;
};
type Snapshot = { anchor: HTMLElement; top: number; arrivals: string[] };

/** How far down the newest rows are searched (events draw nothing). */
const SCAN = 24;

const newestId = (rows: Props['renderable']) => (rows.length ? rows[rows.length - 1]!.msg.id : null);

export class ChatArrivals extends Component<Props> {
  getSnapshotBeforeUpdate(prev: Readonly<Props>): Snapshot | null {
    const { renderable, enabled, scrollerRef, windowRef } = this.props;
    const now = newestId(renderable);
    const was = newestId(prev.renderable);
    if (!enabled || !prev.enabled || now == null || was == null || now === was) return null;
    // What came in after the previous newest row (just the newest when that
    // one is gone, e.g. renamed in the same commit).
    let from = renderable.length - 1;
    for (let i = renderable.length - 1; i >= 0 && renderable.length - i <= SCAN; i--) {
      if (renderable[i]!.msg.id === was) { from = i + 1; break; }
    }
    const arrivals = renderable.slice(from).map((r) => r.msg.id)
      .filter((id) => id.startsWith('u-') || prev.pending.has(id));
    if (!arrivals.length) return null;
    const el = scrollerRef.current;
    const win = windowRef.current;
    if (!el || !win || el.clientHeight === 0 || Math.abs(el.scrollTop) >= 2 || !motionOK()) return null;
    // The newest row that drew something: what the arrivals push up.
    for (let i = prev.renderable.length - 1, n = 0; i >= 0 && n < SCAN; i--, n++) {
      const node = win.rowElement(prev.renderable[i]!.msg.id);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (r.height > 0) return { anchor: node, top: r.top, arrivals };
    }
    return null;
  }

  componentDidUpdate(_prev: Readonly<Props>, _state: unknown, snap: Snapshot | null) {
    if (!snap || !snap.anchor.isConnected) return;
    const el = this.props.scrollerRef.current;
    const win = this.props.windowRef.current;
    if (!el || !win) return;
    const rows = snap.arrivals.map((k) => win.rowElement(k)).filter((n): n is HTMLElement => n != null);
    if (!rows.length) return;
    glideChat(el, snap.top - snap.anchor.getBoundingClientRect().top, rows);
  }

  render() { return null; }
}
