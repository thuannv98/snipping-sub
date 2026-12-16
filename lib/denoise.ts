/**
 * Noise filter run on the finished line list of a scan, after caption building and the band filter. Pure logic: no
 * DOM, no `chrome`.
 *
 * Caption building decides line by line as readings arrive. Some noise only shows once the whole list is known: a
 * line broken in two by one missed frame.
 *
 * There is deliberately no rule on how many times a line was read. The scan captures a frame only when the region
 * changes, so a line on a still background is read once however long it stays: a one-word reply such as 好 shown for
 * a second looks the same as a stray character. Very short single characters are already dropped by duration when
 * the line is closed (see `closeCaption`).
 */
import type { Caption } from './captions';

/** Two adjacent lines with the same text and a gap shorter than this (seconds) are one line broken by a missed frame. */
export const REPEAT_MAX_GAP_SECONDS = 0.3;

/** Merge adjacent lines with the same text when the gap between them is under `REPEAT_MAX_GAP_SECONDS`. */
export function mergeRepeats(captions: readonly Caption[]): Caption[] {
  const out: Caption[] = [];
  for (const c of captions) {
    const prev = out[out.length - 1];
    if (prev && prev.text === c.text && c.start - prev.end < REPEAT_MAX_GAP_SECONDS) {
      out[out.length - 1] = { ...prev, end: Math.max(prev.end, c.end), reads: prev.reads + c.reads };
    } else out.push({ ...c });
  }
  return out;
}

/** The whole filter, run on the finished line list. */
export function denoiseCaptions(captions: readonly Caption[]): Caption[] {
  return mergeRepeats(captions);
}
