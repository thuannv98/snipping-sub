import { describe, expect, it } from 'vitest';
import { t } from '../../lib/i18n';
import { rectToRegion } from '../../lib/region-ui';
import { regionToViewport } from '../../lib/video-target';

const BOX = { left: 100, top: 50, width: 800, height: 450 };

describe('rectToRegion', () => {
  it('gives fractions of the video box', () => {
    expect(rectToRegion({ left: 180, top: 410, width: 640, height: 54 }, BOX)).toEqual({
      x: 0.1,
      y: 0.8,
      w: 0.8,
      h: 0.12,
    });
  });

  it('is the inverse of regionToViewport', () => {
    const region = { x: 0.05, y: 0.71, w: 0.9, h: 0.2 };
    const back = rectToRegion(regionToViewport(BOX, region), BOX)!;
    for (const k of ['x', 'y', 'w', 'h'] as const) expect(back[k]).toBeCloseTo(region[k], 10);
  });

  it('clips a rectangle that overhangs the box and stays within 0..1', () => {
    const r = rectToRegion({ left: 60, top: 400, width: 880, height: 120 }, BOX)!;
    expect(r.x).toBe(0);
    expect(r.w).toBe(1);
    expect(r.y + r.h).toBeLessThanOrEqual(1);
    expect(r.h).toBeCloseTo(100 / 450, 10);
  });

  it('refuses a rectangle mostly or wholly off the box', () => {
    expect(rectToRegion({ left: 0, top: 0, width: 90, height: 40 }, BOX)).toBeNull();
    expect(rectToRegion({ left: 850, top: 450, width: 200, height: 100 }, BOX)).toBeNull();
    expect(rectToRegion({ left: 200, top: 200, width: 0, height: 10 }, BOX)).toBeNull();
  });
});

describe('t', () => {
  it('falls back to the key without chrome.i18n', () => {
    expect(t('regionOutsideVideo')).toBe('regionOutsideVideo');
  });
});
