import { describe, expect, it } from 'vitest';
import { compareToBaseline, pickBaseline } from '../../lib/recall';
import { loadScanFixture, runAt, type FixtureRun } from '../support/fixtures';

const texts = (xs: { text: string }[]) => xs.map((x) => x.text);

describe('compareToBaseline on scan-0.3.7-4x-8x-16x (4x is the reference)', () => {
  const runs = loadScanFixture('scan-0.3.7-4x-8x-16x.txt');
  const base = runAt(runs, 4).captions;

  it('8x finds 55/55, with one extra line', () => {
    const r = compareToBaseline(base, runAt(runs, 8).captions);
    expect([r.found, r.total]).toEqual([55, 55]);
    expect(r.missed).toEqual([]);
    expect(texts(r.extra)).toEqual(['元']);
  });

  it('16x finds 53/55: 是出人命了 missed, 拦住她 read as 拦佳她', () => {
    const r = compareToBaseline(base, runAt(runs, 16).captions);
    expect([r.found, r.total]).toEqual([53, 55]);
    expect(texts(r.missed)).toEqual(['是出人命了', '拦住她']);
    expect(texts(r.extra)).toEqual(['拦佳她']);
  });
});

describe('compareToBaseline reproduces every comparison the M0 popup printed', () => {
  const cases: [string, FixtureRun, FixtureRun[]][] = [];
  for (const file of ['scan-0.3.7-4x-8x-16x.txt', 'scan-0.3.6-1x-4x-8x-16x.txt']) {
    const runs = loadScanFixture(file);
    for (const run of runs) if (run.comparison) cases.push([`${file} ${run.rate}x`, run, runs]);
  }

  it.each(cases)('%s', (_name, run, runs) => {
    const want = run.comparison!;
    const scans = Object.fromEntries(
      runs.map((r) => [String(r.rate), { requestedRate: r.rate, videoSeconds: r.videoSeconds, captions: r.captions }]),
    );
    const baseline = pickBaseline(scans, scans[String(run.rate)]!)!;
    expect(baseline.requestedRate).toBe(want.baselineRate);
    const got = compareToBaseline(baseline.captions, run.captions);
    expect([got.found, got.total]).toEqual([want.found, want.total]);
    expect(got.missed.length).toBe(want.missedCount);
    expect(got.extra.length).toBe(want.extraCount);
    // The popup listed at most 15 missed and 8 extra lines, with start times to 0.1 s.
    const listed = (xs: { start: number; text: string }[], n: number) =>
      xs.slice(0, n).map((x) => ({ start: Math.round(x.start * 10) / 10, text: x.text }));
    expect(listed(got.missed, 15)).toEqual(listed(want.missed, 15));
    expect(listed(got.extra, 8)).toEqual(listed(want.extra, 8));
  });
});

describe('compareToBaseline', () => {
  it('matches lines at least 0.7 similar, in any order', () => {
    const r = compareToBaseline(
      [{ text: '没事吧' }, { text: '老沈回来了' }],
      [{ text: '他回来找我们索命了' }, { text: '没事吧' }],
    );
    expect(r).toEqual({
      found: 1,
      total: 2,
      missed: [{ text: '老沈回来了' }],
      extra: [{ text: '他回来找我们索命了' }],
    });
  });

  it('handles empty scans', () => {
    expect(compareToBaseline([], [{ text: '好' }])).toEqual({
      found: 0,
      total: 0,
      missed: [],
      extra: [{ text: '好' }],
    });
  });
});

describe('pickBaseline', () => {
  const scan = (requestedRate: number, videoSeconds: number) => ({ requestedRate, videoSeconds });

  it('picks the slowest scan covering at least 90% of the span', () => {
    const scans = { '1': scan(1, 100), '4': scan(4, 180), '8': scan(8, 180), '16': scan(16, 170) };
    expect(pickBaseline(scans, scans['16'])).toBe(scans['4']);
    expect(pickBaseline(scans, scan(8, 110))).toBe(scans['1']);
  });

  it('can pick the scan itself, and null with nothing to compare', () => {
    const only = { '8': scan(8, 180) };
    expect(pickBaseline(only, only['8'])).toBe(only['8']);
    expect(pickBaseline({}, scan(8, 180))).toBeNull();
  });
});
