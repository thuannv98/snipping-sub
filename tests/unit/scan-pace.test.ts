import { describe, expect, it } from 'vitest';
import {
  DENSE_GAP_SECONDS,
  MIN_SCAN_RATE,
  QUEUE_LIMIT_SECONDS,
  THROTTLE_SPACING,
  decidePace,
  scanProgress,
  type PaceInput,
} from '../../lib/scan-pace';
import { backlogSeconds, snapDecision } from '../../lib/snap-trigger';

const BASE: PaceInput = { requestedRate: 8, cap: 8, backlog: 0, ocrMs: 40, framesPerVideoSecond: 3 };

describe('decidePace', () => {
  it('leaves a fast machine at the requested rate', () => {
    // 40 ms per frame, 3 frames per video second: OCR keeps up with 8.3x, and the queue is empty.
    expect(decidePace(BASE)).toMatchObject({ cap: 8, reason: 'hold' });
  });

  it('lowers the rate to what OCR keeps up with before the queue reaches the limit', () => {
    // 200 ms per frame: OCR keeps up with 5 / 3 = 1.67x. At 8x the queue would gain 3.8 s of work per second.
    const d = decidePace({ ...BASE, ocrMs: 200, backlog: 0.5 });
    expect(d.reason).toBe('slow');
    expect(d.sustainable).toBeCloseTo(5 / 3, 6);
    expect(d.cap).toBe(1.5);
    expect(d.projected).toBeGreaterThan(QUEUE_LIMIT_SECONDS);
  });

  it('drains below the sustainable rate once past the limit, down to the 1x floor', () => {
    const d = decidePace({ ...BASE, cap: 1.5, ocrMs: 200, backlog: 3.5 });
    expect(d).toMatchObject({ cap: MIN_SCAN_RATE, reason: 'slow' });
  });

  it('steps down blindly when the speeds are not known yet', () => {
    expect(decidePace({ ...BASE, ocrMs: undefined, backlog: 2 }).cap).toBe(7.5);
    expect(decidePace({ ...BASE, framesPerVideoSecond: undefined, backlog: 4 }).cap).toBe(7);
  });

  it('raises the rate again when the queue is short', () => {
    // OCR sped up (40 ms): straight back to what it sustains, capped at the requested rate.
    expect(decidePace({ ...BASE, cap: 1.5, backlog: 0.1 })).toMatchObject({ cap: 7.5, reason: 'raise' });
    // Speeds unknown: one step at a time.
    expect(decidePace({ ...BASE, cap: 2, backlog: 0, ocrMs: undefined })).toMatchObject({ cap: 2.5, reason: 'raise' });
    // Never above the requested rate.
    expect(decidePace({ ...BASE, requestedRate: 4, cap: 3.5, backlog: 0 }).cap).toBe(4);
  });

  it('holds between the low and the hold marks', () => {
    // 100 ms per frame, 3 frames per video second at 3x: the queue neither grows nor shrinks.
    expect(decidePace({ ...BASE, cap: 3, ocrMs: 100, backlog: 1 })).toMatchObject({ cap: 3, reason: 'hold' });
  });

  it('never goes above a requested rate under the floor, nor below the floor otherwise', () => {
    expect(decidePace({ ...BASE, requestedRate: 1, cap: 1, ocrMs: 2000, backlog: 10 }).cap).toBe(1);
    expect(decidePace({ ...BASE, cap: 1, ocrMs: 2000, backlog: 10 }).cap).toBe(MIN_SCAN_RATE);
  });

  it('survives junk input', () => {
    const d = decidePace({ requestedRate: NaN, cap: NaN, backlog: NaN, ocrMs: NaN, framesPerVideoSecond: -1 });
    expect(d.cap).toBe(MIN_SCAN_RATE);
    expect(Number.isFinite(d.projected)).toBe(true);
  });
});

