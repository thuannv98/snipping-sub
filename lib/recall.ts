/**
 * Compare a scan against a baseline scan of the same video span. Pure logic: no DOM, no `chrome`.
 * Used by the popup's scan report, and by tests against the real scans in `fixtures/`.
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
