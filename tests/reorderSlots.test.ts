// Sidebar drag & drop: where a drop lands and where its indicator shows
// (app/useReorder.ts), and the edge auto-scroll step (app/dragAutoScroll.ts).
import { describe, expect, it } from 'vitest';
import { dropSide, insertRelative, shownSlot } from '@/app/useReorder';
import { edgeScrollDelta } from '@/app/dragAutoScroll';

describe('dropSide', () => {
  it('whole-item target: before/after its midpoint', () => {
    expect(dropSide(10, 0, 40, false)).toBe(false);
    expect(dropSide(30, 0, 40, false)).toBe(true);
  });

  it('anchored target (a folder heading): its sessions below are no slot', () => {
    // Heading spans 100..124; the folder's sessions run below it.
    expect(dropSide(105, 100, 124, true)).toBe(false);   // upper half: before the folder
    expect(dropSide(120, 100, 124, true)).toBe(true);    // lower half: after it
    expect(dropSide(160, 100, 124, true)).toBeNull();    // over a session of the folder
    expect(dropSide(90, 100, 124, true)).toBeNull();
  });
});

describe('shownSlot', () => {
  const ids = ['/a', '/b', '/c'];
  it('"after X" shows on the next folder\'s top edge, never at the bottom of X', () => {
    expect(shownSlot(ids, '/a', true, true)).toEqual({ id: '/b', after: false });
    expect(shownSlot(ids, '/b', false, true)).toEqual({ id: '/b', after: false });
  });
  it('the last folder keeps "after" (the end of the list)', () => {
    expect(shownSlot(ids, '/c', true, true)).toEqual({ id: '/c', after: true });
  });
  it('without preferBefore nothing changes', () => {
    expect(shownSlot(ids, '/a', true, false)).toEqual({ id: '/a', after: true });
  });
  it('the slot shown and the drop agree', () => {
    // Dragging /c: "after /a" (shown as "before /b") puts /c second either way.
    expect(insertRelative(ids, '/c', '/a', true)).toEqual(insertRelative(ids, '/c', '/b', false));
  });
});

describe('edgeScrollDelta', () => {
  // A sidebar from y=100 to y=700.
  it('scrolls up near the top, down near the bottom, faster closer to the edge', () => {
    expect(edgeScrollDelta(400, 100, 700)).toBe(0);
    expect(edgeScrollDelta(150, 100, 700)).toBeLessThan(0);
    expect(edgeScrollDelta(650, 100, 700)).toBeGreaterThan(0);
    expect(Math.abs(edgeScrollDelta(101, 100, 700))).toBeGreaterThan(Math.abs(edgeScrollDelta(140, 100, 700)));
    expect(edgeScrollDelta(705, 100, 700)).toBe(22);      // past the edge: full speed
  });
  it('a tiny list keeps a middle where nothing scrolls', () => {
    expect(edgeScrollDelta(130, 100, 160)).toBe(0);
    expect(edgeScrollDelta(100, 100, 100)).toBe(0);
  });
});
