/**
 * Squarified treemap layout (Bruls, Huizing, van Wijk): rectangles whose
 * areas are proportional to the values, kept as close to squares as the
 * order allows. Values must be sorted largest first; zero values are skipped.
 */
export type TmRect = { x: number; y: number; w: number; h: number };

function worst(row: number[], sum: number, side: number): number {
  let max = 0;
  let min = Infinity;
  for (const a of row) { if (a > max) max = a; if (a < min) min = a; }
  const s2 = sum * sum;
  const side2 = side * side;
  return Math.max((side2 * max) / s2, s2 / (side2 * min));
}

export function squarify<T>(items: readonly T[], value: (t: T) => number, rect: TmRect): { item: T; rect: TmRect }[] {
  const kept = items.filter((t) => value(t) > 0);
  const total = kept.reduce((s, t) => s + value(t), 0);
  const out: { item: T; rect: TmRect }[] = [];
  if (!kept.length || total <= 0 || rect.w <= 0 || rect.h <= 0) return out;
  const scale = (rect.w * rect.h) / total;
  const areas = kept.map((t) => value(t) * scale);
  let { x, y, w, h } = rect;
  let start = 0;
  while (start < kept.length) {
    const side = Math.min(w, h);
    let end = start + 1;
    let sum = areas[start];
    // Grow the row while it makes its worst aspect ratio no worse.
    while (end < kept.length) {
      const next = sum + areas[end];
      if (worst(areas.slice(start, end + 1), next, side) > worst(areas.slice(start, end), sum, side)) break;
      sum = next;
      end++;
    }
    if (w >= h) {
      // A column on the left, its items stacked downwards.
      const cw = Math.min(w, sum / h);
      let cy = y;
      for (let i = start; i < end; i++) {
        const ih = end - 1 === i ? y + h - cy : areas[i] / cw;
        out.push({ item: kept[i], rect: { x, y: cy, w: cw, h: ih } });
        cy += ih;
      }
      x += cw;
      w -= cw;
    } else {
      // A strip on top, its items side by side.
      const rh = Math.min(h, sum / w);
      let cx = x;
      for (let i = start; i < end; i++) {
        const iw = end - 1 === i ? x + w - cx : areas[i] / rh;
        out.push({ item: kept[i], rect: { x: cx, y, w: iw, h: rh } });
        cx += iw;
      }
      y += rh;
      h -= rh;
    }
    start = end;
  }
  return out;
}
