import type { Cue } from './types';

/**
 * Returns the cues sorted by start time, dropping entries with invalid times. The input array is not modified.
 * `cueIndexAt` expects its input prepared this way.
 */
export function prepareCues(cues: readonly Cue[]): Cue[] {
  return cues
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => a.start - b.start);
}

/**
 * Index of the cue showing at time `t` (seconds on the video clock), or -1 in a gap. A cue covers [start, end).
 * Binary search for the last cue starting at or before `t`; `cues` must be sorted by start (see `prepareCues`).
 * When cues overlap, the one that started last wins, falling back to an earlier one that still covers `t`.
 */
export function cueIndexAt(cues: readonly Cue[], t: number): number {
  if (!Number.isFinite(t)) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.start <= t) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // Usually only the first step runs; walking back covers a long cue that an overlapping later one has ended inside.
  for (let i = last; i >= 0 && i > last - 4; i--) if (t < cues[i]!.end) return i;
  return -1;
}
