/**
 * Compare a scan against a baseline scan of the same video span. Pure logic: no DOM, no `chrome`.
 * Used by tests against the real scans in `fixtures/`.
 */
import { similarity } from './similarity';
import { WatermarkFilter } from './watermark';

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
  /**
   * Logos of the episode (`WatermarkFilter.logos`), stripped out of each baseline line before comparing. A control
   * scan reads lines glued to the logo (`抖音原创：云梦说今日来此`) before it has learned the logo, while the normal scan
   * has it dropped (`今日来此`). A baseline line that is only logo is left out.
   */
  logos?: readonly string[];
}

/** Logo forms at least this long are stripped by `stripLogos`; shorter ones would eat dialogue. */
export const LOGO_STRIP_MIN_CHARS = 2;

/**
 * `text` with every occurrence of each logo removed, punctuation and spaces ignored when looking for them. When no logo
 * is found, `text` is returned unchanged (punctuation kept); otherwise what is left, without punctuation.
 */
export function stripLogos(text: string, logos: readonly string[]): string {
  const forms = logos
    .map((l) => WatermarkFilter.strip(l))
    .filter((f) => [...f].length >= LOGO_STRIP_MIN_CHARS)
    .sort((a, b) => b.length - a.length);
  const bare = WatermarkFilter.strip(text);
  let out = bare;
  for (const f of forms) out = out.split(f).join('');
  return out === bare ? text : out;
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
  { slack = TIMED_SLACK_SECONDS, window, logos = [] }: TimedRecallOptions = {},
): Recall<T> {
  const inWindow = (x: T, pad = 0) => !window || (x.end >= window[0] - pad && x.start <= window[1] + pad);
  // Each baseline line with the text it is compared by: logos stripped, logo-only lines left out.
  const base = baseline
    .filter((x) => inWindow(x))
    .map((line) => ({ line, text: stripLogos(line.text, logos) }))
    .filter((b) => b.text.length > 0);
  // Scan lines just outside the window can still match a baseline line at its edge (the scan's lag); only those
  // inside it can count as extra.
  const lines = scan.filter((x) => inWindow(x, slack));
  const match = (b: { line: T; text: string }, c: T) =>
    overlaps(b.line, c, slack) && similarity(b.text, c.text) >= RECALL_SIMILARITY;
  const missed = base.filter((b) => !lines.some((c) => match(b, c))).map((b) => b.line);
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
