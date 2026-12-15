import { describe, expect, it } from 'vitest';
import type { Caption } from '../../lib/captions';
import { denoiseCaptions, dropLoneReads, mergeRepeats } from '../../lib/denoise';
import { compareToBaseline } from '../../lib/recall';
import { loadScanFixture, runAt } from '../support/fixtures';

const cap = (start: number, end: number, text: string, reads: number): Caption => ({ start, end, text, reads });

describe('mergeRepeats', () => {
  it('merges adjacent lines with the same text and a gap under 0.3 s', () => {
    expect(mergeRepeats([cap(60.4, 60.9, '怎么', 8), cap(61.1, 61.2, '怎么', 3)])).toEqual([
      cap(60.4, 61.2, '怎么', 11),
    ]);
  });

  it('keeps them apart at a gap of 0.4 s, or with different text', () => {
    const apart = [cap(1, 2, '你说什么', 2), cap(2.4, 3, '你说什么', 2)];
    expect(mergeRepeats(apart)).toEqual(apart);
    const different = [cap(1, 2, '没事吧', 2), cap(2, 3, '没事', 2)];
    expect(mergeRepeats(different)).toEqual(different);
  });

  it('merges a run of three', () => {
    expect(mergeRepeats([cap(0, 1, '好', 1), cap(1.1, 2, '好', 1), cap(2.1, 3, '好', 1)])).toEqual([
      cap(0, 3, '好', 3),
    ]);
  });

  it('does not change its input', () => {
    const input = [cap(0, 1, '好', 1), cap(1.1, 2, '好', 1)];
    mergeRepeats(input);
    expect(input).toEqual([cap(0, 1, '好', 1), cap(1.1, 2, '好', 1)]);
  });
});

describe('dropLoneReads', () => {
  it('drops a one-character line read once, keeps it read twice, keeps longer lines read once', () => {
    expect(dropLoneReads([cap(0, 1, '元', 1), cap(1, 2, '好', 2), cap(2, 3, '结账', 1)])).toEqual([
      cap(1, 2, '好', 2),
      cap(2, 3, '结账', 1),
    ]);
  });
});

describe('denoiseCaptions', () => {
  it('merges before dropping: a one-character line broken in two keeps both reads', () => {
    expect(denoiseCaptions([cap(0, 0.5, '好', 1), cap(0.6, 1, '好', 1)])).toEqual([cap(0, 1, '好', 2)]);
  });
});

describe('denoiseCaptions on the real scans in fixtures/', () => {
  const v037 = loadScanFixture('scan-0.3.7-4x-8x-16x.txt');
  const v036 = loadScanFixture('scan-0.3.6-1x-4x-8x-16x.txt');

  it('drops the line 元 from the 8x run of 0.3.7 and still matches all 55 lines of the 4x baseline', () => {
    const run = runAt(v037, 8).captions;
    expect(run.filter((c) => c.text === '元')).toEqual([{ start: 131.8, end: 132.4, reads: 1, text: '元' }]);
    const out = denoiseCaptions(run);
    expect(out.map((c) => c.text)).not.toContain('元');
    expect(out).toHaveLength(run.length - 1);
    const recall = compareToBaseline(runAt(v037, 4).captions, out);
    expect({ found: recall.found, total: recall.total, extra: recall.extra }).toEqual({
      found: 55,
      total: 55,
      extra: [],
    });
  });

  it.each([
    ['scan-0.3.7-4x-8x-16x.txt', v037],
    ['scan-0.3.6-1x-4x-8x-16x.txt', v036],
  ] as const)('drops nothing from the 4x run of %s', (_name, runs) => {
    const run = runAt(runs, 4).captions;
    expect(denoiseCaptions(run)).toEqual(run);
  });

  it('merges the two adjacent 怎么 lines (60.4 s and 60.9 s) of the 1x run of 0.3.6', () => {
    const run = runAt(v036, 1).captions;
    expect(run.filter((c) => c.text === '怎么')).toEqual([
      { start: 60.4, end: 60.9, reads: 8, text: '怎么' },
      { start: 60.9, end: 61.2, reads: 3, text: '怎么' },
    ]);
    const out = denoiseCaptions(run);
    expect(out.filter((c) => c.text === '怎么')).toEqual([{ start: 60.4, end: 61.2, reads: 11, text: '怎么' }]);
    expect(out).toHaveLength(run.length - 1);
  });
});
