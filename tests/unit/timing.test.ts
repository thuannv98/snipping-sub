import { describe, expect, it } from 'vitest';
import { createJob, JobError, type JobDeps, type ScanOutcome } from '../../lib/job';
import { createStore, MemoryStorage } from '../../lib/store';
import { createRunTimer, formatTiming, runTiming, scanWall, type RunTiming } from '../../lib/timing';
import type { Cue, JobState } from '../../lib/types';
import { loadScanFixture, runAt } from '../support/fixtures';

const URL_A = 'https://www.douyin.com/video/7300000000000000001';
const TAB = 3;

describe('scanWall on the scan reports in fixtures/', () => {
  // "Thời gian tua: 45.1 giây. Tới khi OCR xong hết: 46.1 giây": the two wall-clock figures of the offscreen document.
  const WALL = /^Thời gian tua: ([\d.]+) giây\. Tới khi OCR xong hết: ([\d.]+) giây$/;
  const cases: Array<[string, number, number, number]> = [
    ['scan-0.3.7-4x-8x-16x.txt', 4, 45.1, 1],
    ['scan-0.3.7-4x-8x-16x.txt', 8, 30.7, 1],
    ['scan-0.3.6-1x-4x-8x-16x.txt', 1, 180, 0.9],
    ['scan-0.3.6-1x-4x-8x-16x.txt', 8, 27, 1.1],
  ];
  it.each(cases)('%s %ix: playback %f s, OCR wait %f s', (file, rate, play, wait) => {
    const header = runAt(loadScanFixture(file), rate).header.find((l) => WALL.test(l))!;
    const [, scanWallSeconds, ocrWallSeconds] = WALL.exec(header)!;
    expect(scanWall(Number(scanWallSeconds), Number(ocrWallSeconds))).toEqual({
      playSeconds: play,
      ocrWaitSeconds: wait,
    });
  });
});

describe('runTiming and formatTiming', () => {
  it('splits the scan step into setup, playback and OCR wait', () => {
    const t = runTiming({
      kind: 'run',
      outcome: 'ready',
      t0: 1000,
      end: 1000 + 52_340,
      scanMs: 36_250,
      wall: { playSeconds: 30.7, ocrWaitSeconds: 1 },
      translateMs: 15_800,
      overlayMs: 210,
    });
    expect(t).toEqual({
      kind: 'run',
      outcome: 'ready',
      scan: 36.3,
      setup: 4.6,
      playback: 30.7,
      ocrWait: 1,
      translate: 15.8,
      overlay: 0.2,
      total: 52.3,
    });
    expect(formatTiming(t)).toBe(
      'Timing (run, ready): scan 36.3 s (setup 4.6 s, playback 30.7 s, OCR wait 1.0 s), translate 15.8 s, ' +
        'overlay 0.2 s, total from click to ready 52.3 s.',
    );
  });

  it('leaves out phases the run never entered', () => {
    const t: RunTiming = { kind: 'run', outcome: 'error', translate: 3.2, total: 3.4 };
    expect(formatTiming(t)).toBe('Timing (run, error): translate 3.2 s, total from click to error 3.4 s.');
    expect(formatTiming({ kind: 'control', outcome: 'done', scan: 241, total: 241.2 })).toBe(
      'Timing (control scan, done): scan 241.0 s, total from click to done 241.2 s.',
    );
  });
});

/** A job wired through the timer, on a fake clock that each fake dep moves forward. */
function timedJob(opts: { scanMs?: number; translateMs?: number; overlayMs?: number; translateFails?: boolean } = {}) {
  let clock = 1_000_000;
  const lines: string[] = [];
  const timings: RunTiming[] = [];
  const states: JobState[] = [];
  const timer = createRunTimer({
    now: () => clock,
    write: (line, t) => {
      lines.push(line);
      timings.push(t);
    },
  });
  const area = new MemoryStorage();
  const store = createStore(area);
  const cues: Cue[] = [
    { start: 1, end: 2, source: '你好' },
    { start: 3, end: 4, source: '好' },
  ];
  const outcome: ScanOutcome = {
    cues,
    videoSeconds: 180,
    scanRate: 7.8,
    holes: [],
    wall: { playSeconds: 23, ocrWaitSeconds: 1.2 },
    videoSpan: [0, 180],
    frames: 900,
  };
  const deps: JobDeps = {
    store,
    session: { load: async () => undefined, save: async () => {} },
    broadcast: (s) => void states.push(s),
    scan: async (req, hooks) => {
      clock += opts.scanMs ?? 27_000;
      if (hooks.signal.aborted) throw hooks.signal.reason;
      return req.control ? { ...outcome, wall: { playSeconds: 240, ocrWaitSeconds: 0.4 } } : outcome;
    },
    cleanupScan: async () => {},
    translate: async (cs) => {
      clock += opts.translateMs ?? 9_000;
      if (opts.translateFails)
        return { cues: [...cs], errors: [], diag: '', calls: 1, failure: { code: 'quota', message: '429' } };
      return { cues: cs.map((c) => ({ ...c, text: 'x' })), errors: [], diag: '', calls: 1 };
    },
    showOverlay: async () => void (clock += opts.overlayMs ?? 300),
    saveControlScan: async () => {},
  };
  const job = createJob(timer.wrap(deps));
  const click = async (mode?: 'auto' | 'control' | 'rescan') => {
    timer.begin();
    clock += 50; // message to the service worker, store reads
    await job.start({ tabId: TAB, url: URL_A, mode, controlSeconds: 240 });
    await job.settled();
  };
  return { job, click, lines, timings, states, store, area, timer, advance: (ms: number) => (clock += ms) };
}

