import { describe, expect, it } from 'vitest';
import { CLOUD_OCR_ITEM } from '../../lib/cloud-ocr';
import { SLOW_MACHINE_NOTICE_KEY, SLOW_SCAN_POLLS } from '../../lib/scan-pace';
import { JobError, type ScanRequest } from '../../lib/job';
import { SCAN_DIAG_KEY } from '../../lib/job-protocol';
import { GPU_FAILURE_ITEM, OCR_BACKEND_ITEM, type GpuFailure } from '../../lib/ocr-backend';
import type { OcrInitState, OffscreenMsg, Reply, ScanResult, ScanState, VideoTimeMsg } from '../../lib/messages';
import { pageFrameOffset } from '../../lib/frame-offset';
import { pagePin, pageScan, pageScanCap, pageScanStop, pageScanUnmark, type PageVideoBox } from '../../lib/page-scan';
import {
  CLOCK_SILENCE_MS,
  CLOCK_STALL_MS,
  createScanDriver,
  modelDownloadFraction,
  type ScanDriver,
  type ScanDriverDeps,
  type ScriptInjection,
} from '../../lib/scan-driver';

const TAB = 7;
const FRAME = 3;
const POLL_MS = 500;

const BOX: PageVideoBox = {
  left: 0,
  top: 0,
  width: 1280,
  height: 720,
  viewWidth: 1280,
  viewHeight: 720,
  dpr: 1,
  isTop: true,
  currentTime: 10,
  duration: 600,
};

const REQ: ScanRequest = { tabId: TAB, region: { x: 0.1, y: 0.8, w: 0.8, h: 0.15 }, rate: 8 };

const RESULT: ScanResult = {
  captions: [
    { start: 11, end: 12, text: '你好', reads: 3 },
    { start: 13, end: 14, text: '再见', reads: 2 },
  ],
  requestedRate: 8,
  measuredRate: 7.5,
  videoSeconds: 30,
  videoStart: 10,
  videoEnd: 40,
  scanWallSeconds: 4,
  ocrWallSeconds: 5,
  frames: 20,
  snapsByChange: 15,
  snapsByCadence: 4,
  cadenceSkipped: 0,
  queueAtEnd: 2,
  backlogAtEnd: 0.4,
  droppedByBand: 0,
  ocrP50: 80,
  ocrP90: 120,
  stream: '1280x720',
  ocrInput: '1024x180',
};

const scanning = (extra: Partial<ScanState> = {}): ScanState => ({
  phase: 'scanning',
  frames: 5,
  queued: 1,
  captions: 1,
  videoTime: 20,
  backlog: 0.2,
  ...extra,
});

type PollAnswer = ScanState | Reply;

interface Harness {
  driver: ScanDriver;
  deps: ScanDriverDeps;
  ctrl: AbortController;
  /** Fake wall clock, ms. Each poll's sleep moves it on by POLL_MS. */
  now(): number;
  /** The page reports its clock. */
  vt(t: number, extra?: Partial<VideoTimeMsg>): void;
  /** Every browser call, in order: script function names and offscreen message types. */
  calls: string[];
  /** The diagnostic line, once written. */
  diag(): string | undefined;
  progress: number[];
  /** `modelDownload` of every progress report that had one. */
  downloads: number[];
  /** Whether any progress report said the machine is slow. */
  slow(): boolean;
  /** Every message sent to the offscreen document, `scan-state` included. */
  msgs: OffscreenMsg[];
  /** The fake `chrome.storage.local`. */
  local: Map<string, unknown>;
  run(req?: ScanRequest): ReturnType<ScanDriver['scan']>;
}

const isOk = (a: PollAnswer): a is Reply => 'ok' in a;

/**
 * A driver over fake browser calls. `poll(n, h)` answers the n-th `scan-state` (from 1); it may send clock reports
 * first with `h.vt`, abort, or close the tab. `scriptFails` makes a given injected function reject.
 */
