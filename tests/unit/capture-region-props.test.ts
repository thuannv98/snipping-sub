// Properties of the region maths in lib/capture-region.ts on generated inputs: what the scan crops must lie inside
// the stream and inside the part of it the tab content occupies, and the two steps must agree with a direct
// computation. The examples are in capture-region.test.ts.

import { describe, expect, it } from 'vitest';
import { contentRectInStream, cropInStream, regionToCapturePercent, streamLimit } from '../../lib/capture-region';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const STREAMS = [
  { width: 1920, height: 1080 },
  { width: 1920, height: 1045 },
  { width: 1280, height: 720 },
  { width: 1001, height: 601 },
  { width: 1728, height: 1117 },
  { width: 1080, height: 1920 },
];
const VIEWS = [
  { width: 1600, height: 900 },
  { width: 1272, height: 554 },
  { width: 1512, height: 823 },
  { width: 1000, height: 1000 },
  { width: 390, height: 844 },
  { width: 2560, height: 1305 },
];

interface Case {
  region: { x: number; y: number; w: number; h: number };
  box: { left: number; top: number; width: number; height: number };
  view: { width: number; height: number };
  stream: { width: number; height: number };
}

function cases(n: number, seed = 7): Case[] {
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  return Array.from({ length: n }, () => {
    const view = pick(VIEWS);
    const width = view.width * (0.2 + rand() * 1.2);
    const height = view.height * (0.2 + rand() * 1.2);
    const box = {
      left: (rand() - 0.3) * view.width,
      top: (rand() - 0.3) * view.height,
      width,
      height,
    };
    const x = rand() * 0.95;
    const y = rand() * 0.95;
    const region = { x, y, w: Math.max(0.001, rand() * (1 - x)), h: Math.max(0.001, rand() * (1 - y)) };
    return { region, box, view, stream: pick(STREAMS) };
  });
}

