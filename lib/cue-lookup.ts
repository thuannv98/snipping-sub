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

/** Running maximum of `end` over each prepared list, so `cuesAt` knows when walking back can stop. */
const maxEnds = new WeakMap<readonly Cue[], Float64Array>();

function maxEndsOf(cues: readonly Cue[]): Float64Array {
  let m = maxEnds.get(cues);
  if (!m || m.length !== cues.length) {
    m = new Float64Array(cues.length);
    let max = -Infinity;
    for (let i = 0; i < cues.length; i++) m[i] = max = Math.max(max, cues[i]!.end);
    maxEnds.set(cues, m);
  }
  return m;
}

/**
 * Indices of every cue showing at time `t`, in start order (earliest first), or [] in a gap. A cue covers
 * [start, end). `cues` must be sorted by start (see `prepareCues`) and not changed in place afterwards: the running
 * maximum of the ends is cached per array.
 *
 * Scanned episodes never overlap, so this gives at most one index, the one `cueIndexAt` gives. Imported subtitle files
 * may (two speakers, a sign and a line of dialogue): then every line on screen is listed, however long ago it started.
 */
export function cuesAt(cues: readonly Cue[], t: number): number[] {
  if (!Number.isFinite(t) || !cues.length) return [];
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
  if (last < 0) return [];
  const maxEnd = maxEndsOf(cues);
  const out: number[] = [];
  // Nothing at or before `i` ends after `t` once the running maximum does not: stop there.
  for (let i = last; i >= 0 && maxEnd[i]! > t; i--) if (t < cues[i]!.end) out.push(i);
  return out.reverse();
}