function harness(
  poll: (n: number, h: Harness) => PollAnswer,
  opts: {
    probe?: unknown;
    /** Answers of the probes in order, all frames each (the last one repeats); wins over `probe`. */
    probes?: Array<Array<{ frameId: number; result: unknown }>>;
    scanStart?: Reply;
    stateThrows?: number;
    /** Answers to `ocr-init` then each `ocr-state`, in order; the last one repeats. Default: ready at once. */
    ocr?: Array<OcrInitState | Reply>;
    /** Runs at the n-th OCR start answer (from 1), e.g. to press stop. */
    onOcr?: (n: number, h: Harness) => void;
    /** The scan mark before the capture (pageScan with `mark`) rejects. */
    markFails?: boolean;
    /** `getMediaStreamId` rejects. */
    streamIdFails?: boolean;
    /** Items already in `chrome.storage.local`. */
    local?: Record<string, unknown>;
    /** What the video's frame answers to `pageFrameOffset` (measure); default: no answer. */
    frameOffset?: unknown;
  } = {},
): Harness {
  let clock = 1_000_000;
  let polls = 0;
  let ocrPolls = 0;
  let probeCount = 0;
  const calls: string[] = [];
  const local = new Map<string, unknown>(Object.entries(opts.local ?? {}));
  const msgs: OffscreenMsg[] = [];
  const ctrl = new AbortController();
  const progress: number[] = [];
  const downloads: number[] = [];
  let slow = false;
  const name = (f: ScriptInjection['func']) =>
    f === pageScan
      ? 'pageScan'
      : f === pagePin
        ? 'pagePin'
        : f === pageScanCap
          ? 'pageScanCap'
          : f === pageScanStop
            ? 'pageScanStop'
            : f === pageScanUnmark
              ? 'pageScanUnmark'
              : f === pageFrameOffset
                ? 'pageFrameOffset'
                : 'other';
  const deps: ScanDriverDeps = {
    executeScript: async (inj) => {
      const fn = name(inj.func);
      if (fn === 'pageScan' && inj.args?.[4] === false && inj.args?.[6] === true) {
        calls.push(`pageMark@${inj.target.frameIds?.join(',')}`);
        if (opts.markFails) throw new Error('Frame with ID 3 was removed');
        return [{ frameId: FRAME, result: { score: 5, info: 'marked' } }];
      }
      if (fn === 'pageScan' && inj.args?.[4] === false) {
        calls.push('probe');
        if (opts.probes) return opts.probes[Math.min(probeCount++, opts.probes.length - 1)]!;
        return opts.probe !== undefined
          ? [{ frameId: 0, result: opts.probe }]
          : [
              { frameId: 0, result: { score: 0, info: 'top: none' } },
              { frameId: FRAME, result: { score: 5, info: 'chosen video', box: BOX } },
            ];
      }
      if (fn === 'pageFrameOffset') {
        const where = inj.target.frameIds ? `@${inj.target.frameIds.join(',')}` : '@all';
        calls.push(`pageFrameOffset${where}`);
        return inj.args?.[0] ? [{ frameId: inj.target.frameIds![0]!, result: opts.frameOffset }] : [];
      }
      const where = inj.target.frameIds ? `@${inj.target.frameIds.join(',')}` : inj.target.allFrames ? '@all' : '';
      calls.push(`${fn === 'pageScan' ? 'pageStart' : fn}${where}`);
      if (fn === 'pageScan') return [{ frameId: FRAME, result: { score: 5, info: 'started' } }];
      if (fn === 'pagePin') return [{ frameId: FRAME, result: 'rate pinned' }];
      return [{ frameId: FRAME }];
    },
    ensureOffscreen: async () => void calls.push('ensureOffscreen'),
    toOffscreen: async (msg: OffscreenMsg): Promise<Reply> => {
      msgs.push(msg);
      if (msg.type !== 'scan-state') calls.push(`offscreen:${msg.type}`);
      if (msg.type === 'scan-start') return opts.scanStart ?? { ok: true, data: null };
      if (msg.type === 'last-ocr-image') return { ok: true, data: null };
      if (msg.type === 'stop') return { ok: true, data: null };
      if (msg.type === 'ocr-init' || msg.type === 'ocr-state') {
        const answers = opts.ocr ?? [{ phase: 'ready', backend: 'wasm', start: { modelSource: 'local' } }];
        const a = answers[Math.min(ocrPolls++, answers.length - 1)]!;
        opts.onOcr?.(ocrPolls, h);
        return 'ok' in a ? a : { ok: true, data: a };
      }
      polls++;
      if (opts.stateThrows === polls) throw new Error('Receiving end does not exist');
      const a = poll(polls, h);
      return isOk(a) ? a : { ok: true, data: a };
    },
    getMediaStreamId: async () => {
      calls.push('streamId');
      if (opts.streamIdFails) throw new Error('Cannot capture a tab with an active stream.');
      return 'stream-1';
    },
    local: {
      get: async (key) => (local.has(key) ? { [key]: local.get(key) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) local.set(k, v);
      },
    },
    session: { set: async () => {}, remove: async () => {} },
    readAgent: async () => ({ os: 'macOS', browser: 'Chrome' }),
    version: () => '0.5.0',
    now: () => clock,
    sleep: async (ms, signal) => {
      if (signal.aborted) throw signal.reason;
      clock += ms;
    },
  };
  const driver = createScanDriver(deps);
  const h: Harness = {
    driver,
    deps,
    ctrl,
    now: () => clock,
    vt: (t, extra = {}) => driver.onVideoTime({ to: 'bg', type: 'vt', t, rate: 8, req: 8, done: false, ...extra }),
    calls,
    diag: () => local.get(SCAN_DIAG_KEY) as string | undefined,
    progress,
    downloads,
    slow: () => slow,
    msgs,
    local,
    run: (req = REQ) =>
      driver.scan(req, {
        signal: ctrl.signal,
        onProgress: (p, d) => {
          progress.push(p);
          if (d?.modelDownload !== undefined) downloads.push(d.modelDownload);
          if (d?.slowMachine) slow = true;
        },
      }),
  };
  return h;
}

/** Calls made after the capture opened, which is where cleanup shows up. */
const afterStart = (h: Harness) => h.calls.slice(h.calls.indexOf('offscreen:scan-start') + 1);

/** The calls that put the video back, release the capture (rule 7) and take the scan mark off. */
const CLEANUP = [`pageScanStop@${FRAME}`, 'offscreen:stop', `pageScanUnmark@${FRAME}`];

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected the scan to fail');
}

