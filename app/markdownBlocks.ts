// A streaming answer drawn as Markdown (§14.17): only its OPEN tail is parsed
// again as text arrives. A block is closed once a later COMPLETE line starts a
// new top-level block after a blank line — no appended text can then change how
// it parses (the rare exceptions, a footnote or link definition written later,
// only wait for the whole-text render at `stop`).

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// Lines that continue the block above across a blank line: indented ones
// (list item content, indented code), and a list item after a list (one loose
// list).
const INDENTED = /^[ \t]/;
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

export type MarkdownBlocks = { closed: string[]; tail: string };

export function splitMarkdownBlocks(text: string): MarkdownBlocks {
  const lines = text.split('\n');
  const closed: string[] = [];
  let start = 0;
  let fence: { char: string; len: number } | null = null;
  let math = false;
  let blankSince = -1; // first blank line of the current run, outside fences
  let list = false; // the current block holds a top-level list item
  // The last line may still be growing: it can open a block, never close one.
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (fence) {
      const m = FENCE_CLOSE.exec(line);
      if (m && m[1]![0] === fence.char && m[1]!.length >= fence.len) fence = null;
      continue;
    }
    if (math) {
      if (/^ {0,3}\$\$/.test(line)) math = false;
      continue;
    }
    if (line.trim() === '') {
      if (blankSince < 0) blankSince = i;
      continue;
    }
    const item = LIST_ITEM.test(line);
    if (blankSince > start && !INDENTED.test(line) && !(list && item)) {
      closed.push(lines.slice(start, blankSince).join('\n'));
      start = i;
      list = false;
    }
    blankSince = -1;
    if (item) list = true;
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
    } else if (/^ {0,3}\$\$/.test(line) && !line.trim().slice(2).includes('$$')) {
      math = true;
    }
  }
  return { closed, tail: lines.slice(start).join('\n') };
}
