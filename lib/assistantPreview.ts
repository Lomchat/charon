// The live text preview of a Claude block (`assistant_preview`, agent >= 0.185.0):
// how a frame lands on the previewed text. Shared by the browser's transcript
// reducer and the hub's answer stream (`POST /api/sessions/[id]/ask`).
// Browser-safe, no imports.

/** A preview frame on the previewed text: `offset` 0 restarts it, a delta at
 *  its end extends it (offsets are UTF-16 units, JS `length`); one past a gap
 *  (a frame missed while reconnecting) is dropped — the block's
 *  `assistant_text` brings the whole text anyway. */
export function applyPreview(preview: string, ev: { delta?: string; offset?: number; clear?: boolean }): string {
  if (ev.clear === true) return '';
  const delta = typeof ev.delta === 'string' ? ev.delta : '';
  if (ev.offset === 0) return delta;
  return ev.offset === preview.length && preview ? preview + delta : preview;
}
