// The job's control scan mode (B-01): 1x, fixed snaps, saved apart, the episode untouched, nothing translated.

import { describe, expect, it } from 'vitest';
import { CONTROL_DEFAULT_SECONDS, CONTROL_SNAP_MS, createControlStore, type ControlScan } from '../../lib/control-scan';
import { createJob, planStart, type JobDeps, type ScanHooks, type ScanOutcome, type ScanRequest } from '../../lib/job';
import { isJobRequest } from '../../lib/job-protocol';
import { createStore, MemoryStorage } from '../../lib/store';
import type { Cue, Episode, JobState } from '../../lib/types';

const URL_A = 'https://www.douyin.com/video/7300000000000000001?x=1';
const KEY_A = 'douyin:7300000000000000001';
const TAB = 7;

const SAVED: Episode = {
  key: KEY_A,
  url: URL_A,
  site: 'https://www.douyin.com',
  scannedAt: 500,
  videoSeconds: 180,
  scanRate: 7.9,
  holes: [],
  cues: [
    { start: 1, end: 2, source: '你好', text: 'Chào' },
    { start: 3, end: 4, source: '再见', text: 'Tạm biệt' },
  ],
  translation: { provider: 'gemini', model: 'm', at: 600, complete: true },
};

const CONTROL_CUES: Cue[] = [
  { start: 1, end: 2, source: '你好' },
  { start: 2.4, end: 2.8, source: '好' },
  { start: 3, end: 4, source: '再见' },
];

async function setup(
  opts: { withSaver?: boolean; scan?: (r: ScanRequest, h: ScanHooks) => Promise<ScanOutcome> } = {},
) {
  const area = new MemoryStorage();
  const store = createStore(area);
  const controls = createControlStore(area);
  await store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.12 });
  await store.putKey('gemini', 'k');
  await store.putEpisode(SAVED);
  const scans: ScanRequest[] = [];
  const states: JobState[] = [];
  let translated = 0;
  let overlays = 0;
  const deps: JobDeps = {
    store,
    session: { load: async () => undefined, save: async () => {} },
    broadcast: (s) => void states.push(s),
    scan: (req, hooks) => {
      scans.push(req);
      if (opts.scan) return opts.scan(req, hooks);
      hooks.onProgress(0.5);
      return Promise.resolve({
        cues: CONTROL_CUES.map((c) => ({ ...c })),
        videoSeconds: 240,
        scanRate: 1,
        holes: [],
        videoSpan: [0.4, 240.4],
        frames: 2400,
      });
    },
    cleanupScan: async () => {},
    translate: async (cues) => {
      translated++;
      return { cues: [...cues], errors: [], diag: '', calls: 1 };
    },
    showOverlay: async () => void overlays++,
    now: () => 9_000,
  };
  if (opts.withSaver !== false) deps.saveControlScan = (s) => controls.put(s);
  const job = createJob(deps);
  return { job, area, store, controls, scans, states, counts: () => ({ translated, overlays }) };
}

