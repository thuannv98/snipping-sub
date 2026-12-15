/**
 * Noise filter run on the finished line list of a scan, after caption building and the band filter. Pure logic: no
 * DOM, no `chrome`.
 *
 * Caption building decides line by line as readings arrive. Some noise only shows once the whole list is known: a
 * line broken in two by one missed frame, and a stray character read in a single frame.
 */
import type { Caption } from './captions';

/** Two adjacent lines with the same text and a gap shorter than this (seconds) are one line broken by a missed frame. */
export const REPEAT_MAX_GAP_SECONDS = 0.3;
/** A line this short (in characters) read no more than `LONE_MAX_READS` times is dropped as noise. */
export const LONE_MAX_CHARS = 1;
export const LONE_MAX_READS = 1;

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

/** Drop single characters read only once: scene detail or a misread frame, not dialogue. */
export function dropLoneReads(captions: readonly Caption[]): Caption[] {
  return captions.filter((c) => !(c.text.length <= LONE_MAX_CHARS && c.reads <= LONE_MAX_READS));
}

/**
 * The whole filter. Merging runs first, so a short line broken in two is counted with all its reads before the lone
 * read rule looks at it.
 */
export function denoiseCaptions(captions: readonly Caption[]): Caption[] {
  return dropLoneReads(mergeRepeats(captions));
}
