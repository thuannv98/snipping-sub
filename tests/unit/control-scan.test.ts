import { describe, expect, it } from 'vitest';
import {
  CONTROL_DEFAULT_SECONDS,
  CONTROL_MAX_SECONDS,
  CONTROL_MIN_SECONDS,
  controlReport,
  controlSeconds,
  createControlStore,
  formatControlReport,
  formatVideoTime,
  type ControlScan,
} from '../../lib/control-scan';
import { createStore, MemoryStorage } from '../../lib/store';
import type { Cue, Episode } from '../../lib/types';
import { loadScanFixture, runAt, type FixtureCaption } from '../support/fixtures';

const KEY = 'douyin:7412345678901234567';
const URL_A = 'https://www.douyin.com/video/7412345678901234567';

const cues = (xs: readonly FixtureCaption[]): Cue[] => xs.map((c) => ({ start: c.start, end: c.end, source: c.text }));

function control(over: Partial<ControlScan> = {}): ControlScan {
  return {
    key: KEY,
    url: URL_A,
    scannedAt: 2000,
    videoStart: 0,
    videoEnd: 180,
    scanRate: 1,
    snapMs: 100,
    cues: [{ start: 1, end: 2, source: '好' }],
    ...over,
  };
}

function episode(over: Partial<Episode> = {}): Episode {
  return {
    key: KEY,
    url: URL_A,
    site: 'https://www.douyin.com',
    scannedAt: 1000,
    videoSeconds: 180,
    scanRate: 7.9,
    holes: [],
    cues: [{ start: 1, end: 2, source: '好', text: 'Được' }],
    translation: { provider: 'gemini', model: 'm', at: 1000, complete: true },
    ...over,
  };
}

describe('controlReport on the 0.3.6 scans (1x as the control scan)', () => {
  const runs = loadScanFixture('scan-0.3.6-1x-4x-8x-16x.txt');
  const ctl = control({ videoStart: 0, videoEnd: 180, cues: cues(runAt(runs, 1).captions) });

  it('8x: 49/56 (87.5%), seven missed lines with their times, none short', () => {
    const r = controlReport(ctl, episode({ cues: cues(runAt(runs, 8).captions) }));
    expect([r.found, r.total, r.percent, r.missedShort]).toEqual([49, 56, 87.5, 0]);
    expect(r.missed.map((m) => [m.start, m.text])).toEqual([
      [18.7, '没什么盖头滑了'],
      [21.5, '门槛高您推我抬'],
      [23.6, '来呀别误了吉时'],
      [30.9, '诸位纸新娘到了'],
      [35.9, '不肯做妾'],
      [37.4, '倒肯来挣我的银子'],
      [115.4, '还让他抵赖'],
    ]);
    expect(r.partialCoverage).toBe(false);
  });

  it('16x: 36/56, 20 missed of which 3 are 1 to 2 characters long', () => {
    const r = controlReport(ctl, episode({ cues: cues(runAt(runs, 16).captions) }));
    expect([r.found, r.total, r.missed.length, r.missedShort]).toEqual([36, 56, 20, 3]);
    expect(r.percent).toBe(64.3);
  });

  it('4x: 56/56', () => {
    const r = controlReport(ctl, episode({ cues: cues(runAt(runs, 4).captions) }));
    expect([r.found, r.total, r.missed, r.missedShort]).toEqual([56, 56, [], 0]);
  });

  it('prints the summary, the missed lines with m:ss.s times and the short count', () => {
    const r = controlReport(ctl, episode({ cues: cues(runAt(runs, 8).captions) }));
    const tr = (key: string, ...subs: string[]) => [key, ...subs].join('|');
    expect(formatControlReport(r, tr).split('\n')).toEqual([
      'controlSummary|0:00.0|3:00.0|49|56|87.5',
      'controlMissed|7|0',
      '  0:18.7 没什么盖头滑了',
      '  0:21.5 门槛高您推我抬',
      '  0:23.6 来呀别误了吉时',
      '  0:30.9 诸位纸新娘到了',
      '  0:35.9 不肯做妾',
      '  0:37.4 倒肯来挣我的银子',
      '  1:55.4 还让他抵赖',
    ]);
  });
});