describe('scanProgress', () => {
  it('counts the OCR queue, so the end of playback is not the end of the bar', () => {
    // 60 s in, playback done, 20 s of OCR still queued (the Windows report): 75%, not 95%.
    expect(scanProgress({ elapsed: 60, videoLeft: 0, rate: 8, backlog: 20 })).toBeCloseTo(0.75, 6);
  });

  it('moves while OCR reads the last frames', () => {
    let prev = 0;
    for (let s = 0; s <= 20; s++) {
      const p = scanProgress({ elapsed: 60 + s, videoLeft: 0, rate: 8, backlog: 20 - s });
      expect(p).toBeGreaterThan(prev);
      prev = p;
    }
    expect(prev).toBeLessThan(1);
  });

  it('during playback, weighs the video left at the current rate', () => {
    // 10 s in at 8x with 160 video seconds left: 20 s left, a third done.
    expect(scanProgress({ elapsed: 10, videoLeft: 160, rate: 8, backlog: 0 })).toBeCloseTo(1 / 3, 6);
    // A paused or stalled clock counts at the 1x floor, not as forever.
    expect(scanProgress({ elapsed: 10, videoLeft: 10, rate: 0, backlog: 0 })).toBeCloseTo(0.5, 6);
  });

  it('is 0 at the start and for junk input', () => {
    expect(scanProgress({ elapsed: 0, videoLeft: 100, rate: 8, backlog: 0 })).toBe(0);
    expect(scanProgress({ elapsed: NaN, videoLeft: NaN, rate: NaN, backlog: NaN })).toBe(0);
  });
});

/**
 * A scan simulated with a fake clock: the page fast-forwards at min(requested, cap), snaps arrive at a fixed number of
 * frames per video second, one fake OCR reads them one at a time, and the driver polls every 500 ms and hands the cap
 * to the page 100 ms later, as lib/scan-driver.ts does.
 */
function simulate(opts: {
  videoSeconds: number;
  requestedRate: number;
  framesPerVideoSecond: number;
  /** OCR ms per frame as a function of wall time (ms). */
  ocrMsAt: (wallMs: number) => number;
  paced: boolean;
}) {
  const DT = 10;
  const POLL = 500;
  const APPLY_DELAY = 100;
  let wall = 0;
  let video = 0;
  let cap = opts.requestedRate;
  /** The cap the driver last sent; the page gets it APPLY_DELAY later. */
  let driverCap = cap;
  let pending: { at: number; cap: number } | null = null;
  let carry = 0;
  let queued = 0;
  let frames = 0;
  let busyUntil = -1;
  let busyMs = 0;
  const recent: number[] = [];
  let aboveSince: number | null = null;
  let longestAbove = 0;
  let maxBacklog = 0;
  let minCap = cap;
  let playbackEnd: number | null = null;
  const backlogNow = () => backlogSeconds(queued, recent.slice(-20));
  while (wall < 3_600_000) {
    // Page: the cap lands after the driver's round trip.
    if (pending && wall >= pending.at) {
      cap = pending.cap;
      pending = null;
    }
    if (video < opts.videoSeconds) {
      const step = (Math.min(opts.requestedRate, cap) * DT) / 1000;
      const moved = Math.min(step, opts.videoSeconds - video);
      video += moved;
      carry += moved * opts.framesPerVideoSecond;
      while (carry >= 1) {
        carry -= 1;
        queued++;
        frames++;
      }
      if (video >= opts.videoSeconds) playbackEnd = wall;
    }
    // Fake OCR: one frame at a time.
    if (busyUntil >= 0 && wall >= busyUntil) {
      recent.push(busyMs);
      busyUntil = -1;
    }
    if (busyUntil < 0 && queued > 0) {
      queued--;
      busyMs = opts.ocrMsAt(wall);
      busyUntil = wall + busyMs;
    }
    // Driver poll.
    if (opts.paced && wall % POLL === 0 && video < opts.videoSeconds) {
      const sorted = [...recent.slice(-20)].sort((a, b) => a - b);
      const d = decidePace({
        requestedRate: opts.requestedRate,
        cap: driverCap,
        backlog: backlogNow(),
        ocrMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined,
        framesPerVideoSecond: video >= 1 ? frames / video : undefined,
      });
      if (d.cap !== driverCap) {
        driverCap = d.cap;
        pending = { at: wall + APPLY_DELAY, cap: d.cap };
      }
      minCap = Math.min(minCap, d.cap);
    }
    const b = backlogNow();
    maxBacklog = Math.max(maxBacklog, b);
    if (b > QUEUE_LIMIT_SECONDS) aboveSince ??= wall;
    else if (aboveSince !== null) {
      longestAbove = Math.max(longestAbove, wall - aboveSince);
      aboveSince = null;
    }
    if (video >= opts.videoSeconds && queued === 0 && busyUntil < 0) break;
    wall += DT;
  }
  if (aboveSince !== null) longestAbove = Math.max(longestAbove, wall - aboveSince);
  return {
    finished: video >= opts.videoSeconds && queued === 0 && busyUntil < 0,
    wallSeconds: wall / 1000,
    drainSeconds: playbackEnd === null ? Infinity : (wall - playbackEnd) / 1000,
    longestAboveSeconds: longestAbove / 1000,
    maxBacklog,
    minCap,
    cap,
  };
}

