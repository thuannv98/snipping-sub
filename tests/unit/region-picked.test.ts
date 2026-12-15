import { describe, expect, it } from 'vitest';
import { shouldResetAfterRegionPick, type RegionPickResult } from '../../lib/region-protocol';
import type { JobState } from '../../lib/types';

const PICKED: RegionPickResult = { ok: true, region: { x: 0.1, y: 0.8, w: 0.8, h: 0.1 }, origin: 'https://a.example' };
const NO_REGION: JobState = {
  phase: 'error',
  tabId: 7,
  progress: 0,
  error: { code: 'no-region', message: 'No subtitle region saved for this site' },
};

describe('shouldResetAfterRegionPick', () => {
  it('resets the no-region error of the tab the region was picked in', () => {
    expect(shouldResetAfterRegionPick(NO_REGION, 7, PICKED)).toBe(true);
  });

  it('leaves other tabs, other errors and other phases alone', () => {
    expect(shouldResetAfterRegionPick(NO_REGION, 8, PICKED)).toBe(false);
    expect(shouldResetAfterRegionPick(NO_REGION, undefined, PICKED)).toBe(false);
    expect(shouldResetAfterRegionPick({ ...NO_REGION, error: { code: 'no-video', message: '' } }, 7, PICKED)).toBe(
      false,
    );
    expect(shouldResetAfterRegionPick({ phase: 'scanning', tabId: 7, progress: 0.5 }, 7, PICKED)).toBe(false);
    expect(shouldResetAfterRegionPick({ phase: 'idle', progress: 0 }, 7, PICKED)).toBe(false);
  });

  it('does nothing when the pick did not save a region', () => {
    expect(shouldResetAfterRegionPick(NO_REGION, 7, { ok: false, reason: 'cancelled' })).toBe(false);
    expect(shouldResetAfterRegionPick(NO_REGION, 7, { ok: false, reason: 'save-failed' })).toBe(false);
  });
});
