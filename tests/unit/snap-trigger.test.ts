import { describe, expect, it } from 'vitest';
import {
  CADENCE_BACKLOG_LIMIT_SECONDS,
  CHANGE_BACKLOG_LIMIT_SECONDS,
  CHANGE_THROTTLE_MARGIN,
  DEFAULT_OCR_MS,
  MAX_SNAP_GAP_SECONDS,
  THUMB_H,
  THUMB_W,
  backlogSeconds,
  largestChangedCluster,
  medianOcrMs,
  regionChanged,
  snapDecision,
  toGray,
} from '../../lib/snap-trigger';

const W = THUMB_W;
const H = THUMB_H;

/** mulberry32, so the images are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A video background behind the subtitle region: a soft gradient with some texture. */
function background(seed = 1): Uint8Array {
  const r = rng(seed);
  const g = new Uint8Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) g[y * W + x] = Math.round(70 + (x / W) * 50 + (y / H) * 20 + r() * 12);
  return g;
}

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

/** Light noise: every pixel moves by up to `amp`, plus a per 8x8 block offset like compression flicker. */
function noisy(src: Uint8Array, amp: number, seed: number): Uint8Array {
  const r = rng(seed);
  const block = new Map<number, number>();
  const out = new Uint8Array(src.length);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const k = (y >> 3) * 100 + (x >> 3);
      if (!block.has(k)) block.set(k, (r() * 2 - 1) * amp);
      out[y * W + x] = clamp(src[y * W + x]! + block.get(k)! + (r() * 2 - 1) * amp);
    }
  return out;
}

/**
 * A subtitle character as it lands on the thumbnail: a `size`-pixel box with three horizontal strokes and one
 * vertical, white blended with the background by downscaling (`ink` 0..1), plus a darker outline around the strokes.
 */
function drawChar(img: Uint8Array, x0: number, y0: number, size: number, ink = 0.6, variant = 0): void {
  const strokeRows = variant % 2 ? [0.2, 0.8] : [0.15, 0.5, 0.85];
  const strokeCols = variant % 3 === 2 ? [0.3, 0.7] : [0.5];
  const on = (dx: number, dy: number) =>
    strokeRows.some((f) => Math.round(f * (size - 1)) === dy) ||
    strokeCols.some((f) => Math.round(f * (size - 1)) === dx);
  for (let dy = 0; dy < size; dy++)
    for (let dx = 0; dx < size; dx++) {
      const i = (y0 + dy) * W + x0 + dx;
      if (on(dx, dy)) img[i] = clamp(img[i]! * (1 - ink) + 240 * ink);
      else if (on(dx - 1, dy) || on(dx + 1, dy) || on(dx, dy - 1) || on(dx, dy + 1)) img[i] = clamp(img[i]! * 0.75);
    }
}

function meanDiff(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length;
}

