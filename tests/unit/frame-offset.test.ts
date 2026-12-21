import { describe, expect, it } from 'vitest';
import { regionToCapturePercent } from '../../lib/capture-region';
import { frameBoxToTop, iframeContentOrigin, isFrameOffset, sumOffsets } from '../../lib/frame-offset';

describe('frame offset maths', () => {
  it('an iframe content box starts inside its border and padding', () => {
    expect(iframeContentOrigin({ left: 100, top: 50 }, { left: 2, top: 3 }, { left: 10, top: 5 })).toEqual({
      x: 112,
      y: 58,
    });
  });

  it('nested offsets add up, innermost first', () => {
    // Outer iframe content at (112, 58) of the tab, inner iframe content at (30, 40) of the outer frame.
    expect(
      sumOffsets([
        { x: 30, y: 40 },
        { x: 112, y: 58 },
      ]),
    ).toEqual({ x: 142, y: 98 });
    expect(sumOffsets([])).toEqual({ x: 0, y: 0 });
  });

  it('a negative offset (iframe scrolled partly out of view) moves the box up and left', () => {
    expect(
      sumOffsets([
        { x: 0, y: -300 },
        { x: 8, y: 8 },
      ]),
    ).toEqual({ x: 8, y: -292 });
  });

  it('moves a frame box into the top viewport and keeps its size and other fields', () => {
    const box = { left: 20, top: 10, width: 640, height: 360, isTop: false };
    expect(frameBoxToTop(box, { x: 142, y: 98 })).toEqual({
      left: 162,
      top: 108,
      width: 640,
      height: 360,
      isTop: false,
    });
  });

  it('the crop of a video in a nested iframe lands where the video is in the tab', () => {
    const top = frameBoxToTop(
      { left: 0, top: 0, width: 640, height: 360 },
      sumOffsets([
        { x: 10, y: 20 },
        { x: 310, y: 160 },
      ]),
    );
    // Bottom band of the video: (0, 0.8) 1 x 0.2 of a 640x360 box at (320, 180) in a 1280x720 viewport.
    expect(regionToCapturePercent({ x: 0, y: 0.8, w: 1, h: 0.2 }, top, { width: 1280, height: 720 })).toEqual({
      x: 25,
      y: 65,
      w: 50,
      h: 10,
    });
  });

  it('accepts only usable offsets', () => {
    expect(isFrameOffset({ x: 1, y: 2, viewWidth: 800, viewHeight: 600, hops: 1, messaged: 0 })).toBe(true);
    expect(isFrameOffset({ error: 'timeout' })).toBe(false);
    expect(isFrameOffset(null)).toBe(false);
    expect(isFrameOffset({ x: NaN, y: 2, viewWidth: 800, viewHeight: 600 })).toBe(false);
    expect(isFrameOffset({ x: 1, y: 2, viewWidth: 0, viewHeight: 600 })).toBe(false);
  });
});
