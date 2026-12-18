/**
 * Subtitle band filter. Pure logic: no DOM, no `chrome`.
 *
 * Subtitles always sit in the same horizontal band of the frame, while watermarks and scene text wander around.
 * After the scan, find the band with the most text and rebuild the line list from segments inside that band only.
 */
import { closeCaption, emptyCaptionState, feedReading, readingText, type Caption } from './captions';

/** One OCR segment with its vertical position, as fractions of the OCR image height. */
export interface BandItem {
  text: string;
  /** Vertical centre. */
  cy: number;
  /** Height. */
  h: number;
}

/** Every segment read in one frame, kept until the scan ends. */
export interface BandReading {
  vt: number;
  items: BandItem[];
}

export interface BandResult {
  /** Lines rebuilt from the segments inside the band. */
  captions: Caption[];
  /** Segments dropped for lying outside the band. */
  dropped: number;
  /** Band centre and tolerance, as fractions of the OCR image height. */
  centre: number;
  tolerance: number;
}

/** Fewer segments than this in the whole scan is too little data to trust a band. */
export const BAND_MIN_ITEMS = 20;
const BINS = 40;

/** Add the band position of an OCR segment, from its pixel box and the OCR image height. */
export function withBandPosition<T extends { text: string; box: { y: number; height: number } }>(
  item: T,
  frameHeight: number,
): T & BandItem {
  return { ...item, cy: (item.box.y + item.box.height / 2) / frameHeight, h: item.box.height / frameHeight };
}

/**
 * Find the subtitle band and rebuild the lines from segments inside it, closing the last line at `endAt`.
 * Returns null when there is too little text to find a band; the caller then keeps the lines it has.
 */
export function refineByBand(readings: readonly BandReading[], endAt: number): BandResult | null {
  const all = readings.flatMap((r) => r.items);
  if (all.length < BAND_MIN_ITEMS) return null;
  const hist = new Array<number>(BINS).fill(0);
  for (const it of all) hist[Math.min(BINS - 1, Math.floor(it.cy * BINS))]! += it.text.length;
  // Combine two adjacent bins so a band straddling a bin boundary is not split in half.
  let best = 0;
  for (let i = 1; i < BINS - 1; i++) if (hist[i]! + hist[i + 1]! > hist[best]! + hist[best + 1]!) best = i;
  const inPeak = all.filter((it) => Math.abs(it.cy - (best + 1) / BINS) <= 1.5 / BINS);
  const heights = inPeak.map((it) => it.h).sort((a, b) => a - b);
  const lineH = heights[Math.floor(heights.length / 2)] ?? 0.1;
  const centre =
    inPeak.reduce((a, it) => a + it.cy * it.text.length, 0) /
    Math.max(
      1,
      inPeak.reduce((a, it) => a + it.text.length, 0),
    );
  // Allow one and a half lines of drift: two-line subtitles are still kept.
  const tolerance = Math.max(0.05, lineH * 1.5);
  const state = emptyCaptionState();
  let dropped = 0;
  for (const r of readings) {
    const kept = r.items.filter((it) => Math.abs(it.cy - centre) <= tolerance);
    dropped += r.items.length - kept.length;
    feedReading(state, readingText(kept), r.vt);
  }
  closeCaption(state, endAt);
  return { captions: state.captions, dropped, centre, tolerance };
}