describe('regionChanged', () => {
  it('snaps a two-character line appearing on an empty region, which the old whole-region mean missed', () => {
    const empty = background();
    // Two characters about 8 thumbnail pixels tall: a 540x135 crop with 36-pixel text.
    const line = background();
    drawChar(line, 56, 18, 8, 0.6, 0);
    drawChar(line, 65, 18, 8, 0.6, 1);
    expect(meanDiff(empty, line)).toBeLessThan(4); // the M1 criterion (mean over the region > 4) did not fire
    expect(regionChanged(empty, line, W, H)).toBe(true);
    // Also on top of light noise between the two frames.
    expect(regionChanged(noisy(empty, 3, 7), noisy(line, 3, 8), W, H)).toBe(true);
  });

  it('snaps one small character on a wide crop (1280 pixels, text about 5 thumbnail pixels)', () => {
    const empty = background(2);
    const line = background(2);
    drawChar(line, 61, 20, 5, 0.5, 0);
    expect(regionChanged(empty, line, W, H)).toBe(true);
  });

  it('does not snap identical frames with light noise and compression flicker', () => {
    const base = background(3);
    for (let seed = 1; seed <= 20; seed++) {
      expect(regionChanged(noisy(base, 4, seed), noisy(base, 4, seed + 100), W, H)).toBe(false);
    }
  });

  it('does not snap the same line under light noise', () => {
    const line = background(4);
    for (let i = 0; i < 6; i++) drawChar(line, 30 + i * 10, 16, 9, 0.7, i);
    expect(regionChanged(noisy(line, 4, 1), noisy(line, 4, 2), W, H)).toBe(false);
  });

  it('does not snap a speck inside one cell', () => {
    const a = background(5);
    const b = background(5);
    for (let y = 9; y < 11; y++) for (let x = 41; x < 43; x++) b[y * W + x] = 250;
    expect(largestChangedCluster(a, b, W, H)).toBe(1);
    expect(regionChanged(a, b, W, H)).toBe(false);
  });

  it('snaps a whole line replaced by another one', () => {
    const before = background(6);
    const after = background(6);
    for (let i = 0; i < 10; i++) {
      drawChar(before, 14 + i * 10, 16, 9, 0.7, i);
      drawChar(after, 14 + i * 10, 16, 9, 0.7, i + 1);
    }
    expect(largestChangedCluster(before, after, W, H)).toBeGreaterThan(10);
    expect(regionChanged(before, after, W, H)).toBe(true);
  });

  it('snaps a line disappearing', () => {
    const line = background(7);
    drawChar(line, 60, 14, 8, 0.6, 0);
    expect(regionChanged(line, background(7), W, H)).toBe(true);
  });
});

