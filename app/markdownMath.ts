/// <reference types="micromark-extension-math" />
/// <reference types="remark-parse" />
import remarkMath from 'remark-math';
import type { Code, Construct, Effects, Extension, State, TokenizeContext } from 'micromark-util-types';
import type { PluggableList, Processor } from 'unified';

/**
 * Math in chat Markdown (§14.129): `\(…\)` and `$$…$$` inline, `\[…\]` and a `$$` fence
 * displayed. A single `$` is NEVER math: agents write prices and shell
 * variables in prose (`$5 and $10`, `$FOO/$BAR`), and no rule tells those from
 * `$x$`. A message containing none of these delimiters gets none of these
 * plugins, so its tree is the one it always had.
 *
 * remark-math (micromark-extension-math) owns `$$`. `\(` and `\[` are a text
 * construct of our own, tried before CommonMark's character escape on `\`: it
 * emits remark-math's own `mathText` tokens, so mdast-util-math builds the
 * `inlineMath` node, and code spans/blocks shield their content as usual. No
 * closing delimiter (or nothing math-like in a `\[…\]`, see below) ⇒ the
 * construct fails and `\(` stays the escaped `(` it was.
 */
export function hasMathDelimiters(text: string): boolean {
  return text.includes('\\(') || text.includes('\\[') || text.includes('$$');
}

const BACKSLASH = 92;
const LEFT_PAREN = 40;
const RIGHT_PAREN = 41;
const LEFT_BRACKET = 91;
const RIGHT_BRACKET = 93;
// A longer formula (in source characters) is no formula: it stays text.
const MAX_CHARS = 4000;
// `\[x\]`, `\[WIP\]`, `\[1\]` are escaped brackets, not displays: a `\[…\]`
// body must hold one of these.
const DISPLAY_MATH_CHARS = new Set('\\^_={}<>+-*/|'.split('').map((c) => c.charCodeAt(0)));

const isLineEnding = (code: Code) => code !== null && code < -2;
const isSpace = (code: Code) => code === 32 || code === -2 || code === -1;

/**
 * What a failed attempt proved, per closing delimiter, for one parse: an
 * attempt starting in [from, dead) fails too, and none in [from, closerAt)
 * meets a closer before closerAt. Sound because two scans for the same closer
 * agree once past their own opener (a `\` pairs with the code after it either
 * way), and a later start only sees a suffix of the same body. Without it a
 * paragraph of unclosed `\(` rescans its tail once per `\(`: quadratic.
 */
type Proof = { from: number; dead: number; closerAt: number };
const proofs = new WeakMap<object, Map<number, Proof>>();

function tokenizeTexMath(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
  const self = this;
  let known = proofs.get(self.parser);
  if (!known) proofs.set(self.parser, (known = new Map()));
  const proved = known;
  let from = 0;
  let close = 0;
  let closerAt = 0;
  let hasContent = false;
  let mathy = false;
  const closing: Construct = { tokenize: tokenizeClosing, partial: true };
  return start;

  function start(code: Code): State | undefined {
    from = self.now().offset;
    effects.enter('mathText');
    effects.enter('mathTextSequence');
    effects.consume(code);
    return open;
  }

  function open(code: Code): State | undefined {
    if (code === LEFT_PAREN) close = RIGHT_PAREN;
    else if (code === LEFT_BRACKET) close = RIGHT_BRACKET;
    else return nok(code);
    const proof = proved.get(close);
    if (proof && from >= proof.from && (from < proof.dead || (from < proof.closerAt && tooLong(proof.closerAt)))) {
      return nok(code);
    }
    effects.consume(code);
    effects.exit('mathTextSequence');
    return between;
  }

  function tooLong(closer: number) {
    return closer - from - 2 > MAX_CHARS;
  }

  function fail(code: Code, dead: number, at: number): State | undefined {
    proved.set(close, { from, dead, closerAt: at });
    return nok(code);
  }

  function between(code: Code): State | undefined {
    if (code === null) return fail(code, self.now().offset, 0);
    if (isLineEnding(code)) {
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return between;
    }
    if (code === BACKSLASH) {
      closerAt = self.now().offset;
      return effects.attempt(closing, done, escapeStart)(code);
    }
    effects.enter('mathTextData');
    return data(code);
  }

  function data(code: Code): State | undefined {
    if (code === null || code === BACKSLASH || isLineEnding(code)) {
      effects.exit('mathTextData');
      return between(code);
    }
    take(code);
    return data;
  }

  // A TeX command or escape (`\left`, `\,`, `\\`): the backslash and the code
  // after it are one pair, so `\\)` never closes.
  function escapeStart(code: Code): State | undefined {
    effects.enter('mathTextData');
    take(code);
    return escapeNext;
  }

  function escapeNext(code: Code): State | undefined {
    if (code === null || isLineEnding(code)) {
      effects.exit('mathTextData');
      return between(code);
    }
    take(code);
    return data;
  }

  function take(code: Code) {
    if (!isSpace(code)) hasContent = true;
    if (code !== null && DISPLAY_MATH_CHARS.has(code)) mathy = true;
    effects.consume(code);
  }

  function done(code: Code): State | undefined {
    // Empty or not math-like: any later start before this closer sees less.
    if (!hasContent || (close === RIGHT_BRACKET && !mathy)) return fail(code, closerAt, closerAt);
    if (tooLong(closerAt)) return fail(code, 0, closerAt);
    effects.exit('mathText');
    return ok(code);
  }

  function tokenizeClosing(this: TokenizeContext, fx: Effects, closed: State, notClosed: State): State {
    return (code) => {
      fx.enter('mathTextSequence');
      fx.consume(code);
      return (next) => {
        if (next !== close) return notClosed(next);
        fx.consume(next);
        fx.exit('mathTextSequence');
        return closed;
      };
    };
  }
}

const texMathSyntax: Extension = { text: { [BACKSLASH]: { name: 'texMathText', tokenize: tokenizeTexMath } } };

type MathNode = {
  type: string; value?: string; children?: MathNode[];
  position?: { start: { offset?: number } };
  data?: { hProperties?: { className?: string[] } };
};

function markDisplays(node: MathNode, source: string): void {
  if (node.type === 'inlineMath') {
    const at = node.position?.start.offset;
    const props = node.data?.hProperties;
    if (props && at !== undefined && source.startsWith('\\[', at)) props.className = ['language-math', 'math-display'];
    return;
  }
  for (const child of node.children ?? []) markDisplays(child, source);
}

/** `\(…\)` / `\[…\]`, after remark-math (which supplies the mdast handlers):
 *  an inline node opened by `\[` renders as a display. */
function remarkTexDelimiters(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(texMathSyntax);
  return (tree: MathNode, file: { value: unknown }) => { markDisplays(tree, String(file.value)); };
}

export const MATH_REMARK_PLUGINS: PluggableList = [[remarkMath, { singleDollarTextMath: false }], remarkTexDelimiters];

/** The math a `code` element carries (mdast-util-math's classes), if any. */
export function mathCodeKind(className: string | undefined): 'inline' | 'display' | null {
  if (!className?.includes('language-math')) return null;
  return /\bmath-display\b/.test(className) ? 'display' : /\bmath-inline\b/.test(className) ? 'inline' : null;
}
