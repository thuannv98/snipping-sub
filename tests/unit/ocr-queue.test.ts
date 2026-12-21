import { describe, expect, it } from 'vitest';
import { MAX_OCR_QUEUE, pushBounded } from '../../lib/scan-pace';
import { formatScanDiag } from '../../lib/scan-diag';

type Q = { id: number; cadence?: boolean };

describe('pushBounded (OCR queue cap)', () => {
  it('is generous: a few thousand frames', () => {
    expect(MAX_OCR_QUEUE).toBeGreaterThanOrEqual(2000);
  });

  it('just appends below the cap', () => {
    const q: Q[] = [{ id: 1 }];
    expect(pushBounded(q, { id: 2 }, 3)).toBeUndefined();
    expect(q.map((s) => s.id)).toEqual([1, 2]);
  });

  it('when full, drops the oldest cadence snap first, keeping every change snap', () => {
    const q: Q[] = [{ id: 1 }, { id: 2, cadence: true }, { id: 3 }, { id: 4, cadence: true }];
    expect(pushBounded(q, { id: 5 }, 4)).toEqual({ id: 2, cadence: true });
    expect(q.map((s) => s.id)).toEqual([1, 3, 4, 5]);
  });

  it('with only change snaps queued, drops the oldest', () => {
    const q: Q[] = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(pushBounded(q, { id: 4 }, 3)).toEqual({ id: 1 });
    expect(q.map((s) => s.id)).toEqual([2, 3, 4]);
  });

  it('stays at the cap however many are pushed', () => {
    const q: Q[] = [];
    for (let i = 0; i < 50; i++) pushBounded(q, { id: i, cadence: i % 3 === 0 }, 10);
    expect(q).toHaveLength(10);
    // Order is kept: OCR reads the frames in video order.
    expect(q.map((s) => s.id)).toEqual([...q.map((s) => s.id)].sort((a, b) => a - b));
  });
});

describe('diagnostic line: dropped queue frames', () => {
  const capture = { ocrFrames: 3, maxQueue: 3000 };
  it('says how many frames the full queue dropped, and nothing when none', () => {
    expect(formatScanDiag({ capture: { ...capture, queueDropped: 12 } })).toContain(
      'longest queue 3000 frames, 12 dropped at the cap',
    );
    expect(formatScanDiag({ capture: { ...capture, queueDropped: 0 } })).toContain('longest queue 3000 frames.');
  });
});
