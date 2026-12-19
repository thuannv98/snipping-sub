import { describe, expect, it } from 'vitest';
import { compareTimed, compareToBaseline, lineLength, pickBaseline, shortCount, stripLogos } from '../../lib/recall';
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

describe('compareTimed', () => {
  const line = (start: number, end: number, text: string) => ({ start, end, text });

  it.each([
    ['scan-0.3.7-4x-8x-16x.txt', 4, 8],
    ['scan-0.3.7-4x-8x-16x.txt', 4, 16],
    ['scan-0.3.6-1x-4x-8x-16x.txt', 1, 4],
    ['scan-0.3.6-1x-4x-8x-16x.txt', 1, 8],
    ['scan-0.3.6-1x-4x-8x-16x.txt', 1, 16],
  ] as const)('%s: %ix against %ix gives the same counts as the text-only comparison', (file, base, rate) => {
    const runs = loadScanFixture(file);
    const b = runAt(runs, base).captions;
    const s = runAt(runs, rate).captions;
    const timed = compareTimed(b, s);
    const plain = compareToBaseline(b, s);
    expect([timed.found, timed.total, timed.extra.length]).toEqual([plain.found, plain.total, plain.extra.length]);
    expect(timed.missed).toEqual(plain.missed);
  });

  it('16x against 1x: 36/56, 3 of the 20 missed lines are 1 to 2 characters long', () => {
    const runs = loadScanFixture('scan-0.3.6-1x-4x-8x-16x.txt');
    const r = compareTimed(runAt(runs, 1).captions, runAt(runs, 16).captions);
    expect([r.found, r.total, r.missed.length]).toEqual([36, 56, 20]);
    expect(shortCount(r.missed)).toBe(3);
    expect(r.missed.filter((m) => lineLength(m.text) <= 2).map((m) => [m.start, m.text])).toEqual([
      [45.7, '结账'],
      [60.4, '怎么'],
      [60.9, '怎么'],
    ]);
  });

  it('counts a repeated short line as missed when the scan has it only at another time', () => {
    const baseline = [line(10, 10.6, '好'), line(20, 21, '你说什么'), line(90, 90.5, '好')];
    const scan = [line(10.3, 10.7, '好'), line(20.2, 21, '你说什么')];
    expect(compareToBaseline(baseline, scan).found).toBe(3); // text only: the one 好 "finds" both
    const r = compareTimed(baseline, scan);
    expect([r.found, r.total]).toEqual([2, 3]);
    expect(r.missed).toEqual([line(90, 90.5, '好')]);
  });

  it('allows the lag of fast scans but not a line seconds away', () => {
    const baseline = [line(10, 11, '可以')];
    expect(compareTimed(baseline, [line(11.5, 12, '可以')]).found).toBe(1);
    expect(compareTimed(baseline, [line(13, 14, '可以')]).found).toBe(0);
    expect(compareTimed(baseline, [line(13, 14, '可以')], { slack: 3 }).found).toBe(1);
  });

  it('compares only lines inside the window', () => {
    const baseline = [line(5, 6, '前面'), line(15, 16, '中间'), line(30, 31, '后面')];
    const scan = [line(15, 16, '中间'), line(40, 41, '多余')];
    const r = compareTimed(baseline, scan, { window: [10, 35] });
    expect([r.found, r.total]).toEqual([1, 2]);
    expect(texts(r.missed)).toEqual(['后面']);
    expect(r.extra).toEqual([]);
  });

  it('lets a lagging scan line just past the window match a line at its edge, without counting it as extra', () => {
    const r = compareTimed([line(34, 35, '最后')], [line(35.3, 36, '最后'), line(35.5, 36, '外面')], {
      window: [0, 35],
    });
    expect([r.found, r.total, r.extra]).toEqual([1, 1, []]);
  });
});

describe('lineLength and shortCount', () => {
  it('counts characters without spaces, CJK one each', () => {
    expect(lineLength('好')).toBe(1);
    expect(lineLength(' 可 以 ')).toBe(2);
    expect(lineLength('你说什么')).toBe(4);
    expect(lineLength('𠀀好')).toBe(2);
  });

  it('counts lines of 1 to 2 characters', () => {
    expect(shortCount([{ text: '好' }, { text: '可以' }, { text: '怎么了' }, { text: '' }, { text: ' ' }])).toBe(2);
  });
});

describe('stripping logos from baseline lines (C-05)', () => {
  const LOGOS = ['抖音原创云梦说'];
  const at = (text: string, start: number) => ({ start, end: start + 2, text });

  it('stripLogos removes the logo wherever it sits, ignoring punctuation, and leaves other lines alone', () => {
    expect(stripLogos('抖音原创：云梦说今日来此', LOGOS)).toBe('今日来此');
    expect(stripLogos('今日来此抖音原创云梦说', LOGOS)).toBe('今日来此');
    expect(stripLogos('抖音原创：云梦说', LOGOS)).toBe('');
    expect(stripLogos('说！', LOGOS)).toBe('说！');
    expect(stripLogos('今日来此，', LOGOS)).toBe('今日来此，');
    expect(stripLogos('抖音原创：云梦说今日来此', [])).toBe('抖音原创：云梦说今日来此');
    // A one-character logo would eat dialogue: ignored.
    expect(stripLogos('说什么', ['说'])).toBe('说什么');
  });

  it('a control line glued to the logo matches the scanned line without it; a logo-only line is not counted', () => {
    const control = [at('抖音原创：云梦说今日来此', 1), at('抖音原创：云梦说', 4), at('好', 8)];
    const scan = [at('今日来此', 1.2), at('好', 8.1)];
    const without = compareTimed(control, scan);
    expect([without.found, without.total]).toEqual([1, 3]);
    const r = compareTimed(control, scan, { logos: LOGOS });
    expect([r.found, r.total]).toEqual([2, 2]);
    expect(r.missed).toEqual([]);
    expect(r.extra).toEqual([]);
  });

  it('reports a missed line with its original control text', () => {
    const r = compareTimed([at('抖音原创：云梦说今日来此', 1)], [], { logos: LOGOS });
    expect(r.missed).toEqual([at('抖音原创：云梦说今日来此', 1)]);
  });
});
