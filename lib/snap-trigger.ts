// When the pre-scan snaps the subtitle region for OCR (B-02). Pure: no DOM, no `chrome`; the offscreen document feeds
// it grayscale thumbnails of the region and the video clock.
//
// Until M1 a frame was snapped when the mean absolute difference over a 64x16 thumbnail passed 4 (0..255 scale). A line
// of one or two characters changes only a small share of the region, so its mean can stay under that bar and the line
// is never read. Here the thumbnail is split into cells; a cell counts as changed when the mean absolute difference of
// its pixels passes CELL_DIFF_THRESHOLD, and the region counts as changed when changed cells form a connected cluster
// (8-neighbour) of at least MIN_CLUSTER_CELLS. Light noise and compression flicker move every pixel a little, which
// stays far under the cell bar; a character moves a few cells a lot.
//
// On top of that, a minimum cadence: if MAX_SNAP_GAP_SECONDS of video pass without a snap, snap anyway. That catches a
// line first snapped mid-fade, whose full frame differs too little from the faded one. A cadence snap is dropped when
// the OCR queue is already long (CADENCE_BACKLOG_LIMIT_SECONDS).
//
// A snap triggered by change is never dropped, but it can be put off. The pace (lib/scan-pace.ts) slows playback to
// keep the queue short, and it stops at 1x. When the region changes faster than OCR reads even at 1x (motion behind the
// subtitles: a Windows WebGPU run snapped 10.6 frames per video second at 101 ms each and ended with 1357 frames still
// queued), the queue grew without bound. So once the queue holds CHANGE_BACKLOG_LIMIT_SECONDS of
// work, a change snap waits until CHANGE_THROTTLE_MARGIN times the recent OCR time has passed on the wall clock since
// the last snap. The last snapped thumbnail is kept, so the change still counts and is snapped as soon as the wait is
// over: a line is read late, not lost, unless it lasts less than about one OCR read.

import { THROTTLE_SPACING } from './scan-pace';

/**
 * Thumbnail size. 64x16 put a character of a 1280-wide crop into about one pixel column and smeared it into its
 * neighbours; 128x32 keeps a character at 4 to 9 pixels wide for crops between 540 and 1280 pixels. The cost is
 * reading 4096 pixels instead of 1024 per tick (about 30 ticks a second): well under a millisecond.
 */
export const THUMB_W = 128;
export const THUMB_H = 32;
/** Cell side in thumbnail pixels: 4x4 gives a 32x8 grid, one or two cells per character at typical subtitle sizes. */
export const CELL = 4;
/**
 * Mean absolute difference over a cell's pixels (0..255) above which the cell counts as changed. On the synthetic
 * images of the unit tests, a character changes its cells by 20 to 60 and still forms a cluster at 18; two noisy
 * copies of one frame (up to +-8 per pixel between them) start forming clusters at 8. 12 sits between.
 */
export const CELL_DIFF_THRESHOLD = 12;
/** Changed cells that must touch (8-neighbour) for the region to count as changed. Two: one character, partly. */
export const MIN_CLUSTER_CELLS = 2;
/** Provisional (B-02): at most this much video time between two snaps, even with no change. Tune from measurements. */
export const MAX_SNAP_GAP_SECONDS = 0.5;
/**
 * A cadence snap is dropped when the OCR queue already holds this much work (estimated wall seconds). Half of the
 * 2-second budget for the queue at the end of an 8x scan, so cadence snaps alone can never push it past.
 */
export const CADENCE_BACKLOG_LIMIT_SECONDS = 1;
/**
 * From this much OCR work queued (estimated wall seconds), change snaps are spaced by the OCR time. Under the pace's
 * hold mark (QUEUE_HOLD_SECONDS), so a region that changes all the time is handled by spacing the snaps, and the pace
 * sets the rate from the OCR speed (`changesOutpaceOcr` in lib/scan-pace.ts) instead of slowing to 1x.
 */
export const CHANGE_BACKLOG_LIMIT_SECONDS = 1;
/** Spacing of change snaps past that backlog, in recent OCR times: above 1 so the queue drains instead of holding. */
export const CHANGE_THROTTLE_MARGIN = THROTTLE_SPACING;
/** OCR time per frame assumed before any frame has been read (ms). M1 measured 28 to 39 ms on a 540x135 crop. */
export const DEFAULT_OCR_MS = 40;

/** RGBA pixels (canvas `ImageData.data`) to 8-bit gray, same weights as before (0.30 R, 0.59 G, 0.11 B). */
export function toGray(rgba: Uint8ClampedArray | Uint8Array): Uint8Array {
  const g = new Uint8Array(rgba.length >> 2);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    g[j] = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
  }
  return g;
}

export interface ChangeOptions {
  cell?: number;
  cellThreshold?: number;
  minCluster?: number;
}

/**
 * Size (in cells) of the largest connected cluster of changed cells between two gray images of `w` x `h`. Cells on the
 * right and bottom edges may be partial when `w` or `h` is not a multiple of the cell side.
 */
