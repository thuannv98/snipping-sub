/**
 * Turns a stream of OCR readings into subtitle lines. Pure logic: no DOM, no `chrome`.
 *
 * A reading is the text read from one captured frame, stamped with the video time of that frame. Consecutive
 * readings of the same line are merged, an empty reading ends the current line, and the line's text is decided by
 * vote across its readings.
 */
import { similarity } from './similarity';
import type { Cue } from './types';

/** One merged subtitle line, in seconds of video time. `reads` is how many readings were merged into it. */
export interface Caption {
  start: number;
  end: number;
  text: string;
  reads: number;
}

/** The line still being read. `text` is its first reading until it is closed; `votes` counts each variant. */
export interface OpenCaption extends Caption {
  votes: Map<string, number>;
}

/** Merging state: closed lines so far, and the line still open. */
export interface CaptionState {
  captions: Caption[];
  current: OpenCaption | null;
}

/** One OCR reading: text of a frame and its video time. Empty text means no subtitle was read in that frame. */
export interface Reading {
  vt: number;
  text: string;
}

/** Two readings at least this similar are the same line. */
export const SAME_CAPTION_SIMILARITY = 0.7;
/** A closed line this short (in characters) and shorter than `NOISE_MAX_SECONDS` is dropped as noise. */
export const NOISE_MAX_CHARS = 1;
export const NOISE_MAX_SECONDS = 0.4;

export function emptyCaptionState(): CaptionState {
  return { captions: [], current: null };
}

/**
 * Whether two readings are the same line. Ratio similarity does not work for short strings
 * ("拦佳她" and "拦住她" are only 67% similar), so add a rule: same length and exactly one character off is the same line.
 * Different lengths are never merged that way, because "没事吧" followed by "没事" are two real lines.
 */
export function sameCaption(a: string, b: string): boolean {
  if (similarity(a, b) >= SAME_CAPTION_SIMILARITY) return true;
  if (a.length !== b.length || a.length < 2) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  return diff <= 1;
}

/** Close the open line at video time `at`, if any, and keep it unless it is noise. */
export function closeCaption(state: CaptionState, at: number): void {
  const c = state.current;
  if (!c) return;
  c.end = at;
  // Use the most frequent reading as the line's text: OCR often wobbles by a character or two between frames.
  c.text = [...c.votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  state.current = null;
  // A single character seen for under 0.4 seconds is noise (scene detail read as text), not dialogue.
  if (c.text.length <= NOISE_MAX_CHARS && c.end - c.start < NOISE_MAX_SECONDS) return;
  state.captions.push({ start: c.start, end: c.end, text: c.text, reads: c.reads });
}

/** Add one reading: extend the open line if it is the same line, otherwise close it and open a new one. */
export function feedReading(state: CaptionState, text: string, vt: number): void {
  const c = state.current;
  if (!text) return closeCaption(state, vt);
  if (c && sameCaption(text, c.text)) {
    c.end = vt;
    c.reads++;
    c.votes.set(text, (c.votes.get(text) ?? 0) + 1);
    return;
  }
  closeCaption(state, vt);
  state.current = { start: vt, end: vt, text, reads: 1, votes: new Map([[text, 1]]) };
}

/** The text of one reading: the OCR segments of a frame, trimmed and joined in order. */
export function readingText(items: readonly { text: string }[]): string {
  return items.map((it) => it.text.trim()).join('');
}

/** Incremental wrapper around `feedReading` and `closeCaption`, for a scan that is still running. */
export class CaptionBuilder {
  private state = emptyCaptionState();

  feed(text: string, vt: number): void {
    feedReading(this.state, text, vt);
  }

  /** Close the open line at `at` (the end of the scanned span) and return every line so far. */
  close(at: number): Caption[] {
    closeCaption(this.state, at);
    return this.state.captions;
  }

  /** Lines closed so far. */
  get captions(): readonly Caption[] {
    return this.state.captions;
  }
}

/** Merge a whole stream of readings, closing the last line at `endAt`. */
export function buildCaptions(readings: Iterable<Reading>, endAt: number): Caption[] {
  const b = new CaptionBuilder();
  for (const r of readings) b.feed(r.text, r.vt);
  return b.close(endAt);
}

export function captionsToCues(captions: readonly Caption[]): Cue[] {
  return captions.map((c) => ({ start: c.start, end: c.end, source: c.text }));
}

/** Readings in, cues of the shared data contract out. */
export function readingsToCues(readings: Iterable<Reading>, endAt: number): Cue[] {
  return captionsToCues(buildCaptions(readings, endAt));
}