describe('pace on a simulated slow machine (fake clock, fake OCR)', () => {
  // M1 measured about 40 ms per frame on the author's Mac; B-02 snaps about 3 frames per video second.
  const FAST_OCR_MS = 40;
  const SCAN = { videoSeconds: 180, requestedRate: 8, framesPerVideoSecond: 3 };

  it('fake OCR 5x slower: queue does not stay above the threshold for more than 1 second and the scan still finishes', () => {
    const r = simulate({ ...SCAN, ocrMsAt: () => FAST_OCR_MS * 5, paced: true });
    expect(r.finished).toBe(true);
    expect(r.longestAboveSeconds).toBeLessThanOrEqual(1);
    // The rate came down to what OCR follows, and the last frames are read within a few seconds of playback's end.
    expect(r.minCap).toBeLessThan(8);
    expect(r.drainSeconds).toBeLessThanOrEqual(QUEUE_LIMIT_SECONDS + 1);
  });

  it('without pacing the same machine piles up the queue (what the Windows report showed)', () => {
    const r = simulate({ ...SCAN, ocrMsAt: () => FAST_OCR_MS * 5, paced: false });
    expect(r.finished).toBe(true);
    expect(r.longestAboveSeconds).toBeGreaterThan(10);
    expect(r.drainSeconds).toBeGreaterThan(20);
  });

  it('fake OCR 10x slower: even 1x is too fast for OCR, so the queue grows at the floor, but the scan finishes', () => {
    // 400 ms per frame reads 2.5 frames a second; 1x snaps 3. The pace does not go below 1x (the thin-buffer floor),
    // so this is the limit of C-04: the queue still ends far shorter than without pacing.
    const paced = simulate({ ...SCAN, ocrMsAt: () => FAST_OCR_MS * 10, paced: true });
    const unpaced = simulate({ ...SCAN, ocrMsAt: () => FAST_OCR_MS * 10, paced: false });
    expect(paced.finished).toBe(true);
    expect(paced.minCap).toBe(MIN_SCAN_RATE);
    expect(paced.drainSeconds).toBeLessThan(unpaced.drainSeconds / 3);
  });

  it('a fast machine is never slowed', () => {
    const r = simulate({ ...SCAN, ocrMsAt: () => FAST_OCR_MS / 2, paced: true });
    expect(r.finished).toBe(true);
    expect(r.minCap).toBe(8);
    expect(r.maxBacklog).toBeLessThan(1);
  });

  it('raises the rate again when OCR gets faster', () => {
    // Slow (5x) for the first 20 wall seconds, then fast.
    const r = simulate({
      ...SCAN,
      videoSeconds: 400,
      ocrMsAt: (wall) => (wall < 20_000 ? FAST_OCR_MS * 5 : FAST_OCR_MS / 2),
      paced: true,
    });
    expect(r.finished).toBe(true);
    expect(r.minCap).toBeLessThan(2);
    expect(r.cap).toBe(8);
    expect(r.longestAboveSeconds).toBeLessThanOrEqual(1);
  });
});

describe('decidePace with a region that changes faster than OCR reads', () => {
  it('sets the rate from the OCR speed, so a snap still comes every DENSE_GAP_SECONDS of video', () => {
    // 105 ms per frame (Windows, WebGPU): snaps every 131 ms of wall clock, so 3.8x keeps them 0.5 s of video apart.
    const d = decidePace({
      ...BASE,
      cap: 1,
      ocrMs: 105,
      backlog: 1.2,
      framesPerVideoSecond: 10,
      changesOutpaceOcr: true,
    });
    expect(d.denseCap).toBeCloseTo((DENSE_GAP_SECONDS * 1000) / (THROTTLE_SPACING * 105), 6);
    expect(d).toMatchObject({ cap: 3.5, reason: 'raise' });
    // 167 ms (Windows, WASM): 2x.
    expect(decidePace({ ...BASE, cap: 1, ocrMs: 167, backlog: 1.2, changesOutpaceOcr: true }).cap).toBe(2);
    // Never above the requested rate, nor below the floor.
    expect(decidePace({ ...BASE, requestedRate: 2, cap: 2, ocrMs: 10, changesOutpaceOcr: true }).cap).toBe(2);
    expect(decidePace({ ...BASE, cap: 2, ocrMs: 2000, changesOutpaceOcr: true }).cap).toBe(MIN_SCAN_RATE);
  });

  it('still slows down when the queue is past the limit anyway', () => {
    const d = decidePace({
      ...BASE,
      cap: 3.5,
      ocrMs: 105,
      backlog: 5,
      framesPerVideoSecond: 10,
      changesOutpaceOcr: true,
    });
    expect(d.cap).toBeLessThan(3.5);
  });

  it('uses the queue rules when OCR time is unknown', () => {
    expect(decidePace({ ...BASE, ocrMs: undefined, backlog: 2, changesOutpaceOcr: true }).cap).toBe(7.5);
  });
});

