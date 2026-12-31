import { describe, expect, it } from 'vitest';
import { moveSpan, spliceSpeech } from '@/app/dictation';
import { securityHeaders } from '@/server/http/headers';

/** One recognition result over what the box holds now, as useDictation does. */
function hear(box: { text: string; caret: number; span: { start: number; end: number } | null; wrote: string }, finals: string, interim: string) {
  const at = box.span ? moveSpan(box.wrote, box.text, box.span) : { start: box.caret, end: box.caret };
  if (!at) return null;
  const r = spliceSpeech(box.text, at, finals, interim, box.caret);
  return { text: r.text, caret: r.caret, span: r.span, wrote: r.text };
}
const box = (text: string, caret = text.length) => ({ text, caret, span: null, wrote: '' });

describe('dictated words in the composer', () => {
  it('replaces each guess, keeps the text on both sides', () => {
    let b = hear(box('Avant après', 5), '', 'corrige')!;
    expect(b.text).toBe('Avant corrige après');
    b = hear(b, '', 'corrige le bug')!;
    b = hear(b, 'corrige le bug', '')!;
    expect(b.text).toBe('Avant corrige le bug après');
    b = hear(b, '', 'du build')!;
    expect(b.text).toBe('Avant corrige le bug du build après');
  });

  it('never writes over what the user types meanwhile', () => {
    const b = hear(box(''), '', 'fais un')!;
    const before = hear({ ...b, text: `Claude ${b.text}`, caret: 7 }, 'fais un commit', '')!;
    expect(before.text).toBe('Claude fais un commit');
    const after = hear({ ...b, text: `${b.text} @api`, caret: 12 }, 'fais un commit', '')!;
    expect(after.text).toBe('fais un commit @api');
    // Edited in the middle, or sent: the guess is the user's now.
    expect(hear({ ...b, text: 'fait un', caret: 4 }, 'fais un commit', '')).toBeNull();
    expect(hear({ ...b, text: '', caret: 0 }, 'fais un commit', '')).toBeNull();
  });
});

it('gives the microphone to Charon, never to a previewed page', () => {
  const policy = (path: string) => new Map(securityHeaders(path)).get('Permissions-Policy');
  expect(policy('/')).toContain('microphone=(self)');
  expect(policy('/api/preview/x/index.html')).toContain('microphone=()');
});