describe('regionToCapturePercent on generated layouts', () => {
  it('stays within the viewport and matches the clipped rectangle to 0.01 %', () => {
    for (const { region, box, view } of cases(2000)) {
      const r = regionToCapturePercent(region, box, view);
      const left = Math.max(0, box.left + region.x * box.width);
      const right = Math.min(view.width, box.left + (region.x + region.w) * box.width);
      const top = Math.max(0, box.top + region.y * box.height);
      const bottom = Math.min(view.height, box.top + (region.y + region.h) * box.height);
      if (right <= left || bottom <= top) {
        expect(r).toBeNull();
        continue;
      }
      expect(r).not.toBeNull();
      for (const v of [r!.x, r!.y, r!.w, r!.h]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
      expect(r!.x).toBeCloseTo((left / view.width) * 100, 1);
      expect(r!.w).toBeCloseTo(((right - left) / view.width) * 100, 1);
      expect(r!.y).toBeCloseTo((top / view.height) * 100, 1);
      expect(r!.h).toBeCloseTo(((bottom - top) / view.height) * 100, 1);
      // Rounding each of x and w to 0.01 may overshoot the edge by at most one rounding step.
      expect(r!.x + r!.w).toBeLessThanOrEqual(100.01 + 1e-9);
      expect(r!.y + r!.h).toBeLessThanOrEqual(100.01 + 1e-9);
    }
  });

  it('a box of zero or negative size, or an infinite input, gives null rather than a bogus region', () => {
    const view = { width: 1600, height: 900 };
    const region = { x: 0, y: 0.8, w: 1, h: 0.1 };
    expect(regionToCapturePercent(region, { left: 0, top: 0, width: 0, height: 900 }, view)).toBeNull();
    expect(regionToCapturePercent(region, { left: 0, top: 0, width: -1600, height: 900 }, view)).toBeNull();
    expect(regionToCapturePercent(region, { left: Infinity, top: 0, width: 1600, height: 900 }, view)).toBeNull();
    expect(
      regionToCapturePercent(region, { left: 0, top: 0, width: 1600, height: 900 }, { width: NaN, height: 9 }),
    ).toBeNull();
  });
});

describe('contentRectInStream on generated sizes', () => {
  it('is centred, inside the stream, at the viewport aspect ratio and touching two opposite edges', () => {
    for (const stream of STREAMS)
      for (const view of VIEWS) {
        const c = contentRectInStream(stream, view);
        expect(c.x).toBeGreaterThanOrEqual(0);
        expect(c.y).toBeGreaterThanOrEqual(0);
        expect(c.x + c.width).toBeLessThanOrEqual(stream.width + 1e-9);
        expect(c.y + c.height).toBeLessThanOrEqual(stream.height + 1e-9);
        expect(c.x * 2 + c.width).toBeCloseTo(stream.width, 6);
        expect(c.y * 2 + c.height).toBeCloseTo(stream.height, 6);
        // Fills the stream on at least one axis.
        expect(c.width === stream.width || c.height === stream.height).toBe(true);
        // Aspect ratio kept, up to the 2 px snapped away as rounding.
        expect(Math.abs(c.width / c.height - view.width / view.height)).toBeLessThan(
          (2 / Math.min(c.width, c.height)) * (view.width / view.height) + 1e-9,
        );
      }
  });
});

describe('cropInStream on generated regions', () => {
  it('never starts outside the content of the stream', () => {
    for (const { region, box, view, stream } of cases(2000, 11)) {
      const r = regionToCapturePercent(region, box, view);
      if (!r) continue;
      const content = contentRectInStream(stream, view);
      const c = cropInStream(r, stream, view);
      expect(c.x).toBeGreaterThanOrEqual(Math.floor(content.x));
      expect(c.y).toBeGreaterThanOrEqual(Math.floor(content.y));
      expect(c.width).toBeGreaterThanOrEqual(8);
      expect(c.height).toBeGreaterThanOrEqual(8);
      expect(Number.isInteger(c.x) && Number.isInteger(c.y)).toBe(true);
      expect(Number.isInteger(c.width) && Number.isInteger(c.height)).toBe(true);
    }
  });

  // A region at the right or bottom edge, raised to the minimum crop size, must be moved back inside: drawImage in
  // entrypoints/offscreen/main.ts copies only the part inside the video and would leave stale pixels in the rest.
  // Rounding the start and the size apart could also overshoot (x 50 %, w 50 % of a 1001 px stream: 501 + 501).
  it('keeps the crop inside the stream for every visible region', () => {
    for (const { region, box, view, stream } of cases(2000, 13)) {
      const r = regionToCapturePercent(region, box, view);
      if (!r) continue;
      const c = cropInStream(r, stream, view);
      expect(c.x + c.width, JSON.stringify({ r, stream, view, c })).toBeLessThanOrEqual(stream.width);
      expect(c.y + c.height, JSON.stringify({ r, stream, view, c })).toBeLessThanOrEqual(stream.height);
    }
    const edge = cropInStream({ x: 99.9, y: 99.9, w: 0.1, h: 0.1 }, { width: 1920, height: 1080 }, undefined);
    expect(edge.x + edge.width).toBeLessThanOrEqual(1920);
    expect(edge.y + edge.height).toBeLessThanOrEqual(1080);
    expect(edge).toEqual({ x: 1912, y: 1072, width: 8, height: 8 });
    const half = cropInStream({ x: 50, y: 0, w: 50, h: 100 }, { width: 1001, height: 501 }, undefined);
    expect(half.x + half.width).toBeLessThanOrEqual(1001);
  });
});

describe('streamLimit on generated viewports', () => {
  // Desktop and phone-emulation viewports; extreme ratios (narrow side under about 300 stream px) are left out.
  it('fits in 1920x1080, in even pixels, at the viewport ratio within a pixel', () => {
    const rand = rng(3);
    for (let k = 0; k < 2000; k++) {
      const width = 360 + rand() * 3500;
      // Aspect ratios from a portrait phone (390x844, 0.46) to an ultrawide monitor (3440x1440, 2.39).
      const view = { width, height: width / (0.46 + rand() * 1.93) };
      const s = streamLimit(view);
      expect(s.width % 2).toBe(0);
      expect(s.height % 2).toBe(0);
      expect(s.width).toBeLessThanOrEqual(1920);
      expect(s.height).toBeLessThanOrEqual(1080);
      expect(s.width === 1920 || s.height === 1080).toBe(true);
      // The stream asked for, filled with the viewport, has at most rounding-sized bars. Rounding the short side down
      // to even pixels can leave up to `aspect ratio` px on the long side, a little over contentRectInStream's 2 px
      // tolerance for ratios above 2 (e.g. 3732x1576 -> 1920x810, read as 1 px bars): a one-pixel crop shift.
      const c = contentRectInStream(s, view);
      const ctx = JSON.stringify({ view, s, c });
      expect(c.x, ctx).toBeLessThanOrEqual(1.25);
      expect(c.y, ctx).toBeLessThanOrEqual(1.25);
    }
  });
});