describe('snapDecision', () => {
  const base = background(8);
  const same = noisy(base, 2, 1);
  const withLine = background(8);
  drawChar(withLine, 60, 14, 8, 0.6, 0);
  drawChar(withLine, 69, 14, 8, 0.6, 1);
  const at = (vt: number, lastVt: number | null, gray = same, backlog = 0) =>
    snapDecision({ gray, lastGray: lastVt === null ? null : base, w: W, h: H, vt, lastVt, backlog });

  it('snaps the first frame', () => {
    expect(at(10, null)).toEqual({ snap: true, reason: 'first' });
  });

  it('does not snap an unchanged region before the cadence gap', () => {
    expect(at(10.3, 10)).toEqual({ snap: false, reason: 'none' });
  });

  it('snaps an unchanged region once MAX_SNAP_GAP_SECONDS of video have passed', () => {
    expect(MAX_SNAP_GAP_SECONDS).toBe(0.5);
    expect(at(10 + MAX_SNAP_GAP_SECONDS, 10)).toEqual({ snap: true, reason: 'cadence' });
    expect(at(11.2, 10)).toEqual({ snap: true, reason: 'cadence' });
  });

  it('treats the clock going backwards as a gap', () => {
    expect(at(5, 10)).toEqual({ snap: true, reason: 'cadence' });
  });

  it('drops a cadence snap when the OCR queue is long, never a change snap', () => {
    const long = CADENCE_BACKLOG_LIMIT_SECONDS + 0.5;
    expect(at(11, 10, same, long)).toEqual({ snap: false, reason: 'cadence-skipped' });
    expect(at(10.1, 10, withLine, long)).toEqual({ snap: true, reason: 'change' });
  });

  it('snaps on change whatever the gap', () => {
    expect(at(10.05, 10, withLine)).toEqual({ snap: true, reason: 'change' });
  });

  describe('change snaps with a long OCR queue', () => {
    const long = CHANGE_BACKLOG_LIMIT_SECONDS + 1;
    const ocrMs = 100;
    const wallAt = (wallMs: number, backlog: number, lastWallMs: number | null = 0) =>
      snapDecision({
        gray: withLine,
        lastGray: base,
        w: W,
        h: H,
        vt: 10.05,
        lastVt: 10,
        backlog,
        wallMs,
        lastWallMs,
        ocrMs,
      });

    it('puts a change snap off until CHANGE_THROTTLE_MARGIN OCR times have passed since the last snap', () => {
      expect(wallAt(ocrMs * CHANGE_THROTTLE_MARGIN - 1, long)).toEqual({ snap: false, reason: 'change-throttled' });
      expect(wallAt(ocrMs * CHANGE_THROTTLE_MARGIN, long)).toEqual({ snap: true, reason: 'change' });
    });

    it('does not space change snaps while the queue is within the limit', () => {
      expect(wallAt(1, CHANGE_BACKLOG_LIMIT_SECONDS)).toEqual({ snap: true, reason: 'change' });
    });

    it('does not throttle without wall times (older callers)', () => {
      expect(wallAt(1, long, null)).toEqual({ snap: true, reason: 'change' });
      expect(at(10.05, 10, withLine, long)).toEqual({ snap: true, reason: 'change' });
    });

    it('keeps the queue bounded when the region changes on every tick and OCR is slower than the snaps (Windows case)', () => {
      // Playback at 1x (the pace's floor), a tick every 33 ms, a different frame on every tick, OCR at 101 ms a frame:
      // without the throttle the queue gains about two frames every 100 ms.
      const frames = [base, withLine];
      const tickMs = 33;
      const readMs = 101;
      let queue = 0;
      let busyUntil = 0;
      let lastGray: Uint8Array | null = null;
      let lastVt: number | null = null;
      let lastWall: number | null = null;
      let snaps = 0;
      let maxQueue = 0;
      for (let tick = 0; tick < 18_000; tick++) {
        const now = tick * tickMs;
        // OCR works off the queue in the background.
        while (queue > 0 && busyUntil <= now) {
          queue--;
          busyUntil = Math.max(busyUntil, now - tickMs) + readMs;
        }
        const d = snapDecision({
          gray: frames[tick % 2]!,
          lastGray,
          w: W,
          h: H,
          vt: now / 1000,
          lastVt,
          backlog: backlogSeconds(queue, [readMs]),
          wallMs: now,
          lastWallMs: lastWall,
          ocrMs: readMs,
        });
        if (d.snap) {
          queue++;
          snaps++;
          lastGray = frames[tick % 2]!;
          lastVt = now / 1000;
          lastWall = now;
        }
        maxQueue = Math.max(maxQueue, queue);
      }
      // About ten minutes of video. The queue stays near CHANGE_BACKLOG_LIMIT_SECONDS of work, not hundreds of seconds.
      expect(CHANGE_BACKLOG_LIMIT_SECONDS).toBe(3);
      expect(backlogSeconds(maxQueue, [readMs])).toBeLessThan(3.5);
      // And it still reads as many frames as OCR can: close to one per CHANGE_THROTTLE_MARGIN reads.
      expect(snaps).toBeGreaterThan(((18_000 * tickMs) / (readMs * CHANGE_THROTTLE_MARGIN)) * 0.95);
    });
  });
});

describe('backlogSeconds', () => {
  it('assumes DEFAULT_OCR_MS per frame before any OCR time is known', () => {
    expect(backlogSeconds(0, [])).toBe(0);
    expect(backlogSeconds(10, [])).toBeCloseTo((10 * DEFAULT_OCR_MS) / 1000);
  });

  it('uses the median of recent OCR times', () => {
    expect(backlogSeconds(50, [30, 28, 200, 29, 31])).toBeCloseTo(1.5);
    expect(medianOcrMs([30, 28, 200, 29, 31])).toBe(30);
    expect(medianOcrMs([])).toBe(DEFAULT_OCR_MS);
  });
});

describe('toGray', () => {
  it('keeps the M1 weights', () => {
    expect([...toGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]))]).toEqual([
      255, 0, 76,
    ]);
  });
});