describe('controlReport', () => {
  it('compares only the control span, and flags an episode that does not cover it', () => {
    const ctl = control({
      videoStart: 100,
      videoEnd: 200,
      cues: [
        { start: 101, end: 102, source: '好' },
        { start: 150, end: 151, source: '可以' },
        { start: 190, end: 192, source: '走吧走吧' },
      ],
    });
    // The normal scan started at 140: the line at 101 lies outside it.
    const ep = episode({
      cues: [
        { start: 20, end: 21, source: '前面的' },
        { start: 150.3, end: 151, source: '可以' },
        { start: 190.2, end: 192, source: '走吧走吧' },
      ],
    });
    const r = controlReport(ctl, ep);
    expect([r.found, r.total, r.missedShort]).toEqual([2, 3, 1]);
    expect(r.missed).toEqual([{ start: 101, text: '好' }]);
    expect(r.extra).toEqual([]);
    expect(r.window).toEqual([100, 200]);
    expect(r.partialCoverage).toBe(false);
    const late = controlReport(ctl, episode({ cues: ep.cues.slice(1) }));
    expect(late.partialCoverage).toBe(true);
    const tr = (key: string) => key;
    expect(formatControlReport(late, tr).split('\n').at(-1)).toBe('controlPartial');
  });

  it('strips the logos saved with the control scan from its lines before comparing (C-05)', () => {
    const glued = [
      { start: 1, end: 3, source: '抖音原创：云梦说今日来此' },
      { start: 4, end: 5, source: '抖音原创：云梦说' },
      { start: 8, end: 9, source: '好' },
    ];
    const ep = episode({
      cues: [
        { start: 1.2, end: 3, source: '今日来此' },
        { start: 8.1, end: 9, source: '好' },
      ],
    });
    const old = controlReport(control({ videoStart: 0, videoEnd: 10, cues: glued }), ep);
    expect([old.found, old.total]).toEqual([1, 3]);
    const r = controlReport(control({ videoStart: 0, videoEnd: 10, cues: glued, logos: ['抖音原创云梦说'] }), ep);
    expect([r.found, r.total, r.percent]).toEqual([2, 2, 100]);
  });

  it('reports 100% for a control scan with no line', () => {
    expect(controlReport(control({ cues: [] }), episode()).percent).toBe(100);
  });
});

describe('controlSeconds', () => {
  it('clamps to the allowed range and falls back to the default', () => {
    expect(controlSeconds('300')).toBe(300);
    expect(controlSeconds(1)).toBe(CONTROL_MIN_SECONDS);
    expect(controlSeconds(1e9)).toBe(CONTROL_MAX_SECONDS);
    for (const bad of ['', 'abc', -5, 0, NaN, undefined, null])
      expect(controlSeconds(bad)).toBe(CONTROL_DEFAULT_SECONDS);
  });
});

describe('formatVideoTime', () => {
  it('writes m:ss.s', () => {
    expect(formatVideoTime(0)).toBe('0:00.0');
    expect(formatVideoTime(59.96)).toBe('1:00.0');
    expect(formatVideoTime(115.44)).toBe('1:55.4');
  });
});

describe('control scan storage', () => {
  it('does not change the saved episode of the same video', async () => {
    const area = new MemoryStorage();
    const store = createStore(area);
    const controls = createControlStore(area);
    const ep = episode();
    await store.putEpisode(ep);
    const before = await store.getEpisode(KEY);

    await controls.put(control({ cues: [{ start: 5, end: 6, source: '不一样' }] }));

    expect(await store.getEpisode(KEY)).toEqual(before);
    expect(await store.listEpisodes()).toEqual([before]);
    expect((await controls.get(KEY))?.cues).toEqual([{ start: 5, end: 6, source: '不一样' }]);
    // Its own storage item, next to the episode's.
    expect([...area.data.keys()].sort()).toEqual([`control:${KEY}`, `episode:${KEY}`]);
  });

  it('is not counted or evicted by the episode store', async () => {
    const area = new MemoryStorage();
    const store = createStore(area, 2);
    const controls = createControlStore(area);
    await controls.put(control({ scannedAt: 1 }));
    await store.putEpisode(episode({ key: 'a', scannedAt: 10 }));
    await store.putEpisode(episode({ key: 'b', scannedAt: 20 }));
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['b', 'a']);
    expect(await controls.get(KEY)).toBeDefined();
  });

  it('keeps one control scan per video and at most the cap, oldest evicted first', async () => {
    const controls = createControlStore(new MemoryStorage(), 2);
    await controls.put(control({ key: 'a', scannedAt: 1 }));
    await controls.put(control({ key: 'b', scannedAt: 2 }));
    await controls.put(control({ key: 'a', scannedAt: 3, snapMs: 50 }));
    expect((await controls.get('a'))?.snapMs).toBe(50);
    await controls.put(control({ key: 'c', scannedAt: 4 }));
    expect(await controls.get('b')).toBeUndefined();
    expect(await controls.get('a')).toBeDefined();
    expect(await controls.get('c')).toBeDefined();
    await controls.delete('c');
    expect(await controls.get('c')).toBeUndefined();
  });
});
