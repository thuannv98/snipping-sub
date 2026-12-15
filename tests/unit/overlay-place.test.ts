import { describe, expect, it } from 'vitest';
import { placeOverlay } from '../../lib/overlay';
import { regionToViewport } from '../../lib/video-target';

const video = { left: 100, top: 50, width: 640, height: 360 };
const size = { width: 300, height: 40 };

describe('regionToViewport', () => {
  it('maps fractions of the video box to viewport pixels', () => {
    expect(regionToViewport(video, { x: 0.25, y: 0.5, w: 0.5, h: 0.25 })).toEqual({
      left: 260,
      top: 230,
      width: 320,
      height: 90,
    });
  });
});

describe('placeOverlay', () => {
  it('goes just above the region, centred on it, when there is room', () => {
    const region = regionToViewport(video, { x: 0.1, y: 0.8, w: 0.8, h: 0.12 });
    const p = placeOverlay(video, region, size, 6);
    expect(p.top + size.height).toBeLessThanOrEqual(region.top);
    expect(p.top + size.height).toBeGreaterThanOrEqual(region.top - 7);
    expect(p.left + size.width / 2).toBeCloseTo(region.left + region.width / 2, 0);
  });

  it('goes below the region when the region is at the top of the video', () => {
    const region = regionToViewport(video, { x: 0.1, y: 0.02, w: 0.8, h: 0.1 });
    const p = placeOverlay(video, region, size, 6);
    expect(p.top).toBeGreaterThanOrEqual(region.top + region.height);
  });

  it('stays inside the video box horizontally and vertically', () => {
    const region = regionToViewport(video, { x: 0.9, y: 0.0, w: 0.1, h: 1 });
    const p = placeOverlay(video, region, size, 6);
    expect(p.left).toBeGreaterThanOrEqual(video.left);
    expect(p.left + size.width).toBeLessThanOrEqual(video.left + video.width);
    expect(p.top).toBeGreaterThanOrEqual(video.top);
    expect(p.top + size.height).toBeLessThanOrEqual(video.top + video.height);
  });
});
