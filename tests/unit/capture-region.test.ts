import { describe, expect, it } from 'vitest';
import { contentRectInStream, cropInStream, regionToCapturePercent, streamLimit } from '../../lib/capture-region';
import type { Region } from '../../lib/messages';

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

/** The crop as the offscreen document computed it before C-03: percent taken straight of the whole stream. */
function oldCrop(r: Region, vw: number, vh: number) {
  return {
    x: Math.round((r.x / 100) * vw),
    y: Math.round((r.y / 100) * vh),
    width: Math.max(8, Math.round((r.w / 100) * vw)),
    height: Math.max(8, Math.round((r.h / 100) * vh)),
  };
}

describe('contentRectInStream (C-03)', () => {
  it('Windows at 150%: a 1920x1080 stream for a 1272x554 viewport has bars top and bottom', () => {
    const c = contentRectInStream({ width: 1920, height: 1080 }, { width: 1272, height: 554 });
    // Scale 1920 / 1272; content height 554 * 1920 / 1272 = 836.2; bars (1080 - 836.2) / 2 = 121.9 each.
    expect(c.x).toBe(0);
    expect(c.width).toBe(1920);
    expect(c.height).toBeCloseTo((554 * 1920) / 1272, 6);
    expect(c.y).toBeCloseTo((1080 - (554 * 1920) / 1272) / 2, 6);
    expect(c.y + c.height + c.y).toBeCloseTo(1080, 6);
  });

  it('same aspect ratio: the content fills the stream', () => {
    expect(contentRectInStream({ width: 1920, height: 1080 }, { width: 1600, height: 900 })).toEqual({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    });
  });

  it('a viewport taller than the stream gives bars left and right', () => {
    // Viewport 1000x1000 in a 1920x1080 stream: content 1080x1080, bars of 420 on each side.
    expect(contentRectInStream({ width: 1920, height: 1080 }, { width: 1000, height: 1000 })).toEqual({
      x: 420,
      y: 0,
      width: 1080,
      height: 1080,
    });
  });

  it('a stream that differs from the viewport ratio only by rounding still counts as filled', () => {
    // MacBook-like: 1512x823 CSS px at DPR 2 capped to 1080p keeps the ratio up to a pixel of rounding.
    expect(contentRectInStream({ width: 1920, height: 1045 }, { width: 1512, height: 823 })).toEqual({
      x: 0,
      y: 0,
      width: 1920,
      height: 1045,
    });
  });

  it('without a usable viewport the content is the whole stream (the behaviour before C-03)', () => {
    const full = { x: 0, y: 0, width: 1920, height: 1080 };
    expect(contentRectInStream({ width: 1920, height: 1080 }, undefined)).toEqual(full);
    expect(contentRectInStream({ width: 1920, height: 1080 }, { width: 0, height: 554 })).toEqual(full);
    expect(contentRectInStream({ width: 1920, height: 1080 }, { width: NaN, height: 554 })).toEqual(full);
  });
});

describe('cropInStream (C-03)', () => {
  const REGION: Region = { x: 10, y: 72, w: 80, h: 20 };

  it('Windows at 150%: the crop lands inside the content, not on the bars', () => {
    const c = cropInStream(REGION, { width: 1920, height: 1080 }, { width: 1272, height: 554 });
    const contentH = (554 * 1920) / 1272;
    const top = (1080 - contentH) / 2;
    expect(c).toEqual({
      x: 192,
      y: Math.round(top + 0.72 * contentH),
      width: 1536,
      height: Math.round(0.2 * contentH),
    });
    // The old mapping put the crop 0.72 * 1080 = 778 px down; the subtitle really sits about 724 px down.
    expect(c.y).toBe(724);
    expect(oldCrop(REGION, 1920, 1080).y).toBe(778);
  });

  it('side bars move the crop right and narrow it', () => {
    const c = cropInStream(
      { x: 0, y: 75, w: 100, h: 10 },
      { width: 1920, height: 1080 },
      { width: 1000, height: 1000 },
    );
    expect(c).toEqual({ x: 420, y: 810, width: 1080, height: 108 });
  });

  it('Mac case, same ratio: exactly the crop the scan used before C-03', () => {
    const cases: Array<[Region, { width: number; height: number }, { width: number; height: number }]> = [
      [REGION, { width: 1920, height: 1080 }, { width: 1600, height: 900 }],
      [REGION, { width: 1920, height: 1045 }, { width: 1512, height: 823 }],
      [
        { x: 34.19, y: 75, w: 31.62, h: 10 },
        { width: 1920, height: 1080 },
        { width: 1600, height: 900 },
      ],
      [
        { x: 0.5, y: 99, w: 0.1, h: 0.2 },
        { width: 1728, height: 1080 },
        { width: 1728, height: 1080 },
      ],
    ];
    for (const [r, stream, view] of cases) {
      expect(cropInStream(r, stream, view)).toEqual(oldCrop(r, stream.width, stream.height));
      expect(cropInStream(r, stream, undefined)).toEqual(oldCrop(r, stream.width, stream.height));
    }
  });
});

describe('streamLimit (C-03)', () => {
  it('asks for the viewport ratio within 1080p, in even pixels', () => {
    expect(streamLimit({ width: 1272, height: 554 })).toEqual({ width: 1920, height: 836 });
    expect(streamLimit({ width: 1000, height: 1000 })).toEqual({ width: 1080, height: 1080 });
    expect(streamLimit({ width: 1600, height: 900 })).toEqual({ width: 1920, height: 1080 });
  });

  it('falls back to 1920x1080 without a viewport', () => {
    expect(streamLimit(undefined)).toEqual({ width: 1920, height: 1080 });
    expect(streamLimit({ width: 0, height: 0 })).toEqual({ width: 1920, height: 1080 });
  });
});
