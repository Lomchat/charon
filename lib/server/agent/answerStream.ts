// The answer stream of `POST /api/sessions/[id]/ask` (automation API): the
// session's live frames folded into what a script can simply append.
//
// The hub publishes a turn's text as durable `assistant_text` deltas (every
// provider), cut into bubbles by `assistant_flushed`, plus — Claude, agent
// >= 0.172.0 — transient `assistant_preview` frames that the block's own
// `assistant_text` later replaces, or that a `clear` takes back (a retried or
// cut request). A script must not have to know any of that, so the fold keeps
// the turn's text as the hub sees it (durable bubbles + the open preview) and
// emits only the difference from what the script already holds:
//   - `text {delta}`: append it (nearly always);
//   - `reset {text}`: replace everything with this (a preview taken back).
// No offset ever crosses the wire: Python, JS and the script's language count
// string lengths differently.
//
// Pure and dependency-free (the route feeds it bus frames; tests feed it
// literals).

import { applyPreview } from '@/lib/assistantPreview';

/** Between two bubbles of one turn (a tool call came between them). */
export const ANSWER_BLOCK_SEPARATOR = '\n\n';

export type AnswerOut = { type: 'text'; delta: string } | { type: 'reset'; text: string };

/** The frames the fold reads (anything else is ignored). */
export type AnswerFrame =
  | { type: 'assistant_text'; delta: string; replay?: boolean }
  | { type: 'assistant_preview'; delta?: string; offset?: number; clear?: boolean; replay?: boolean }
  | { type: 'assistant_flushed'; replay?: boolean }
  | { type: string; replay?: boolean };

const nonBlank = (b: string) => b.trim() !== '';

export class AnswerFold {
  /** The turn's durable text, one entry per bubble. */
  private blocks: string[] = [];
  /** The last bubble still takes text (no `assistant_flushed` since). */
  private open = false;
  /** The block Claude is generating, not durable yet. */
  private preview = '';
  /** What the script holds. */
  private shown = '';

  apply(ev: AnswerFrame): AnswerOut[] {
    if (ev.replay === true) return [];
    switch (ev.type) {
      case 'assistant_text': {
        const delta = (ev as { delta?: unknown }).delta;
        if (typeof delta !== 'string' || !delta) return [];
        if (!this.open) { this.blocks.push(''); this.open = true; }
        this.blocks[this.blocks.length - 1] += delta;
        // The block's text itself: it replaces whatever was previewed of it.
        this.preview = '';
        break;
      }
      case 'assistant_preview':
        this.preview = applyPreview(this.preview, ev as { delta?: string; offset?: number; clear?: boolean });
        break;
      case 'assistant_flushed':
        this.open = false;
        break;
      default:
        return [];
    }
    return this.emit();
  }

  /** The turn is over: an unresolved preview (an interrupt) goes. The stored
   *  text corrects the frames when they disagree: `storedRows` (the turn's
   *  assistant rows, when frames were missed — an agent reconnect) replaces
   *  every bubble; otherwise `finalRowText` (the stored final bubble)
   *  replaces the last one. `text` is then exactly what the script holds. */
  finish(finalRowText?: string | null, storedRows?: string[] | null): { outs: AnswerOut[]; text: string; final: string } {
    this.preview = '';
    if (storedRows) {
      this.blocks = storedRows.slice();
      this.open = false;
    } else if (typeof finalRowText === 'string' && finalRowText.trim() !== '') {
      const kept = this.blocks.filter(nonBlank);
      if (!kept.length) this.blocks.push(finalRowText);
      else if (kept[kept.length - 1] !== finalRowText) {
        this.blocks[this.blocks.lastIndexOf(kept[kept.length - 1])] = finalRowText;
      }
    }
    const outs = this.emit();
    const kept = this.blocks.filter(nonBlank);
    return { outs, text: this.view(), final: kept.length ? kept[kept.length - 1] : '' };
  }

  /** What the script should hold now. A whitespace-only bubble (Claude writes
   *  "\n\n" before a tool call) counts for nothing, here and in `done`. */
  view(): string {
    const durable = this.blocks.filter(nonBlank).join(ANSWER_BLOCK_SEPARATOR);
    if (!this.preview) return durable;
    // The preview continues the open bubble, or starts the next one.
    const continues = this.open && nonBlank(this.blocks[this.blocks.length - 1] ?? '');
    return durable + (durable && !continues ? ANSWER_BLOCK_SEPARATOR : '') + this.preview;
  }

  private emit(): AnswerOut[] {
    const next = this.view();
    const prev = this.shown;
    if (next === prev) return [];
    this.shown = next;
    return next.startsWith(prev)
      ? [{ type: 'text', delta: next.slice(prev.length) }]
      : [{ type: 'reset', text: next }];
  }
}

/** How a turn ended, from its `stop` frame (the hub's own verdict first:
 *  Claude reports some interrupts and failures with subtype `success`). */
export function answerStatus(subtype: unknown, flags: { interrupted?: unknown; failed?: unknown } = {}):
  'completed' | 'interrupted' | 'error' {
  if (flags.interrupted === true) return 'interrupted';
  if (flags.failed === true) return 'error';
  if (subtype === 'success' || subtype == null) return 'completed';
  if (subtype === 'interrupted' || subtype === 'cancelled') return 'interrupted';
  return 'error';
}
