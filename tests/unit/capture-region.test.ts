import { describe, expect, it } from 'vitest';
import { regionToCapturePercent } from '../../lib/capture-region';

const VIEW = { width: 1600, height: 900 };

describe('regionToCapturePercent', () => {
  it('a video filling the viewport maps fractions straight to percent', () => {
    const box = { left: 0, top: 0, width: 1600, height: 900 };
    expect(regionToCapturePercent({ x: 0.1, y: 0.8, w: 0.8, h: 0.12 }, box, VIEW)).toEqual({
      x: 10,
      y: 80,
      w: 80,
      h: 12,
    });
  });

  it('a video offset in the page: the region follows the video box', () => {
    // Video 800x450 at (400, 100): region spans x 480..1120, y 460..514.
    const box = { left: 400, top: 100, width: 800, height: 450 };
    expect(regionToCapturePercent({ x: 0.1, y: 0.8, w: 0.8, h: 0.12 }, box, VIEW)).toEqual({
      x: 30,
      y: 51.11,
      w: 40,
      h: 6,
    });
  });

  it('a portrait video centred in a landscape viewport (Douyin layout)', () => {
    const box = { left: 547, top: 0, width: 506, height: 900 };
    const r = regionToCapturePercent({ x: 0, y: 0.75, w: 1, h: 0.1 }, box, VIEW)!;
    expect(r.x).toBeCloseTo(34.19, 2);
    expect(r.w).toBeCloseTo(31.62, 2);
    expect(r.y).toBe(75);
    expect(r.h).toBe(10);
  });

  it('clips the part of the region outside the viewport', () => {
    // Video scrolled so its lower part hangs below the viewport.
    const box = { left: 0, top: 500, width: 1600, height: 900 };
    expect(regionToCapturePercent({ x: 0, y: 0.3, w: 1, h: 0.3 }, box, VIEW)).toEqual({
      x: 0,
      y: 85.56,
      w: 100,
      h: 14.44,
    });
  });

  it('null when the region is entirely off screen', () => {
    const box = { left: 0, top: 1000, width: 1600, height: 900 };
    expect(regionToCapturePercent({ x: 0, y: 0.8, w: 1, h: 0.1 }, box, VIEW)).toBeNull();
  });

  it('null for unusable inputs', () => {
    const box = { left: 0, top: 0, width: 1600, height: 900 };
    expect(regionToCapturePercent({ x: NaN, y: 0, w: 1, h: 1 }, box, VIEW)).toBeNull();
    expect(regionToCapturePercent({ x: 0, y: 0, w: 1, h: 1 }, box, { width: 0, height: 900 })).toBeNull();
    expect(regionToCapturePercent({ x: 0, y: 0, w: 0, h: 1 }, box, VIEW)).toBeNull();
  });
});