describe('scan driver: normal completion', () => {
  it('scans to the end, returns the cues and leaves the restore to the page', async () => {
    const h = harness((n, h) => {
      if (n <= 4) {
        h.vt(10 + n * 4);
        return scanning();
      }
      if (n === 5) {
        h.vt(40, { done: true, note: 'stopped because the video ended', holes: [[20, 22]] });
        return { ...scanning(), phase: 'ocr', queued: 3 };
      }
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    const out = await h.run();
    expect(out.cues).toEqual([
      { start: 11, end: 12, source: '你好' },
      { start: 13, end: 14, source: '再见' },
    ]);
    expect(out.holes).toEqual([[20, 22]]);
    expect(out.videoSpan).toEqual([10, 40]);
    // The video's length, so the job can tell a scan that covered only part of it.
    expect(out.duration).toBe(600);
    expect(out.pageMoved).toBeUndefined();
    // The page put the video back itself when it reported done; the offscreen document released the stream.
    expect(afterStart(h)).toEqual([
      `pageStart@${FRAME}`,
      `pagePin@${FRAME}`,
      `pageScanUnmark@${FRAME}`,
      'offscreen:last-ocr-image',
    ]);
    expect(h.diag()).toContain('Result: 2 lines in 30 s of video');
    expect(h.diag()).toContain('Video page: stopped because the video ended');
    expect(h.progress.length).toBeGreaterThan(0);
  });

  it('passes on a move to another video (C-10)', async () => {
    const h = harness((n, h) => {
      if (n === 1) {
        h.vt(30, { done: true, moved: true });
        return { ...scanning(), phase: 'ocr' };
      }
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    expect((await h.run()).pageMoved).toBe(true);
  });

  it('takes the clock only from the tab and frame it scans', async () => {
    const taken: boolean[] = [];
    const h = harness((n, h) => {
      const done = { to: 'bg', type: 'vt', t: 30, rate: 8, req: 8, done: true } as const;
      if (n === 1) {
        // Another tab, or another frame of the scanned tab: ignored, so the scan goes on.
        taken.push(h.driver.onVideoTime(done, { tabId: TAB + 1, frameId: FRAME }));
        taken.push(h.driver.onVideoTime(done, { tabId: TAB, frameId: 0 }));
        taken.push(h.driver.onVideoTime(done, { frameId: FRAME }));
        h.vt(14);
        return scanning();
      }
      if (n === 2) {
        taken.push(h.driver.onVideoTime(done, { tabId: TAB, frameId: FRAME }));
        return { ...scanning(), phase: 'ocr' };
      }
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    await h.run();
    expect(taken).toEqual([false, false, false, true]);
    // No scan running: nothing takes it.
    expect(h.driver.onVideoTime({ to: 'bg', type: 'vt', t: 1, rate: 8, req: 8, done: false })).toBe(false);
  });
});

describe('scan driver: stop', () => {
  it('puts the video back and closes the capture, then rejects with the stop reason', async () => {
    const reason = new Error('Stopped by the user');
    const h = harness((n, h) => {
      h.vt(10 + n);
      if (n === 3) h.ctrl.abort(reason);
      return scanning();
    });
    expect(await rejection(h.run())).toBe(reason);
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toContain('The user pressed stop.');
  });

  it('touches nothing on a stop before the scan began', async () => {
    const h = harness(() => scanning());
    h.ctrl.abort(new Error('stop'));
    await rejection(h.run());
    expect(h.calls).toEqual([]);
  });
});

describe('scan driver: watchdog', () => {
  it('fails when the page stops reporting its clock (tab reloaded or navigated)', async () => {
    let lastReport = 0;
    const h = harness((n, h) => {
      if (n <= 3) {
        h.vt(10 + n * 4);
        lastReport = h.now();
      }
      return scanning();
    });
    const e = await rejection(h.run());
    expect(e).toBeInstanceOf(JobError);
    expect((e as JobError).code).toBe('scan-stalled');
    const silent = h.now() - lastReport;
    expect(silent).toBeGreaterThan(CLOCK_SILENCE_MS);
    expect(silent).toBeLessThanOrEqual(CLOCK_SILENCE_MS + POLL_MS);
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toMatch(/Stopped by the scan watchdog: the page sent no video clock for 3\d s/);
    expect(h.diag()).toContain('the lines read so far were dropped');
    expect(h.diag()).toContain('Video page: last video clock: second 22.0');
  });

  it('fails when the page never reports at all', async () => {
    const h = harness(() => scanning());
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan-stalled');
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
  });

  it('fails when the clock stops moving while the page still reports (network gone)', async () => {
    let movedAt = 0;
    const h = harness((n, h) => {
      if (n <= 4) {
        h.vt(10 + n * 4);
        movedAt = h.now();
      } else h.vt(26); // the video waits for data that never comes
      return scanning();
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan-stalled');
    const still = h.now() - movedAt;
    expect(still).toBeGreaterThan(CLOCK_STALL_MS);
    expect(still).toBeLessThanOrEqual(CLOCK_STALL_MS + POLL_MS);
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toMatch(/the video clock stayed at second 26\.0 for 6\d s/);
  });

  it('does not trip on a long buffering wait that ends, or on a slow 1x OCR-paced scan', async () => {
    const waitPolls = (CLOCK_STALL_MS - 5_000) / POLL_MS;
    const slowPolls = (2 * CLOCK_STALL_MS) / POLL_MS;
    const h = harness((n, h) => {
      if (n <= waitPolls) {
        h.vt(20); // buffering: the clock stands still, the page keeps reporting
        return scanning({ backlog: 4, ocrMs: 400, framesPerVideoSecond: 3 });
      }
      if (n <= waitPolls + slowPolls) {
        h.vt(20 + (n - waitPolls) * 0.5, { rate: 1 }); // paced down to 1x
        return scanning({ backlog: 4, ocrMs: 400, framesPerVideoSecond: 3 });
      }
      if (n === waitPolls + slowPolls + 1) {
        h.vt(200, { done: true });
        return { ...scanning(), phase: 'ocr' };
      }
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    const out = await h.run();
    expect(out.cues).toHaveLength(2);
    // The OCR pace capped the page's rate.
    expect(h.calls).toContain(`pageScanCap@${FRAME}`);
  });

  describe('slow machine notice (suggests cloud OCR)', () => {
    /** A WebGPU scan whose region changes faster than OCR reads at `ocrMs`, for `polls` polls. */
    const paced = (ocrMs: number, polls: number, local: Record<string, unknown> = {}) =>
      harness(
        (n, h) => {
          if (n <= polls) {
            h.vt(20 + n * 0.5);
            return scanning({
              backlog: 1.2,
              ocrMs,
              framesPerVideoSecond: 8,
              changesOutpaceOcr: true,
              capture: { backend: 'webgpu' } as ScanState['capture'],
            });
          }
          if (n === polls + 1) {
            h.vt(200, { done: true });
            return { ...scanning(), phase: 'ocr' };
          }
          return { ...scanning(), phase: 'done', result: RESULT };
        },
        { ocr: [{ phase: 'ready', backend: 'webgpu', start: { modelSource: 'local' } }], local },
      );

    it('is shown once a WebGPU scan has stayed at SLOW_SCAN_RATE or lower for SLOW_SCAN_POLLS polls', async () => {
      // 300 ms a frame: the dense cap is 0.5 / (1.25 x 0.3) = 1.3, so 1x.
      const h = paced(300, SLOW_SCAN_POLLS + 5);
      await h.run();
      expect(h.slow()).toBe(true);
      expect(h.local.has(SLOW_MACHINE_NOTICE_KEY)).toBe(true);
    });

    it('is not shown while the scan keeps a fast rate', async () => {
      // 40 ms a frame: the dense cap is 10x, so the requested 8x holds.
      const h = paced(40, SLOW_SCAN_POLLS + 5);
      await h.run();
      expect(h.slow()).toBe(false);
    });

    it('is not shown in a cloud OCR scan, which is the suggestion already taken', async () => {
      const h = paced(300, SLOW_SCAN_POLLS + 5, { [CLOUD_OCR_ITEM]: true });
      await h.run();
      expect(h.slow()).toBe(false);
      expect(
        (h.msgs.find((m) => m.type === 'scan-start') as { settings: { cloudOcr?: boolean } }).settings.cloudOcr,
      ).toBe(true);
    });
  });

  it('does not trip while OCR reads the last frames after seeking ended', async () => {
    const drainPolls = (2 * CLOCK_STALL_MS) / POLL_MS;
    const h = harness((n, h) => {
      if (n === 1) {
        h.vt(40, { done: true });
        return { ...scanning(), phase: 'ocr', queued: 400 };
      }
      if (n <= drainPolls) return { ...scanning(), phase: 'ocr', queued: 400 - n };
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    expect((await h.run()).cues).toHaveLength(2);
    expect(afterStart(h)).not.toContain('pageScanStop@3');
  });

  it('does not trip while the offscreen document already stopped seeking on its own', async () => {
    // The offscreen document aborted (no clock after 8 s): it drains, then reports the error.
    const h = harness((n) => {
      if (n <= 40) return { ...scanning(), phase: 'ocr' };
      return { ...scanning(), phase: 'done', error: 'No video clock from the page after 8 seconds.' };
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan');
    expect(e.message).toBe('No video clock from the page after 8 seconds.');
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
  });
});

describe('scan driver: tab closed', () => {
  it('fails at the next poll and still releases the capture', async () => {
    const h = harness((n, h) => {
      h.vt(10 + n);
      if (n === 2) h.driver.tabGone(TAB);
      return scanning();
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan-stalled');
    expect(h.calls.filter((c) => c === 'offscreen:stop')).toHaveLength(2); // before the capture, and the release
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toContain('the scanning tab was closed');
  });

  it('ignores other tabs, and a tab closed once seeking has ended', async () => {
    const h = harness((n, h) => {
      if (n === 1) {
        h.driver.tabGone(TAB + 1);
        h.vt(15);
        return scanning();
      }
      if (n === 2) {
        h.vt(40, { done: true });
        h.driver.tabGone(TAB);
        return { ...scanning(), phase: 'ocr' };
      }
      return { ...scanning(), phase: 'done', result: RESULT };
    });
    expect((await h.run()).cues).toHaveLength(2);
  });

  it('turns a failure caused by the closed tab into scan-stalled', async () => {
    const h = harness(
      (n, h) => {
        h.vt(10 + n);
        h.driver.tabGone(TAB);
        return n === 1 ? { ...scanning(), phase: 'ocr' } : scanning();
      },
      { stateThrows: 2 },
    );
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan-stalled');
  });
});

describe('scan driver: error paths put the video back (rule 7)', () => {
  it('offscreen state unavailable: stops the page and the capture', async () => {
    const h = harness((n, h) => {
      h.vt(10 + n);
      return n === 3 ? { ok: false, error: 'offscreen gone' } : scanning();
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan');
    expect(e.message).toContain('Offscreen state unavailable');
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toContain('Failed: Offscreen state unavailable: offscreen gone.');
  });

  it('an unexpected throw mid-scan: stops the page and the capture', async () => {
    const h = harness(
      (n, h) => {
        h.vt(10 + n);
        return scanning();
      },
      { stateThrows: 2 },
    );
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('scan');
    expect(e.message).toContain('Receiving end does not exist');
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
  });

  it('the capture fails to start: closes it, and leaves the page alone since it never started', async () => {
    const h = harness(() => scanning(), { scanStart: { ok: false, error: 'NotAllowedError' } });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('capture');
    expect(afterStart(h)).toEqual(['offscreen:stop', `pageScanUnmark@${FRAME}`]);
    expect(h.calls).not.toContain('pageStart@3');
  });

  it('no video: touches neither the page nor the capture', async () => {
    const h = harness(() => scanning(), { probe: { score: 0, info: '0 video elements' } });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('no-video');
    expect(h.calls).toEqual(['probe']);
    expect(h.diag()).toContain('No visible video on the page');
  });
});

describe('scan driver: OCR start (model download)', () => {
  const done = (n: number, h: Harness) => {
    if (n === 1) {
      h.vt(40, { done: true });
      return { ...scanning(), phase: 'ocr' } as ScanState;
    }
    return { ...scanning(), phase: 'done', result: RESULT } as ScanState;
  };

  it('starts OCR before asking for the stream, and reports the download as it goes', async () => {
    const h = harness(done, {
      ocr: [
        { phase: 'model', received: 0, toDownload: 6_400_000 },
        { phase: 'model', received: 3_200_000, toDownload: 6_400_000 },
        { phase: 'engine', start: { modelSource: 'network', modelBytes: 6_400_000, modelMs: 2000 } },
        {
          phase: 'ready',
          backend: 'wasm',
          start: { modelSource: 'network', modelBytes: 6_400_000, modelMs: 2000, engineMs: 700 },
        },
      ],
    });
    const out = await h.run();
    expect(out.cues).toHaveLength(2);
    expect(h.calls.indexOf('offscreen:ocr-init')).toBeLessThan(h.calls.indexOf('streamId'));
    expect(h.calls.indexOf('streamId')).toBeLessThan(h.calls.indexOf('offscreen:scan-start'));
    expect(h.downloads).toEqual([0, 0.5, 1]);
    expect(h.diag()).toContain('OCR start: model downloaded (6.4 MB) in 2000 ms, engine ready in 700 ms.');
  });

  it('says nothing about a download when the model comes from the local copy', async () => {
    const h = harness(done, {
      ocr: [
        { phase: 'model', received: 0, toDownload: 0 },
        { phase: 'ready', backend: 'webgpu', start: { modelSource: 'local', modelMs: 30, engineMs: 500 } },
      ],
    });
    await h.run();
    expect(h.downloads).toEqual([]);
    expect(h.diag()).toContain('OCR start: model from the local copy in 30 ms, engine ready in 500 ms.');
  });

  it('a failed download is ocr-model, not capture, and leaves the page and the stream alone', async () => {
    const h = harness(done, {
      ocr: [
        { phase: 'model', received: 0, toDownload: 6_400_000 },
        { phase: 'failed', failure: 'download', error: 'OcrModelError: download failed after 2 attempts' },
      ],
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e).toBeInstanceOf(JobError);
    expect(e.code).toBe('ocr-model');
    expect(h.calls).not.toContain('streamId');
    expect(h.calls).not.toContain(`pageStart@${FRAME}`);
    expect(h.calls.at(-1)).toBe('offscreen:stop');
    expect(h.diag()).toContain(
      'OCR start: model ?, engine ?, failed: OcrModelError: download failed after 2 attempts.',
    );
  });

  it('an engine that cannot start is ocr-init', async () => {
    const h = harness(done, {
      ocr: [{ phase: 'failed', failure: 'engine', error: 'no available backend', start: { modelSource: 'local' } }],
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e.code).toBe('ocr-init');
    expect(h.diag()).toContain('failed: no available backend');
  });

  it('an OCR failure reported by scan-start keeps its own code', async () => {
    const h = harness(done, { scanStart: { ok: false, error: 'Error: blocked', code: 'ocr-download' } });
    expect(((await rejection(h.run())) as JobError).code).toBe('ocr-model');
    const h2 = harness(done, { scanStart: { ok: false, error: 'Error: no backend', code: 'ocr-engine' } });
    expect(((await rejection(h2.run())) as JobError).code).toBe('ocr-init');
  });

  it('an offscreen document that does not answer is a capture failure', async () => {
    const h = harness(done, { ocr: [{ ok: false, error: 'Receiving end does not exist' }] });
    expect(((await rejection(h.run())) as JobError).code).toBe('capture');
  });

  it('stop during the download: closes the offscreen side and rejects with the stop reason', async () => {
    const reason = new Error('Stopped by the user');
    const h = harness(done, {
      ocr: [{ phase: 'model', received: 10, toDownload: 100 }],
      onOcr: (n, h) => {
        if (n === 3) h.ctrl.abort(reason);
      },
    });
    expect(await rejection(h.run())).toBe(reason);
    expect(h.calls).not.toContain('streamId');
    expect(h.calls.at(-1)).toBe('offscreen:stop');
    expect(h.diag()).toContain('The user pressed stop.');
  });

  it('download fraction: whole percent, none without a download', () => {
    expect(modelDownloadFraction({ received: 0, toDownload: 0 })).toBeUndefined();
    expect(modelDownloadFraction({ received: 1, toDownload: 3 })).toBe(0.33);
    expect(modelDownloadFraction({ received: 5, toDownload: 3 })).toBe(1);
  });
});

describe('scan driver: the scan mark goes on before the capture and comes off on every exit', () => {
  const MARK = `pageMark@${FRAME}`;
  const UNMARK = `pageScanUnmark@${FRAME}`;
  const finishes = (n: number, h: Harness): ScanState => {
    if (n === 1) {
      h.vt(40, { done: true });
      return { ...scanning(), phase: 'ocr' };
    }
    return { ...scanning(), phase: 'done', result: RESULT };
  };
  /** The mark is on before the stream ID is asked for and the capture opens, and comes off exactly once, at the end. */
  const expectMarkedAroundCapture = (h: Harness) => {
    const mark = h.calls.indexOf(MARK);
    expect(mark).toBeGreaterThan(h.calls.indexOf('offscreen:ocr-init'));
    expect(mark).toBeLessThan(h.calls.indexOf('streamId'));
    if (h.calls.includes('offscreen:scan-start')) expect(mark).toBeLessThan(h.calls.indexOf('offscreen:scan-start'));
    expect(h.calls.filter((c) => c === MARK)).toHaveLength(1);
    expect(h.calls.filter((c) => c === UNMARK)).toHaveLength(1);
    // Off after the page was put back and the capture released, so it never strips a video still being driven.
    const unmark = h.calls.indexOf(UNMARK);
    expect(unmark).toBeGreaterThan(mark);
    for (const c of ['pageScanStop@3', 'offscreen:stop'])
      if (h.calls.lastIndexOf(c) > mark) expect(h.calls.lastIndexOf(c)).toBeLessThan(unmark);
  };

  it('success: marked before the capture, unmarked after the page finished', async () => {
    const h = harness(finishes);
    await h.run();
    expectMarkedAroundCapture(h);
    expect(h.calls.indexOf(MARK)).toBeLessThan(h.calls.indexOf(`pageStart@${FRAME}`));
  });

  it('stop', async () => {
    const h = harness((n, h) => {
      h.vt(10 + n);
      if (n === 2) h.ctrl.abort(new Error('stop'));
      return scanning();
    });
    await rejection(h.run());
    expectMarkedAroundCapture(h);
  });

  it('stop between the mark and the capture', async () => {
    const h = harness(finishes);
    const original = h.deps.executeScript;
    h.deps.executeScript = async (inj) => {
      const r = await original(inj);
      if (inj.args?.[6] === true) h.ctrl.abort(new Error('stop'));
      return r;
    };
    await rejection(h.run());
    expect(h.calls).not.toContain('streamId');
    expect(h.calls.slice(-2)).toEqual(['offscreen:stop', UNMARK]);
  });

  it('watchdog', async () => {
    const h = harness(() => scanning());
    expect(((await rejection(h.run())) as JobError).code).toBe('scan-stalled');
    expectMarkedAroundCapture(h);
  });

  it('tab capture refused', async () => {
    const h = harness(finishes, { streamIdFails: true });
    expect(((await rejection(h.run())) as JobError).code).toBe('capture');
    expectMarkedAroundCapture(h);
    expect(h.calls).not.toContain(`pageStart@${FRAME}`);
  });

  it('the capture fails to start', async () => {
    const h = harness(finishes, { scanStart: { ok: false, error: 'NotAllowedError' } });
    await rejection(h.run());
    expectMarkedAroundCapture(h);
  });

  it('offscreen state unavailable, an unexpected throw, the offscreen side ending with an error', async () => {
    for (const h of [
      harness((n, h) => {
        h.vt(10 + n);
        return n === 3 ? { ok: false, error: 'offscreen gone' } : scanning();
      }),
      harness(
        (n, h) => {
          h.vt(10 + n);
          return scanning();
        },
        { stateThrows: 2 },
      ),
      harness((n) => (n < 3 ? { ...scanning(), phase: 'ocr' } : { ...scanning(), phase: 'done', error: 'boom' })),
    ]) {
      await rejection(h.run());
      expectMarkedAroundCapture(h);
    }
  });

  it('tab closed', async () => {
    const h = harness((n, h) => {
      h.vt(10 + n);
      if (n === 2) h.driver.tabGone(TAB);
      return scanning();
    });
    await rejection(h.run());
    expectMarkedAroundCapture(h);
  });

  it('is not put on when OCR could not start (the page is never touched)', async () => {
    const h = harness(finishes, { ocr: [{ phase: 'failed', failure: 'engine', error: 'no backend' }] });
    await rejection(h.run());
    expect(h.calls).not.toContain(MARK);
    expect(h.calls).not.toContain(UNMARK);
  });

  it('a page that refuses the mark still scans, says so, and is unmarked anyway', async () => {
    const h = harness(finishes, { markFails: true });
    expect((await h.run()).cues).toHaveLength(2);
    expectMarkedAroundCapture(h);
    expect(h.diag()).toContain('Scan mark before capture failed: Frame with ID 3 was removed.');
  });
});

describe('scan driver: what OCR runs on (setting, remembered WebGPU failure)', () => {
  const finishes = (n: number, h: Harness): ScanState => {
    if (n === 1) {
      h.vt(40, { done: true });
      return { ...scanning(), phase: 'ocr' };
    }
    return { ...scanning(), phase: 'done', result: RESULT };
  };
  const asked = (h: Harness) => ({
    init: h.msgs.find((m) => m.type === 'ocr-init'),
    start: h.msgs.find((m) => m.type === 'scan-start'),
  });
  const failure = (version: string): GpuFailure => ({
    during: 'scan',
    reason: 'device lost: unknown',
    version,
    at: Date.UTC(2026, 11, 20),
  });

  it('asks for automatic by default, and says so in the line', async () => {
    const h = harness(finishes);
    await h.run();
    expect(asked(h).init).toMatchObject({ type: 'ocr-init', backend: 'auto' });
    expect(asked(h).start).toMatchObject({ settings: { ocrBackend: 'auto' } });
    expect(h.diag()).toContain('OCR backend: setting automatic (WebGPU when it works).');
  });

  it('asks for WASM only when the user chose CPU only', async () => {
    const h = harness(finishes, { local: { [OCR_BACKEND_ITEM]: 'wasm' } });
    await h.run();
    expect(asked(h).init).toMatchObject({ backend: 'wasm' });
    expect(asked(h).start).toMatchObject({ settings: { ocrBackend: 'wasm' } });
    expect(h.diag()).toContain('OCR backend: setting CPU only (WASM).');
  });

  it('skips WebGPU after it failed on this machine with this version, and tries again on a new version', async () => {
    const same = harness(finishes, { local: { [GPU_FAILURE_ITEM]: failure('0.5.0') } });
    await same.run();
    expect(asked(same).init).toMatchObject({ backend: 'wasm' });
    expect(same.diag()).toContain(
      'OCR backend: setting automatic (WebGPU when it works), WebGPU skipped: it failed mid-scan on 2026-12-20 on version 0.5.0 (device lost: unknown).',
    );
    const older = harness(finishes, { local: { [GPU_FAILURE_ITEM]: failure('0.4.0') } });
    await older.run();
    expect(asked(older).init).toMatchObject({ backend: 'auto' });
  });

  it('remembers a WebGPU start-up failure with the version', async () => {
    const h = harness(finishes, {
      ocr: [{ phase: 'ready', backend: 'wasm', asked: 'auto', gpuFailed: 'start-up check failed: read "" for "x"' }],
    });
    await h.run();
    expect(h.local.get(GPU_FAILURE_ITEM)).toEqual({
      during: 'start',
      reason: 'start-up check failed: read "" for "x"',
      version: '0.5.0',
      at: expect.any(Number),
    });
  });

  it('waits for the engine asked for while one built for the other choice is still reported ready', async () => {
    const h = harness(finishes, {
      local: { [OCR_BACKEND_ITEM]: 'wasm' },
      ocr: [
        { phase: 'ready', backend: 'webgpu', asked: 'auto' },
        { phase: 'engine', start: {} },
        { phase: 'ready', backend: 'wasm', asked: 'wasm' },
      ],
    });
    await h.run();
    expect(h.calls.filter((c) => c === 'offscreen:ocr-state')).toHaveLength(2);
    expect(h.calls.indexOf('offscreen:ocr-state')).toBeLessThan(h.calls.indexOf('streamId'));
  });
});

describe('scan driver: WebGPU failing mid-scan', () => {
  const SWITCH = {
    videoSecond: 22.4,
    scanSecond: 3.1,
    reason: 'WebGPU failed on a frame: GPUValidationError',
    rebuildMs: 850,
  };
  const gpuCapture = {
    ocrFrames: 4,
    maxQueue: 2,
    backend: 'webgpu' as const,
    providers: 'webgpu,wasm',
    ocrFailures: 0,
  };
  const wasmCapture = {
    ...gpuCapture,
    backend: 'wasm' as const,
    providers: 'wasm',
    gpuNote: `WebGPU failed mid-scan: ${SWITCH.reason}`,
    ocrFailures: 1,
    backendSwitch: SWITCH,
  };

  it('finishes on WASM, records the switch in the line and remembers the failure on this machine', async () => {
    const h = harness((n, h) => {
      if (n === 1) {
        h.vt(15);
        return scanning({ capture: gpuCapture });
      }
      if (n === 2) {
        h.vt(40, { done: true });
        return { ...scanning({ capture: wasmCapture }), phase: 'ocr' };
      }
      return { ...scanning({ capture: wasmCapture }), phase: 'done', result: RESULT };
    });
    expect((await h.run()).cues).toHaveLength(2);
    expect(h.diag()).toContain(
      'switched from WebGPU to WASM mid-scan at video second 22.4 (3.1 s into the scan, rebuilt in 850 ms) after: WebGPU failed on a frame: GPUValidationError, OCR failures 1,',
    );
    expect(h.local.get(GPU_FAILURE_ITEM)).toEqual({
      during: 'scan',
      reason: SWITCH.reason,
      version: '0.5.0',
      at: expect.any(Number),
    });
  });

  it('WASM failing too ends the scan with the OCR error code, puts the video back and closes the capture', async () => {
    const failed = {
      ...wasmCapture,
      ocrFailures: 2,
      backendSwitch: { ...SWITCH, rebuildMs: undefined, failed: 'Error: no memory' },
    };
    const h = harness((n, h) => {
      if (n === 1) {
        h.vt(15);
        return scanning({ capture: gpuCapture });
      }
      return {
        ...scanning({ capture: failed }),
        phase: 'done',
        ocrFailed: true,
        error: 'OCR failed mid-scan: WebGPU failed and OCR could not restart on WASM: Error: no memory',
      };
    });
    const e = (await rejection(h.run())) as JobError;
    expect(e).toBeInstanceOf(JobError);
    expect(e.code).toBe('ocr-init');
    expect(afterStart(h).slice(-4)).toEqual([...CLEANUP, 'offscreen:last-ocr-image']);
    expect(h.diag()).toContain('Failed: OCR failed mid-scan: WebGPU failed and OCR could not restart on WASM');
    expect(h.diag()).toContain('WASM rebuild failed: Error: no memory');
    expect(h.diag()).toContain('OCR failures 2,');
    expect(h.local.get(GPU_FAILURE_ITEM)).toMatchObject({ during: 'scan' });
  });
});

describe('scan driver: a long OCR start-up before the capture', () => {
  const finishes = (n: number, h: Harness): ScanState => {
    if (n === 1) {
      h.vt(40, { done: true });
      return { ...scanning(), phase: 'ocr' };
    }
    return { ...scanning(), phase: 'done', result: RESULT };
  };
  /** A first-run start-up: `polls` download polls (POLL_MS each on the fake clock), then the engine, then ready. */
  const slowOcr = (polls: number): OcrInitState[] => [
    ...Array.from({ length: polls }, (_, i) => ({ phase: 'model' as const, received: i, toDownload: polls })),
    { phase: 'engine', start: { modelSource: 'network', modelBytes: 6_400_000, modelMs: 4000 } },
    { phase: 'ready', backend: 'wasm', start: { modelSource: 'network', modelBytes: 6_400_000, modelMs: 4000 } },
  ];
  const URL_A = 'https://www.youtube.com/watch?v=aaaaaaaaaaa&t=30';
  const URL_B = 'https://www.youtube.com/watch?v=bbbbbbbbbbb';
  const probeAt = (href: string, frameId = FRAME, box: PageVideoBox = BOX) => [
    { frameId: 0, result: { score: 0, info: 'top: none', href } },
    {
      frameId,
      result: { score: 5, info: `chosen video in frame ${frameId}`, box, href: 'https://player.example/embed' },
    },
  ];

  it('records when the stream ID was asked for, counted from the start of the scan', async () => {
    const h = harness(finishes, { ocr: slowOcr(4) });
    await h.run();
    // Four download polls, the engine poll: five sleeps of POLL_MS.
    expect(h.diag()).toContain(`Stream ID asked ${5 * POLL_MS} ms after the scan began.`);
    expect(h.downloads).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('a refusal after a long start-up is start-again, puts nothing to undo on the page, and keeps the engine', async () => {
    const h = harness(finishes, { ocr: slowOcr(8), streamIdFails: true });
    const e = (await rejection(h.run())) as JobError;
    expect(e).toBeInstanceOf(JobError);
    expect(e.code).toBe('start-again');
    // Rule 7: the mark comes off and the capture side is closed; the page was never driven. `stop` only closes the
    // capture: the OCR engine stays ready in the offscreen document, so the second click starts at once.
    expect(h.calls.slice(h.calls.indexOf('streamId') + 1)).toEqual(['offscreen:stop', `pageScanUnmark@${FRAME}`]);
    expect(h.calls).not.toContain(`pageStart@${FRAME}`);
    expect(h.msgs.map((m) => m.type)).not.toContain('scan-start');
    expect(h.diag()).toContain(
      `Stream ID asked ${9 * POLL_MS} ms after the scan began, refused: Cannot capture a tab with an active stream.`,
    );
  });

  it('a refusal after a quick start-up is still a capture error, recorded as refused', async () => {
    const h = harness(finishes, { streamIdFails: true });
    expect(((await rejection(h.run())) as JobError).code).toBe('capture');
    expect(h.diag()).toContain('Stream ID asked 0 ms after the scan began, refused:');
  });

  it('probes again once OCR is ready and crops from the fresh frame and box', async () => {
    const moved: PageVideoBox = { ...BOX, top: 360, height: 360, width: 640 };
    const h = harness(finishes, { ocr: slowOcr(2), probes: [probeAt(URL_A), probeAt(URL_A, 9, moved)] });
    await h.run({ ...REQ, url: URL_A });
    expect(h.calls.filter((c) => c === 'probe')).toHaveLength(2);
    expect(h.calls.indexOf('probe', 1)).toBeGreaterThan(h.calls.lastIndexOf('offscreen:ocr-state'));
    expect(h.calls).toContain('pageMark@9');
    expect(h.calls).toContain('pageStart@9');
    expect(h.calls).toContain('pageScanUnmark@9');
    const start = h.msgs.find((m) => m.type === 'scan-start') as Extract<OffscreenMsg, { type: 'scan-start' }>;
    // Region (0.1, 0.8, 0.8x0.15) of a 640x360 box at (0, 360) in a 1280x720 viewport.
    expect(start.settings.region).toEqual({ x: 5, y: 90, w: 40, h: 7.5 });
    expect(h.diag()).toContain('Crop (% of tab viewport): 5, 90, 40x7.5.');
  });

  it('a video in an iframe is cropped in tab coordinates, nested offsets included', async () => {
    // 640x360 video at (20, 10) of an iframe whose viewport sits at (100, 200) of a 1280x720 tab viewport.
    const inFrame: PageVideoBox = {
      ...BOX,
      left: 20,
      top: 10,
      width: 640,
      height: 360,
      viewWidth: 700,
      viewHeight: 400,
      isTop: false,
    };
    const h = harness(finishes, {
      probes: [probeAt(URL_A, 9, inFrame)],
      frameOffset: { x: 100, y: 200, viewWidth: 1280, viewHeight: 720, hops: 2, messaged: 1 },
    });
    await h.run({ ...REQ, url: URL_A });
    expect(h.calls).toContain('pageFrameOffset@all');
    expect(h.calls).toContain('pageFrameOffset@9');
    expect(h.calls).toContain('pageStart@9');
    const start = h.msgs.find((m) => m.type === 'scan-start') as Extract<OffscreenMsg, { type: 'scan-start' }>;
    // Region (0.1, 0.8, 0.8x0.15) of a 640x360 box at (120, 210) in a 1280x720 viewport.
    expect(start.settings.region).toEqual({ x: 14.38, y: 69.17, w: 40, h: 7.5 });
    expect(h.diag()).toContain('video in an iframe at 100, 200 of the tab viewport, 2 level(s), 1 cross-origin');
  });

  it('a video in an iframe whose place is unknown keeps the old crop and says so', async () => {
    const inFrame: PageVideoBox = { ...BOX, isTop: false };
    const h = harness(finishes, { probes: [probeAt(URL_A, 9, inFrame)], frameOffset: { error: 'no answer' } });
    await h.run({ ...REQ, url: URL_A });
    const start = h.msgs.find((m) => m.type === 'scan-start') as Extract<OffscreenMsg, { type: 'scan-start' }>;
    expect(start.settings.region).toEqual({ x: 10, y: 80, w: 80, h: 15 });
    expect(h.diag()).toContain('its place in the tab is unknown: no answer; the crop may be off');
  });

  it('the same video under another address (noise parameters) scans as usual', async () => {
    const h = harness(finishes, {
      probes: [probeAt(URL_A), probeAt('https://www.youtube.com/watch?t=99&v=aaaaaaaaaaa')],
    });
    expect((await h.run({ ...REQ, url: URL_A })).cues).toHaveLength(2);
  });

  it('a page that moved to another video meanwhile fails start-again before the page is touched', async () => {
    const h = harness(finishes, { ocr: slowOcr(8), probes: [probeAt(URL_A), probeAt(URL_B)] });
    const e = (await rejection(h.run({ ...REQ, url: URL_A }))) as JobError;
    expect(e.code).toBe('start-again');
    // The popup shows the error on the video the page moved to (lib/popup-view.ts).
    expect(e.movedTo).toBe('youtube:bbbbbbbbbbb');
    // Rule 7 on this path: no mark was put and the page never driven; the capture side is closed.
    expect(h.calls.slice(h.calls.lastIndexOf('probe') + 1)).toEqual(['offscreen:stop']);
    expect(h.calls).not.toContain('streamId');
    expect(h.diag()).toContain(
      `The page moved to another video while OCR started (${9 * POLL_MS} ms after the scan began); nothing was scanned.`,
    );
  });

  it('no video any more after the wait: no-video, and the capture side is closed', async () => {
    const h = harness(finishes, {
      probes: [probeAt(URL_A), [{ frameId: 0, result: { score: 0, info: 'none', href: URL_A } }]],
    });
    expect(((await rejection(h.run({ ...REQ, url: URL_A }))) as JobError).code).toBe('no-video');
    expect(h.calls.slice(h.calls.lastIndexOf('probe') + 1)).toEqual(['offscreen:stop']);
    expect(h.calls).not.toContain(`pageMark@${FRAME}`);
  });
});

describe('scan driver: cleanup after a service worker restart', () => {
  it('stops the page, closes the capture and takes off a mark the page scan never took over', async () => {
    const h = harness(() => scanning());
    await h.driver.cleanup(TAB);
    // The unmark comes after the stop, so it never strips the mark of a video still being driven.
    expect(h.calls).toEqual(['pageScanStop@all', 'offscreen:stop', 'pageScanUnmark@all']);
  });
});

describe('scan driver: live stream or unknown length', () => {
  // pageScan reports an infinite or unknown duration as -1.
  const LIVE = { ...BOX, duration: -1 };
  const probe = (box: PageVideoBox) => [
    { frameId: 0, result: { score: 0, info: 'top: none' } },
    { frameId: FRAME, result: { score: 5, info: 'chosen video', box } },
  ];

  it('is refused with live-video before OCR starts or the video is touched', async () => {
    const h = harness(() => scanning(), { probes: [probe(LIVE)] });
    const e = (await rejection(h.run())) as JobError;
    expect(e).toBeInstanceOf(JobError);
    expect(e.code).toBe('live-video');
    expect(h.calls).toEqual(['probe']);
  });

  it('is refused when the video turns out live at the second probe, still before the page is touched', async () => {
    const h = harness(() => scanning(), { probes: [probe(BOX), probe(LIVE)] });
    expect(((await rejection(h.run())) as JobError).code).toBe('live-video');
    expect(h.calls).not.toContain('streamId');
    expect(h.calls.some((c) => c.startsWith('pageMark') || c.startsWith('pageStart'))).toBe(false);
  });

  it('a control scan has a fixed length, so it may run on a live stream', async () => {
    const h = harness(
      (n, h) => {
        if (n === 1) {
          h.vt(30, { done: true });
          return { ...scanning(), phase: 'ocr' };
        }
        return { ...scanning(), phase: 'done', result: RESULT };
      },
      { probes: [probe(LIVE)] },
    );
    await h.run({ ...REQ, control: { seconds: 20, snapMs: 250 } });
  });
});