export function largestChangedCluster(
  a: Uint8Array,
  b: Uint8Array,
  w: number,
  h: number,
  opts: ChangeOptions = {},
): number {
  const cell = opts.cell ?? CELL;
  const threshold = opts.cellThreshold ?? CELL_DIFF_THRESHOLD;
  const cw = Math.ceil(w / cell);
  const ch = Math.ceil(h / cell);
  const sum = new Float64Array(cw * ch);
  const count = new Uint32Array(cw * ch);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const crow = Math.floor(y / cell) * cw;
    for (let x = 0; x < w; x++) {
      const c = crow + Math.floor(x / cell);
      sum[c]! += Math.abs(a[row + x]! - b[row + x]!);
      count[c]!++;
    }
  }
  const changed = new Uint8Array(cw * ch);
  for (let c = 0; c < changed.length; c++) changed[c] = count[c]! && sum[c]! / count[c]! > threshold ? 1 : 0;

  // Flood fill the changed cells, 8-neighbour (diagonal strokes join).
  let best = 0;
  const stack: number[] = [];
  for (let start = 0; start < changed.length; start++) {
    if (!changed[start]) continue;
    changed[start] = 0;
    stack.push(start);
    let size = 0;
    while (stack.length) {
      const c = stack.pop()!;
      size++;
      const cx = c % cw;
      const cy = (c - cx) / cw;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= ch) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= cw) continue;
          const n = ny * cw + nx;
          if (changed[n]) {
            changed[n] = 0;
            stack.push(n);
          }
        }
      }
    }
    if (size > best) best = size;
  }
  return best;
}

/** True when the region changed enough to read again: a cluster of at least `minCluster` changed cells. */
export function regionChanged(a: Uint8Array, b: Uint8Array, w: number, h: number, opts: ChangeOptions = {}): boolean {
  return largestChangedCluster(a, b, w, h, opts) >= (opts.minCluster ?? MIN_CLUSTER_CELLS);
}

/** Estimated wall seconds of OCR work waiting in the queue: frames queued times the median of recent OCR times. */
export function backlogSeconds(queued: number, recentOcrMs: readonly number[]): number {
  if (!queued) return 0;
  return (queued * medianOcrMs(recentOcrMs)) / 1000;
}

/** Median of recent OCR times (ms), DEFAULT_OCR_MS before any frame was read. */
export function medianOcrMs(recentOcrMs: readonly number[]): number {
  if (!recentOcrMs.length) return DEFAULT_OCR_MS;
  const s = [...recentOcrMs].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)]!;
}

export interface SnapInput {
  /** Gray thumbnail of the region now, `w` x `h`. */
  gray: Uint8Array;
  /** Gray thumbnail at the last snap, or null before the first one. */
  lastGray: Uint8Array | null;
  w: number;
  h: number;
  /** Video time now and at the last snap (seconds). */
  vt: number;
  lastVt: number | null;
  /** Estimated OCR backlog (wall seconds), see `backlogSeconds`. */
  backlog: number;
  /** Wall clock now and at the last snap (ms), and the recent OCR time per frame (ms), to space change snaps. */
  wallMs?: number;
  lastWallMs?: number | null;
  ocrMs?: number;
}

/**
 * Why a tick snaps or not. `first`: nothing snapped yet. `change`: the region changed. `cadence`: no change but the
 * gap since the last snap reached MAX_SNAP_GAP_SECONDS. `cadence-skipped`: a cadence snap dropped because the OCR
 * queue is long. `change-throttled`: the region changed, but the queue is past CHANGE_BACKLOG_LIMIT_SECONDS and the
 * last snap is less than CHANGE_THROTTLE_MARGIN OCR times ago. `none`: no snap.
 */
export type SnapReason = 'first' | 'change' | 'change-throttled' | 'cadence' | 'cadence-skipped' | 'none';

export interface SnapOptions extends ChangeOptions {
  maxGapSeconds?: number;
  backlogLimitSeconds?: number;
  changeBacklogLimitSeconds?: number;
}

export function snapDecision(input: SnapInput, opts: SnapOptions = {}): { snap: boolean; reason: SnapReason } {
  const { gray, lastGray, w, h, vt, lastVt, backlog, wallMs, lastWallMs, ocrMs } = input;
  if (!lastGray || lastVt === null) return { snap: true, reason: 'first' };
  if (regionChanged(gray, lastGray, w, h, opts)) {
    const throttle =
      backlog > (opts.changeBacklogLimitSeconds ?? CHANGE_BACKLOG_LIMIT_SECONDS) &&
      wallMs !== undefined &&
      lastWallMs != null &&
      wallMs - lastWallMs < (ocrMs ?? DEFAULT_OCR_MS) * CHANGE_THROTTLE_MARGIN;
    return throttle ? { snap: false, reason: 'change-throttled' } : { snap: true, reason: 'change' };
  }
  // The clock going backwards (a seek) counts as a gap too.
  const gap = vt - lastVt;
  if (gap >= (opts.maxGapSeconds ?? MAX_SNAP_GAP_SECONDS) || gap < 0) {
    if (backlog > (opts.backlogLimitSeconds ?? CADENCE_BACKLOG_LIMIT_SECONDS))
      return { snap: false, reason: 'cadence-skipped' };
    return { snap: true, reason: 'cadence' };
  }
  return { snap: false, reason: 'none' };
}