describe('control scan mode', () => {
  it('scans at 1x with fixed snaps, saves the result apart and leaves the episode as it was', async () => {
    const h = await setup();
    const before = await h.store.getEpisode(KEY_A);
    const first = await h.job.start({ tabId: TAB, url: URL_A, mode: 'control', controlSeconds: 300 });
    expect(first.phase).toBe('scanning');
    await h.job.settled();

    expect(h.scans).toEqual([
      expect.objectContaining({ tabId: TAB, rate: 1, control: { seconds: 300, snapMs: CONTROL_SNAP_MS } }),
    ]);
    expect(await h.store.getEpisode(KEY_A)).toEqual(before);
    expect(await h.store.listEpisodes()).toEqual([before]);
    expect(h.counts()).toEqual({ translated: 0, overlays: 0 });
    expect(await h.controls.get(KEY_A)).toEqual<ControlScan>({
      key: KEY_A,
      url: URL_A,
      scannedAt: 9_000,
      videoStart: 0.4,
      videoEnd: 240.4,
      scanRate: 1,
      snapMs: CONTROL_SNAP_MS,
      frames: 2400,
      cues: CONTROL_CUES,
    });
    expect(h.states.at(-1)).toEqual({ phase: 'idle', tabId: TAB, episodeKey: KEY_A, progress: 0 });
  });

  it('saves the logos learned by the scan with the control scan (C-05)', async () => {
    const h = await setup({
      scan: async () => ({
        cues: [...CONTROL_CUES],
        videoSeconds: 240,
        scanRate: 1,
        holes: [],
        logos: ['抖音原创云梦说'],
      }),
    });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await h.job.settled();
    expect((await h.controls.get(KEY_A))?.logos).toEqual(['抖音原创云梦说']);
  });

  it('defaults and clamps the length', async () => {
    const h = await setup();
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await h.job.settled();
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control', controlSeconds: 5 });
    await h.job.settled();
    expect(h.scans.map((s) => s.control?.seconds)).toEqual([CONTROL_DEFAULT_SECONDS, 10]);
  });

  it('works for a video with no saved episode, and still saves none', async () => {
    const h = await setup();
    await h.store.deleteEpisode(KEY_A);
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await h.job.settled();
    expect(await h.store.listEpisodes()).toEqual([]);
    expect((await h.controls.get(KEY_A))?.cues).toHaveLength(3);
  });

  it('a control scan that reads nothing fails with no-cues and saves nothing', async () => {
    const h = await setup({
      scan: async () => ({ cues: [], videoSeconds: 240, scanRate: 1, holes: [] }),
    });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await h.job.settled();
    expect(h.states.at(-1)?.error?.code).toBe('no-cues');
    expect(await h.controls.get(KEY_A)).toBeUndefined();
    expect(await h.store.getEpisode(KEY_A)).toEqual(SAVED);
  });

  it('a stopped control scan saves nothing and keeps the episode', async () => {
    let running!: () => void;
    const started = new Promise<void>((r) => (running = r));
    const h = await setup({
      scan: (_req, hooks) =>
        new Promise((_, reject) => {
          running();
          hooks.signal.addEventListener('abort', () => reject(hooks.signal.reason));
        }),
    });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await started;
    await h.job.stop();
    expect(h.states.at(-1)?.phase).toBe('idle');
    expect(await h.controls.get(KEY_A)).toBeUndefined();
    expect(await h.store.getEpisode(KEY_A)).toEqual(SAVED);
  });

  it('fails without a control scan store', async () => {
    const h = await setup({ withSaver: false });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'control' });
    await h.job.settled();
    expect(h.states.at(-1)?.error?.code).toBe('internal');
    expect(h.scans).toEqual([]);
  });

  it('planStart always scans', () => {
    expect(planStart(SAVED, 'control')).toBe('scanning');
    expect(planStart(undefined, 'control')).toBe('scanning');
  });

  it('the protocol accepts the control mode and its length', () => {
    expect(isJobRequest({ to: 'bg', type: 'job-start', tabId: 1, mode: 'control', controlSeconds: 240 })).toBe(true);
    expect(isJobRequest({ to: 'bg', type: 'job-start', tabId: 1, mode: 'other' })).toBe(false);
  });
});

describe('normal mode is unchanged', () => {
  it('scans at the settings rate with no control options', async () => {
    const h = await setup();
    await h.store.deleteEpisode(KEY_A);
    await h.job.start({ tabId: TAB, url: URL_A, controlSeconds: 300 });
    await h.job.settled();
    expect(h.scans).toHaveLength(1);
    expect(h.scans[0]!.rate).toBe(8);
    expect(h.scans[0]!.control).toBeUndefined();
    expect(await h.controls.get(KEY_A)).toBeUndefined();
    expect(h.counts()).toEqual({ translated: 1, overlays: 1 });
  });
});