describe('createRunTimer around the job', () => {
  it('times a full run from the click to ready', async () => {
    const h = timedJob();
    await h.store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await h.store.putKey('gemini', 'k');
    await h.click();
    expect(h.states.at(-1)?.phase).toBe('ready');
    expect(h.timings).toEqual([
      {
        kind: 'run',
        outcome: 'ready',
        scan: 27,
        setup: 2.8,
        playback: 23,
        ocrWait: 1.2,
        translate: 9,
        overlay: 0.3,
        total: 36.4,
      },
    ]);
    expect(h.lines[0]).toContain('total from click to ready 36.4 s');
  });

  it('writes nothing when the run only shows a saved translation again', async () => {
    const h = timedJob();
    await h.store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await h.store.putKey('gemini', 'k');
    await h.click();
    await h.click();
    expect(h.states.at(-1)?.phase).toBe('ready');
    expect(h.lines).toHaveLength(1);
  });

  it('times a run that ends in a translation error', async () => {
    const h = timedJob({ translateFails: true });
    await h.store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await h.store.putKey('gemini', 'k');
    await h.click();
    expect(h.states.at(-1)?.phase).toBe('error');
    expect(h.timings[0]).toMatchObject({ outcome: 'error', scan: 27, translate: 9, total: 36.1 });
    expect(h.timings[0]!.overlay).toBeUndefined();
  });

  it('writes nothing for a run that fails before scanning (no region)', async () => {
    const h = timedJob();
    await h.click();
    expect(h.states.at(-1)?.error?.code).toBe('no-region');
    expect(h.lines).toEqual([]);
  });

  it('times a control scan as such, ending in done', async () => {
    const h = timedJob({ scanMs: 241_000 });
    await h.store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await h.click('control');
    expect(h.states.at(-1)?.phase).toBe('idle');
    expect(h.timings).toEqual([
      { kind: 'control', outcome: 'done', scan: 241, setup: 0.6, playback: 240, ocrWait: 0.4, total: 241.1 },
    ]);
    expect(h.lines[0]).toMatch(/^Timing \(control scan, done\)/);
  });

  it('times a run stopped during the scan up to the stop', async () => {
    // A scan that waits for the stop.
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const area = new MemoryStorage();
    const store = createStore(area);
    await store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await store.putKey('gemini', 'k');
    let clock = 0;
    const lines: RunTiming[] = [];
    const timer = createRunTimer({ now: () => clock, write: (_l, t) => void lines.push(t) });
    const job = createJob(
      timer.wrap({
        store,
        session: { load: async () => undefined, save: async () => {} },
        broadcast: () => {},
        scan: (_req, hooks) =>
          new Promise((_, reject) => {
            started();
            hooks.signal.addEventListener('abort', () => reject(hooks.signal.reason));
          }),
        cleanupScan: async () => {},
        translate: async () => {
          throw new JobError('internal', 'not reached');
        },
        showOverlay: async () => {},
      }),
    );
    timer.begin();
    await job.start({ tabId: TAB, url: URL_A });
    await running;
    clock += 12_000;
    await job.stop();
    expect(lines).toEqual([{ kind: 'run', outcome: 'stopped', scan: 12, total: 12 }]);
  });

  it('a click while a run is timed does not restart its clock', async () => {
    const h = timedJob();
    await h.store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await h.store.putKey('gemini', 'k');
    const wrapped = h.timer.wrap({
      store: h.store,
      session: { load: async () => undefined, save: async () => {} },
      broadcast: () => {},
      scan: async () => {
        h.timer.begin(); // a second click lands mid-scan
        h.advance(5_000);
        return { cues: [{ start: 1, end: 2, source: '好' }], videoSeconds: 10, scanRate: 8, holes: [] };
      },
      cleanupScan: async () => {},
      translate: async (cs) => ({ cues: cs.map((c) => ({ ...c, text: 'x' })), errors: [], diag: '', calls: 1 }),
      showOverlay: async () => {},
    });
    const job = createJob(wrapped);
    h.timer.begin();
    h.advance(1_000);
    await job.start({ tabId: TAB, url: URL_A });
    await job.settled();
    expect(h.timings.at(-1)).toMatchObject({ outcome: 'ready', scan: 5, total: 6 });
  });
});
