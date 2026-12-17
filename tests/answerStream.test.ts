// The automation API's answer stream (POST /api/sessions/[id]/ask): bus frames
// folded into append-only `text` deltas + rare `reset`s, so a script that
// simply appends always holds the turn's text — never a preview twice, never
// a retracted one, and `done` matches what is stored.
import { describe, expect, it } from 'vitest';
import { AnswerFold, answerStatus, type AnswerFrame, type AnswerOut } from '@/lib/server/agent/answerStream';

/** A script that appends `text` and replaces on `reset`. */
function client() {
  let held = '';
  return {
    take(outs: AnswerOut[]) {
      for (const o of outs) held = o.type === 'text' ? held + o.delta : o.text;
    },
    get text() { return held; },
  };
}

function run(frames: AnswerFrame[]) {
  const fold = new AnswerFold();
  const c = client();
  const outs: AnswerOut[] = [];
  for (const f of frames) { const o = fold.apply(f); outs.push(...o); c.take(o); }
  return { fold, c, outs };
}

const pv = (offset: number, delta: string): AnswerFrame => ({ type: 'assistant_preview', offset, delta });
const txt = (delta: string): AnswerFrame => ({ type: 'assistant_text', delta });
const flushed: AnswerFrame = { type: 'assistant_flushed' };

describe('AnswerFold', () => {
  it('a previewed block streams, then its own text adds only what was missing — written once', () => {
    const { fold, c, outs } = run([pv(0, 'Hel'), pv(3, 'lo wor'), txt('Hello world.')]);
    expect(outs).toEqual([
      { type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo wor' }, { type: 'text', delta: 'ld.' },
    ]);
    expect(c.text).toBe('Hello world.');
    const end = fold.finish();
    expect(end).toMatchObject({ text: 'Hello world.', final: 'Hello world.', outs: [] });
  });

  it('a retried request: the abandoned preview is taken back with one reset', () => {
    const { c, outs } = run([pv(0, "I'll edit"), { type: 'assistant_preview', clear: true },
      pv(0, 'Let me'), txt('Let me check.')]);
    expect(outs.filter((o) => o.type === 'reset')).toEqual([{ type: 'reset', text: '' }]);
    expect(c.text).toBe('Let me check.');
  });

  it('bubbles cut by a tool call are joined by a blank line; `final` is the last one', () => {
    const { fold, c } = run([txt('Reading the file.'), flushed, pv(0, 'Done'), txt('Done: 3 bugs.')]);
    expect(c.text).toBe('Reading the file.\n\nDone: 3 bugs.');
    expect(fold.finish()).toMatchObject({ text: 'Reading the file.\n\nDone: 3 bugs.', final: 'Done: 3 bugs.' });
  });

  it('an interrupt: the unresolved preview goes at the end, the durable text stays', () => {
    const { fold, c } = run([txt('Part one.'), flushed, pv(0, 'Half a sen')]);
    expect(c.text).toBe('Part one.\n\nHalf a sen');
    const end = fold.finish();
    c.take(end.outs);
    expect(c.text).toBe('Part one.');
    expect(end).toMatchObject({ text: 'Part one.', final: 'Part one.' });
  });

  it('Codex/Cursor deltas (no preview) are a pure append', () => {
    const { outs, c } = run([txt('Hel'), txt('lo'), flushed, txt('Bye')]);
    expect(outs.every((o) => o.type === 'text')).toBe(true);
    expect(c.text).toBe('Hello\n\nBye');
  });

  it('replayed frames (an agent reconnect) are ignored', () => {
    const { c } = run([txt('Live.'), { type: 'assistant_text', delta: 'Live.', replay: true }]);
    expect(c.text).toBe('Live.');
  });

  it('emoji previews keep streaming (offsets are UTF-16 units, as the agent sends them)', () => {
    const { c } = run([pv(0, 'Deployed 🚀'), pv(11, ' and done 👍🏽!')]);
    expect(c.text).toBe('Deployed 🚀 and done 👍🏽!');
  });

  it('the stored final bubble wins over the frames when they disagree', () => {
    const { fold, c } = run([txt('Step.'), flushed, txt('Answr')]);
    const end = fold.finish('Answer');
    c.take(end.outs);
    expect(c.text).toBe('Step.\n\nAnswer');
    expect(end).toMatchObject({ final: 'Answer', text: 'Step.\n\nAnswer' });
  });

  it('a whitespace-only bubble counts for nothing: what the script holds is exactly done.text', () => {
    const { fold, c } = run([txt('A'), flushed, txt('\n\n'), flushed, txt('B'), flushed]);
    const end = fold.finish('B');
    c.take(end.outs);
    expect(end.text).toBe('A\n\nB');
    expect(c.text).toBe(end.text);
    const tail = run([txt('A'), flushed, txt('\n'), flushed]);
    const e2 = tail.fold.finish();
    tail.c.take(e2.outs);
    expect(tail.c.text).toBe(e2.text);
    expect(e2.text).toBe('A');
  });

  it('frames missed during an agent reconnect: the stored rows rebuild the answer', () => {
    const { fold, c } = run([txt('Part1')]);           // then the link dropped
    const end = fold.finish('Final', ['Part1', 'Final']);
    c.take(end.outs);
    expect(end).toMatchObject({ text: 'Part1\n\nFinal', final: 'Final' });
    expect(c.text).toBe(end.text);
  });

  it('a final row with no streamed bubble still makes the answer', () => {
    const end = new AnswerFold().finish('Only the stored text');
    expect(end).toMatchObject({ text: 'Only the stored text', final: 'Only the stored text' });
  });

  it('frames it does not read change nothing', () => {
    expect(run([{ type: 'tool_use' }, { type: 'thinking' }]).outs).toEqual([]);
  });
});

describe('answerStatus', () => {
  it('maps stop subtypes', () => {
    expect(answerStatus('success')).toBe('completed');
    expect(answerStatus('interrupted')).toBe('interrupted');
    expect(answerStatus('cancelled')).toBe('interrupted');
    expect(answerStatus('error_during_execution')).toBe('error');
    // The hub's verdict wins: Claude says `error_during_execution` / `success`.
    expect(answerStatus('error_during_execution', { interrupted: true })).toBe('interrupted');
    expect(answerStatus('success', { failed: true })).toBe('error');
  });
});
