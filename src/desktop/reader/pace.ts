/** The wait after a key before the reader beside the editor is redrawn, and the most it grows to. */
const LIVE_DELAY_MS = 120;
const LIVE_DELAY_MAX_MS = 2_000;

/**
 * How long typing must pause before the next live redraw. Every redraw goes through the whole
 * document, so in a large one it takes seconds and blocks the keys typed meanwhile. Waiting as
 * long as the last redraw took keeps it out of a burst of typing; a small document stays at 120 ms.
 */
export function liveDelay(lastRedrawMs: number): number {
  return Math.min(LIVE_DELAY_MAX_MS, Math.max(LIVE_DELAY_MS, lastRedrawMs));
}