describe('a scan simulated with the snap trigger, the OCR queue and the pace together', () => {
  /**
   * Ticks every 33 ms of wall clock (the offscreen tick), OCR reads one frame every `ocrMs`, the driver polls the pace
   * every 500 ms. `changes(vt)` says which picture the region shows at video second `vt`: a new number means changed.
   */
  function simulate(ocrMs: number, picture: (vt: number) => number, videoSeconds = 577) {
    const W = 8;
    const H = 4;
    const img = (n: number) => {
      const g = new Uint8Array(W * H);
      // A different 4x4 cell pattern per picture number, enough for regionChanged.
      for (let i = 0; i < g.length; i++) g[i] = (i * 37 + n * 101) % 2 ? 240 : 20;
      return g;
    };
    const tickMs = 33;
    let wall = 0;
    let vt = 0;
    let cap = 8;
    let queue = 0;
    let busyUntil = 0;
    let lastGray: Uint8Array | null = null;
    let lastVt: number | null = null;
    let lastWall: number | null = null;
    let lastThrottled = -Infinity;
    let frames = 0;
    let maxQueue = 0;
    let maxGap = 0;
    while (vt < videoSeconds) {
      while (queue > 0 && busyUntil <= wall) {
        queue--;
        busyUntil = Math.max(busyUntil, wall - tickMs) + ocrMs;
      }
      const n = picture(vt);
      const d = snapDecision({
        gray: img(n),
        lastGray,
        w: W,
        h: H,
        vt,
        lastVt,
        backlog: backlogSeconds(queue, [ocrMs]),
        wallMs: wall,
        lastWallMs: lastWall,
        ocrMs,
      });
      if (d.reason === 'change-throttled') lastThrottled = wall;
      if (d.snap) {
        if (lastVt !== null) maxGap = Math.max(maxGap, vt - lastVt);
        queue++;
        frames++;
        lastGray = img(n);
        lastVt = vt;
        lastWall = wall;
      }
      maxQueue = Math.max(maxQueue, queue);
      if (wall % 495 < tickMs) {
        cap = decidePace({
          requestedRate: 8,
          cap,
          backlog: backlogSeconds(queue, [ocrMs]),
          ocrMs,
          framesPerVideoSecond: vt >= 1 ? frames / vt : undefined,
          changesOutpaceOcr: wall - lastThrottled < 3000,
        }).cap;
      }
      wall += tickMs;
      vt += (tickMs / 1000) * cap;
    }
    const ocrDone = wall + queue * ocrMs;
    return { wallSeconds: ocrDone / 1000, maxBacklog: backlogSeconds(maxQueue, [ocrMs]), maxGap };
  }

  // Motion behind the subtitles: the region differs on every tick.
  let tickNo = 0;
  const alwaysChanging = () => ++tickNo;
  // A calm region: a new line every 3 s of video and nothing else.
  const linesOnly = (vt: number) => Math.floor(vt / 3);

  it('Windows WebGPU (105 ms a frame), region always changing: about 3.5x instead of 1x, queue short', () => {
    const r = simulate(105, alwaysChanging);
    // At 1x the 577 s video took 513 s of playback; the dense rate is 3.5x.
    expect(r.wallSeconds).toBeLessThan(577 / 3);
    expect(r.maxBacklog).toBeLessThan(QUEUE_LIMIT_SECONDS);
    // Never more than DENSE_GAP_SECONDS of video (plus a tick at the start) between two snaps once paced.
    expect(r.maxGap).toBeLessThan(1.1);
  });

  it('Windows WASM (167 ms a frame), region always changing: about 2x', () => {
    const r = simulate(167, alwaysChanging);
    expect(r.wallSeconds).toBeLessThan(577 / 1.8);
    expect(r.maxBacklog).toBeLessThan(QUEUE_LIMIT_SECONDS);
  });

  it('a calm region on a fast machine stays at the requested 8x', () => {
    const r = simulate(17, linesOnly);
    expect(r.wallSeconds).toBeLessThan(577 / 7.5);
  });
});
