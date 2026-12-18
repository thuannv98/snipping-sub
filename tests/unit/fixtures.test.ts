import { describe, expect, it } from 'vitest';
import { loadScanFixture, parseScanFixture, runAt } from '../support/fixtures';

describe('scan fixture reader', () => {
  it('reads every run of scan-0.3.7, with as many lines as each header states', () => {
    const runs = loadScanFixture('scan-0.3.7-4x-8x-16x.txt');
    expect(runs.map((r) => [r.rate, r.declaredCount, r.captions.length, r.videoSeconds])).toEqual([
      [4, 55, 55, 180],
      [8, 56, 56, 180],
      [16, 54, 54, 180],
    ]);
    expect(runs[0]!.comparison).toBeUndefined();
    expect(runs[2]!.comparison).toMatchObject({ baselineRate: 4, found: 53, total: 55, missedCount: 2, extraCount: 1 });
  });

  it('reads every run of scan-0.3.6', () => {
    const runs = loadScanFixture('scan-0.3.6-1x-4x-8x-16x.txt');
    for (const r of runs) expect(r.captions.length).toBe(r.declaredCount);
    expect(runs.map((r) => r.rate)).toEqual([1, 4, 8, 16]);
    expect(runAt(runs, 16).comparison).toMatchObject({ found: 36, total: 56, missedCount: 20 });
    expect(runAt(runs, 16).comparison!.missed).toHaveLength(15);
  });

  it('parses times as m:ss.s, including 0:60.0 from rounding', () => {
    const run = runAt(loadScanFixture('scan-0.3.7-4x-8x-16x.txt'), 4);
    expect(run.captions[0]).toEqual({ start: 1.2, end: 1.8, reads: 4, text: '里面办喜事' });
    const c = run.captions.find((x) => x.text === '这纸人烧不得')!;
    expect([c.start, c.end]).toEqual([58.4, 60]);
    expect(run.captions.find((x) => x.text === '拦住她')!.start).toBeCloseTo(93.3, 5);
  });

  it('rejects caption lines with no run header, and runAt needs exactly one run', () => {
    expect(() => parseScanFixture('0:01.0\t0:02.0\t3\t好\n')).toThrow(/header/);
    expect(parseScanFixture('')).toEqual([]);
    expect(() => runAt([], 4)).toThrow(/one run at 4x/);
  });
});
