import { describe, expect, it } from 'vitest';
import { agentNow, agentSteps, logTargets, packLanes } from '@/app/bgWall';

// The background-work wall (app/BgWall.tsx): what it follows, what it may hide.

describe('the log a command writes to', () => {
  it('follows its own redirection, never a script, a pid or a variable it cannot know', () => {
    expect(logTargets('game --out /tmp/x > /tmp/run/tex.log 2>&1; grep -v at /tmp/run/tex.log | tail -30')).toEqual(['/tmp/run/tex.log']);
    expect(logTargets('S=/tmp/s; (node a.mjs > "$S/a.log" 2>$S/a.err) && npm test | tee -a /tmp/t.log'))
      .toEqual(['/tmp/t.log', '/tmp/s/a.log', '/tmp/s/a.err']);
    expect(logTargets("cat > /tmp/n.mjs <<'EOF'\nif (a > /tmp/b) x > 1;\nEOF\nnode /tmp/n.mjs & echo $! > /tmp/n.pid")).toEqual([]);
    expect(logTargets('ls 2>/dev/null; run > $OUT/x.log')).toEqual([]);
    expect(logTargets('cd /srv/x && run > out/x.log')).toEqual([]);
  });
});

describe('the strip packs a long day', () => {
  const span = (start: number, end: number | null, keep = false) => ({ start, end, keep });
  it('merges short ended work past the lanes, never a failure nor what runs, and loses nothing', () => {
    const many = Array.from({ length: 60 }, (_, i) => span(i, i + 1));
    const all = [...many, span(30, 31, true), span(31, null), span(32, null)];
    const lanes = packLanes(all, 20, 4);
    const bars = lanes.flat();
    expect(bars.reduce((n, b) => n + b.items.length, 0)).toBe(all.length);
    expect(bars.filter((b) => b.items.some((i) => i.keep || i.end == null)).every((b) => b.items.length === 1)).toBe(true);
    expect(lanes.length).toBeLessThanOrEqual(7);
  });
});

describe('what an agent is doing', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 25, 10, 0, s)).toISOString();
  it('is its open call, or thinking since the last one; a lost result is not now', () => {
    const entries = [
      { id: '1:0', kind: 'tool' as const, at: at(0), toolId: 'lost', name: 'Bash', target: 'x' },
      { id: '2:0', kind: 'tool' as const, at: at(10), toolId: 'a', name: 'Edit', target: '/srv/p/app/x.ts', file: '/srv/p/app/x.ts',
        detail: JSON.stringify({ old_string: 'a\nb\nc', new_string: 'a\nB\nc' }) },
    ];
    const editing = agentSteps(entries, '/srv/p');
    expect(agentNow(editing).step).toMatchObject({ kind: 'edit', target: 'app/x.ts', peek: [{ sign: '-', text: 'b' }, { sign: '+', text: 'B' }] });
    const done = agentSteps([...entries, { id: '3:0', kind: 'tool_result' as const, at: at(12), toolId: 'a', content: 'ok' }], '/srv/p');
    expect(agentNow(done)).toEqual({ step: null, since: Date.parse(at(12)) });
  });
});
