/**
 * Compare a scan against a baseline scan of the same video span. Pure logic: no DOM, no `chrome`.
 * Used by tests against the real scans in `fixtures/`.
 */
import { similarity } from './similarity';

/** A baseline line counts as found when some line of the scan is at least this similar. */
export const RECALL_SIMILARITY = 0.7;

export interface Recall<T> {
  /** Baseline lines matched by the scan. */
  found: number;
  /** Baseline line count. */
  total: number;
  /** Baseline lines with no match in the scan. */
  missed: T[];
  /** Scan lines with no match in the baseline. */
  extra: T[];
}

export function compareToBaseline<T extends { text: string }>(baseline: readonly T[], scan: readonly T[]): Recall<T> {
  const missed = baseline.filter((b) => !scan.some((c) => similarity(b.text, c.text) >= RECALL_SIMILARITY));
  const extra = scan.filter((c) => !baseline.some((b) => similarity(b.text, c.text) >= RECALL_SIMILARITY));
  return { found: baseline.length - missed.length, total: baseline.length, missed, extra };
}

/** Baseline: the slowest scan that covered at least 90% of this scan's video span. A scan stopped early cannot be a baseline. */
export function pickBaseline<T extends { videoSeconds: number; requestedRate: number }>(
  scans: Record<string, T>,
  r: T,
): T | null {
  return (
    Object.values(scans)
      .filter((s) => s.videoSeconds >= r.videoSeconds * 0.9)
      .sort((a, b) => a.requestedRate - b.requestedRate)[0] ?? null
  );
}

/** Timed lines, as stored in episodes and control scans (`Cue`: `source`) or fixtures (`text`). */
export interface TimedLine {
  start: number;
  end: number;
  text: string;
}

export interface TimedRecallOptions {
  /** Seconds of slack around each line when testing for overlap. Fast scans stamp lines 0.1 to 0.5 s late. */
  slack?: number;
  /** Only baseline and scan lines that overlap this span [from, to] (seconds) are compared. */
  window?: [number, number];
}

/** Default slack for `compareTimed`: covers the 0.1 to 0.5 s lag of fast scans with room to spare. */
export const TIMED_SLACK_SECONDS = 1;

/** Lines of at most this many characters (spaces ignored) count as short in `shortCount`. */
export const SHORT_LINE_CHARS = 2;

const overlaps = (a: TimedLine, b: TimedLine, slack: number) => a.start - slack <= b.end && b.start - slack <= a.end;

/**
 * Like `compareToBaseline`, but a baseline line counts as found only when a similar scan line also overlaps it in
 * time. Without this, one `好` in the scan would "find" every `好` of the baseline, which hides exactly the short
 * lines being counted. A scan line may match several baseline lines (a line the baseline split in two).
 */
export function compareTimed<T extends TimedLine>(
  baseline: readonly T[],
  scan: readonly T[],
  { slack = TIMED_SLACK_SECONDS, window }: TimedRecallOptions = {},
): Recall<T> {
  const inWindow = (x: T, pad = 0) => !window || (x.end >= window[0] - pad && x.start <= window[1] + pad);
  const base = baseline.filter((x) => inWindow(x));
  // Scan lines just outside the window can still match a baseline line at its edge (the scan's lag); only those
  // inside it can count as extra.
  const lines = scan.filter((x) => inWindow(x, slack));
  const match = (a: T, b: T) => overlaps(a, b, slack) && similarity(a.text, b.text) >= RECALL_SIMILARITY;
  const missed = base.filter((b) => !lines.some((c) => match(b, c)));
  const extra = lines.filter((c) => inWindow(c) && !base.some((b) => match(b, c)));
  return { found: base.length - missed.length, total: base.length, missed, extra };
}

/** Characters in a line, spaces ignored (code points, so CJK counts one per character). */
export function lineLength(text: string): number {
  return [...text.replace(/\s+/g, '')].length;
}

/** How many of `lines` are 1 to `SHORT_LINE_CHARS` characters long. */
export function shortCount(lines: readonly { text: string }[]): number {
  return lines.filter((l) => {
    const n = lineLength(l.text);
    return n >= 1 && n <= SHORT_LINE_CHARS;
  }).length;
}
