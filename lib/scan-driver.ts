// Chrome side of the job's scan step (A-05): probe the page for the video, map the region onto the capture frame,
// start the OCR engine (downloading the model on the first scan), open the tab capture in the offscreen document,
// fast-forward the page to the end of the video, keep the OCR queue
// short by capping the rate (C-04), wait for OCR to drain, and write the diagnostic line.
//
// A watchdog ends a scan whose page stops reporting its clock (tab closed, reloaded or navigated away) or whose clock
// stops moving (network gone): see CLOCK_SILENCE_MS and CLOCK_STALL_MS. Every failure or stop after the capture or the
// page started puts the video back (rule 7) and closes the capture.
//
// The video carries the scan mark (`data-hardsub-scan`, which hides the translation overlay) from before the capture
// opens until the scan ends: the mark is put on just before the stream ID is asked for, and `pageScanUnmark` runs on
// every exit, so the first frames of a "Quét lại" never show the overlay and no exit leaves the overlay hidden.
//
// The stream ID is asked for only once OCR is ready, which on a first scan can be minutes after the click (model
// download, engine start-up). Whether Chrome refuses a stream ID asked for that late is unverified (docs/HANDOFF.md),
// so the line records how long after the scan began it was asked for and whether it was refused, and a refusal after a
// long start-up (SLOW_START_MS) is `start-again`: the engine stays warm in the offscreen document, so a second click
// asks at once. For the same reason the page is probed again once OCR is ready: the crop comes from the fresh box, and
// a page that moved to another video meanwhile (its address gives another episode key than the run's) fails
// `start-again` before the page is touched.
//
// Every browser call goes through ScanDriverDeps, so the driver is unit-tested with fakes and a fake clock
// (tests/unit/scan-driver.test.ts); `chromeScanDriverDeps` wires the real ones.

import { browser } from 'wxt/browser';
import { regionToCapturePercent } from './capture-region';
import { frameBoxToTop, isFrameOffset, pageFrameOffset, type FrameOffset } from './frame-offset';
import { captionsToCues } from './captions';
import { JobError, type ScanHooks, type ScanOutcome, type ScanRequest } from './job';
import { SCAN_DIAG_KEY } from './job-protocol';
import { episodeKey } from './store';
import { scanWall } from './timing';
import {
  DEFAULT_SETTINGS as OCR_DEFAULTS,
  type OcrInitState,
  type OffscreenMsg,
  type Reply,
  type LastOcrImage,
  type ScanResult,
  type ScanState,
  type VideoTimeMsg,
} from './messages';
import {
  GPU_FAILURE_ITEM,
  OCR_BACKEND_ITEM,
  describePlan,
  planBackend,
  sanitizeGpuFailure,
  sanitizeOcrBackend,
  type BackendPlan,
  type GpuFailure,
} from './ocr-backend';
import { pagePin, pageScan, pageScanCap, pageScanStop, pageScanUnmark, type PageVideoBox } from './page-scan';
import {
  SCAN_CROP_KEY,
  describeAgent,
  formatScanDiag,
  type AgentHints,
  type AgentInfo,
  type CaptureStats,
  type CropImage,
  type OcrStartInfo,
} from './scan-diag';
import { SLOW_MACHINE_NOTICE_KEY, SLOW_SCAN_POLLS, SLOW_SCAN_RATE, decidePace, scanProgress } from './scan-pace';
import { CLOUD_OCR_ITEM } from './cloud-ocr';
import { dropLogoFragments } from './watermark';

const OFFSCREEN_URL = 'offscreen.html';
/** "Scan to the end": pageScan stops at the video's duration long before this many seconds. Must be JSON-safe. */
const TO_THE_END_SECONDS = 1e7;
const POLL_MS = 500;
/**
 * While the page fast-forwards it reports its clock every 50 ms, even while the video waits for data. This long without
 * a report means the page script is gone: the tab was closed, reloaded or navigated away.
 */
export const CLOCK_SILENCE_MS = 30_000;
/**
 * This long without the clock moving forward, while the page still reports, means the video cannot play on (the
 * network is gone). The OCR pace never goes below 1x (lib/scan-pace.ts), so a paced scan still moves.
 */
export const CLOCK_STALL_MS = 60_000;
/**
 * A tab capture refused when the stream ID was asked for more than this long after the scan began is reported as
 * `start-again` (press once more, the model is ready now) rather than `capture`: the wait may be what Chrome refused.
 */
export const SLOW_START_MS = 3_000;

/** One `chrome.scripting.executeScript` call, as the driver makes them. */
export interface ScriptInjection {
  target: { tabId: number; frameIds?: number[]; allFrames?: boolean };
  world?: 'MAIN' | 'ISOLATED';
  func: (...args: any[]) => unknown;
  args?: unknown[];
}

/** What `chrome.scripting.executeScript` resolves with, per frame. */
export interface ScriptResult {
  frameId: number;
  result?: any;
}

/** Every browser call the scan driver makes, injectable like `JobDeps` in lib/job.ts. */
export interface ScanDriverDeps {
  executeScript(injection: ScriptInjection): Promise<ScriptResult[]>;
  ensureOffscreen(): Promise<void>;
  toOffscreen(msg: OffscreenMsg): Promise<Reply>;
  getMediaStreamId(tabId: number): Promise<string>;
  /** `chrome.storage.local`. */
  local: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
  /** `chrome.storage.session`. */
  session: { set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void> };
  readAgent(): Promise<AgentInfo>;
  /** The extension's version (manifest), to tell whether a remembered WebGPU failure is from this version. */
  version?(): string;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

async function ensureOffscreen(): Promise<void> {
  const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as any] });
  if (contexts.length > 0) return;
  await browser.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA' as any],
    justification: 'Hold the tab capture stream to read hard-coded subtitles with OCR.',
  });
}

function toOffscreen(msg: OffscreenMsg): Promise<Reply> {
  return browser.runtime.sendMessage(msg) as Promise<Reply>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Snap breakdown and OCR backlog (B-02) for the diagnostic line. */
function snapNote(res: ScanResult): string {
  const perSecond = res.videoSeconds > 0 ? (res.frames / res.videoSeconds).toFixed(1) : '0';
  return `Snaps: ${perSecond} per video second, ${res.snapsByChange} on change, ${res.snapsByCadence} on cadence, ${res.cadenceSkipped} cadence stretches skipped for a long OCR queue, ${res.changeThrottled ?? 0} change stretches put off for a long OCR queue (${res.changeThrottledTicks ?? 0} ticks); OCR queue at end of playback ${res.queueAtEnd} frames (about ${res.backlogAtEnd} s).${res.cloudNote ? ` ${res.cloudNote}` : ''}`;
}

/**
 * True the first time this machine is seen scanning with OCR on WASM (no WebGPU), so the user is told once that it
 * scans slowly (C-04). Records that it was told. Never throws.
 */
async function firstSlowScan(deps: ScanDriverDeps): Promise<boolean> {
  try {
    const got = await deps.local.get(SLOW_MACHINE_NOTICE_KEY);
    if (got[SLOW_MACHINE_NOTICE_KEY]) return false;
    await deps.local.set({ [SLOW_MACHINE_NOTICE_KEY]: deps.now() });
    return true;
  } catch {
    return false;
  }
}

/** OS and browser of this machine, from `navigator.userAgentData` where the browser has it (C-02). Never throws. */
async function readAgent(): Promise<AgentInfo> {
  type UaData = {
    brands?: AgentHints['brands'];
    platform?: string;
    getHighEntropyValues?(hints: string[]): Promise<Pick<AgentHints, 'platformVersion' | 'fullVersionList'>>;
  };
  const nav = (globalThis as { navigator?: { userAgent?: string; userAgentData?: UaData } }).navigator;
  const uad = nav?.userAgentData;
  let hints: AgentHints | undefined;
  if (uad) {
    hints = { brands: uad.brands, platform: uad.platform };
    try {
      const high = await uad.getHighEntropyValues?.(['platformVersion', 'fullVersionList']);
      hints = { ...hints, platformVersion: high?.platformVersion, fullVersionList: high?.fullVersionList };
    } catch {
      // Low-entropy hints and the user agent string are enough.
    }
  }
  return describeAgent(hints, nav?.userAgent);
}

/** Keeps the image OCR read last for the popup's "save the crop" button. Local only (rule 4). Best effort. */
async function keepLastOcrImage(deps: ScanDriverDeps): Promise<void> {
  const r = await deps.toOffscreen({ to: 'offscreen', type: 'last-ocr-image' });
  const img = r.ok ? (r.data as LastOcrImage | null) : null;
  if (!img) return;
  const item: CropImage = { ...img, at: deps.now() };
  await deps.session.set({ [SCAN_CROP_KEY]: item });
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * What OCR may run on for this scan: the user's "Đọc chữ bằng" setting, and WebGPU skipped when it failed on this
 * machine with this extension version (lib/ocr-backend.ts). Never throws: unreadable storage means the defaults.
 */
async function readBackendPlan(deps: ScanDriverDeps): Promise<BackendPlan> {
  const read = async (key: string) => (await deps.local.get(key).catch((): Record<string, unknown> => ({})))[key];
  const choice = sanitizeOcrBackend(await read(OCR_BACKEND_ITEM));
  const failure = sanitizeGpuFailure(await read(GPU_FAILURE_ITEM));
  return planBackend(choice, failure, deps.version?.() ?? '');
}

/** Remembers that WebGPU failed on this machine, so later scans skip it until the version changes. Never throws. */
async function rememberGpuFailure(deps: ScanDriverDeps, during: GpuFailure['during'], reason: string): Promise<void> {
  const failure: GpuFailure = { during, reason: reason.slice(0, 300), version: deps.version?.() ?? '', at: deps.now() };
  await deps.local.set({ [GPU_FAILURE_ITEM]: failure }).catch(() => {});
}

/** The job error for an OCR engine that could not start: no model files, or onnxruntime failed. */
function ocrStartError(failure: string | undefined, message: string): JobError {
  return new JobError(failure === 'download' || failure === 'ocr-download' ? 'ocr-model' : 'ocr-init', message);
}

/** Model download progress as the job carries it: a fraction in whole percent, so the popup is not flooded. */
export function modelDownloadFraction(st: Pick<OcrInitState, 'received' | 'toDownload'>): number | undefined {
  if (!st.toDownload || st.toDownload <= 0) return undefined;
  return Math.min(1, Math.floor(((st.received ?? 0) / st.toDownload) * 100) / 100);
}

/** The episode key of `url` (lib/store.ts), or undefined for an unusable URL. */
function keyOf(url: string): string | undefined {
  try {
    return episodeKey(url);
  } catch {
    return undefined;
  }
}

/** True when `a` and `b` give the same episode key (lib/store.ts). An unusable URL never matches. */
function sameEpisode(a: string, b: string): boolean {
  const k = keyOf(a);
  return k !== undefined && k === keyOf(b);
}

/** The watchdog's verdict: the page stopped reporting its clock, or the clock stopped moving. */
class StalledError extends Error {}

export interface ScanDriver {
  scan(req: ScanRequest, hooks: ScanHooks): Promise<ScanOutcome>;
  /** Stop any page scan in the tab and close the capture. Best effort. */
  cleanup(tabId: number): Promise<void>;
  /**
   * Feed the video clock messages the page sends to the background. With `from` (the sender's tab and frame), only a
   * message from the tab and frame a running scan drives is taken. Returns whether a running scan took it: the
   * background forwards only those to the offscreen document.
   */
  onVideoTime(msg: VideoTimeMsg, from?: { tabId?: number; frameId?: number }): boolean;
  /**
   * The tab closed or was replaced (`tabs.onRemoved`, `tabs.onReplaced`). A scan still fast-forwarding there fails
   * with `scan-stalled` at its next poll; one already reading its last frames finishes, since it no longer needs the
   * page.
   */
  tabGone(tabId: number): void;
}

/** The real browser calls. */
export function chromeScanDriverDeps(): ScanDriverDeps {
  return {
    executeScript: (injection) => browser.scripting.executeScript(injection as any) as Promise<ScriptResult[]>,
    ensureOffscreen,
    toOffscreen,
    getMediaStreamId: (tabId) => browser.tabCapture.getMediaStreamId({ targetTabId: tabId }),
    local: {
      get: (key) => browser.storage.local.get(key),
      set: (items) => browser.storage.local.set(items),
    },
    session: {
      set: (items) => browser.storage.session.set(items),
      remove: (key) => browser.storage.session.remove(key),
    },
    readAgent,
    version: () => browser.runtime.getManifest().version,
    now: () => Date.now(),
    sleep,
  };
}

export function createScanDriver(deps: ScanDriverDeps = chromeScanDriverDeps()): ScanDriver {
  /** The clock listener of each running scan, with the tab and frame whose page script reports to it. */
  const clockListeners = new Map<(m: VideoTimeMsg) => void, { tabId: number; frameId: number }>();
  /** Tabs of the scans running now, with a flag set when the tab goes away. */
  const running = new Set<{ tabId: number; gone: boolean }>();

  /** Where frame `frameId`'s viewport sits in the tab's (lib/frame-offset.ts), or why that is unknown. */
  async function measureFrameOffset(tabId: number, frameId: number): Promise<FrameOffset | { error: string }> {
    try {
      await deps.executeScript({ target: { tabId, allFrames: true }, func: pageFrameOffset, args: [false] });
      const res = await deps.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: pageFrameOffset,
        args: [true],
      });
      const r = res[0]?.result as FrameOffset | { error?: unknown } | null | undefined;
      if (isFrameOffset(r)) return r;
      return { error: r && typeof r.error === 'string' ? r.error : 'no answer from the frame' };
    } catch (e) {
      return { error: errText(e) };
    }
  }

  async function stopPage(tabId: number, frameIds?: number[]): Promise<void> {
    await deps
      .executeScript({ target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true }, func: pageScanStop })
      .catch(() => {});
  }

  async function stopOffscreen(): Promise<void> {
    await deps.toOffscreen({ to: 'offscreen', type: 'stop' }).catch(() => {});
  }

  async function cleanup(tabId: number): Promise<void> {
    await stopPage(tabId);
    await stopOffscreen();
    // A restart between the scan mark and the page scan leaves the mark with no `__hardsubScan` to take it off, and the
    // overlay hidden until a reload. After the stop, so it never strips the mark of a video still being driven.
    await deps.executeScript({ target: { tabId, allFrames: true }, func: pageScanUnmark }).catch(() => {});
  }

  async function scan(req: ScanRequest, { signal, onProgress }: ScanHooks): Promise<ScanOutcome> {
    signal.throwIfAborted();
    const scanBegan = deps.now();
    const { tabId, region, control } = req;
    // A control scan (B-01) plays at 1x for a set stretch and snaps on a fixed beat; a normal scan runs to the end.
    const rate = control ? 1 : req.rate;
    const seconds = control ? control.seconds : TO_THE_END_SECONDS;
    // Pieces of the diagnostic line (rule 6), joined in `finally` so failed scans are recorded too.
    let diag = '';
    const modeNote = control ? `Control scan: 1x for ${control.seconds} s, snap every ${control.snapMs} ms. ` : '';
    let cropNote = '';
    let pinNote = '';
    let resultNote = '';
    let pageNote = '';
    /** When the stream ID was asked for, counted from the start of the scan, and whether it was refused. */
    let streamNote = '';
    // Capture, OCR and machine facts (C-02): kept from every poll so a stopped or failed scan still has them.
    let capture: CaptureStats | undefined;
    // How the OCR engine started (model source, timings, failure), for the same line.
    let ocrStart: OcrStartInfo | undefined;
    /** What OCR was asked to run on, and why (setting, remembered WebGPU failure). */
    let plan: BackendPlan | undefined;
    let captureOpened = false;
    const agent = deps.readAgent();
    // The previous scan's crop image must not pass for this one's.
    await deps.session.remove(SCAN_CROP_KEY).catch(() => {});
    let holes: Array<[number, number]> = [];
    let pageMoved = false;
    let frameId: number | undefined;
    let box: PageVideoBox | undefined;
    // What has to be undone when the scan fails or is stopped (rule 7): the offscreen capture once the document was
    // asked to open it, the page once it was told to fast-forward.
    let offscreenTouched = false;
    let pageStarted = false;
    /** The scan mark was put on the video before the capture (see the top of this file). */
    let marked = false;
    let lastT: number | undefined;
    /** Latest real rate the page reported (video seconds per wall second). */
    let lastRate: number | undefined;
    // Watchdog (see CLOCK_SILENCE_MS, CLOCK_STALL_MS): when the page last reported, and when its clock last moved on.
    let lastReportAt = 0;
    let lastAdvanceAt = 0;
    let furthestT = -Infinity;
    /** The page said it is done (end of video, moved, or stopped): no more clock reports are due. */
    let pageDone = false;
    const onClock = (m: VideoTimeMsg) => {
      const at = deps.now();
      lastReportAt = at;
      // The page reports only once its video has moved, so its first report counts as moving forward too.
      if (m.t > furthestT) {
        lastAdvanceAt = at;
        furthestT = m.t;
      }
      lastT = m.t;
      lastRate = m.rate;
      if (m.note) pageNote = m.note;
      if (m.done) pageDone = true;
      if (m.done && m.holes) holes = m.holes;
      if (m.done && m.moved) pageMoved = true;
    };
    const self = { tabId, gone: false };
    running.add(self);
    // OCR pace (C-04): the cap handed to the page, and what it did, for the diagnostic line.
    let cap = rate;
    let capChanges = 0;
    let lowestCap = rate;
    let longestBacklog = 0;
    /** Pace polls while the region changed faster than OCR reads, and in all (C-04). */
    let outpacePolls = 0;
    let pacePolls = 0;
    let paceNote = '';

    /**
     * A scan to the end of a video with no known length (live stream, or a duration the player reports as infinite or
     * unknown: `pageScan` sends -1) would never finish, and a stop drops everything read. Refused before OCR starts and
     * before the video is touched. A control scan has a fixed length, so it may run.
     */
    const refuseUnknownLength = (b: PageVideoBox) => {
      if (control || b.duration > 0) return;
      diag += ' The video has no known length (live stream?); nothing was scanned.';
      throw new JobError('live-video', 'The video has no known duration (live stream?)');
    };

    try {
      /**
       * Steps 1 and 2: ask every frame which one has a video under the region (region laid on each candidate's own
       * box), then map the region onto the capture frame as percent of the tab viewport; the offscreen document maps
       * it into the stream through the rectangle the tab content occupies there (C-03). Inside an iframe the box is
       * first moved into the tab's viewport (lib/frame-offset.ts); when that fails the crop may be off, which the
       * diagnostic line says. Also says the address of the top frame, as the page reports it. Touches no video.
       */
      const aim = async () => {
        const probes = await deps.executeScript({
          target: { tabId, allFrames: true },
          func: pageScan,
          args: [rate, seconds, 0.5, 0.5, false, region],
        });
        const best = probes
          .filter((p) => (p.result?.score ?? 0) > 0)
          .sort((a, b) => b.result!.score - a.result!.score)[0];
        const href = probes.find((p) => p.frameId === 0)?.result?.href as string | undefined;
        if (!best?.result?.box) {
          diag = `No visible video on the page (${probes.map((p) => p.result?.info ?? 'unreadable').join(' | ')}).`;
          return { href };
        }
        let found = best.result.box as PageVideoBox;
        let view = { width: found.viewWidth, height: found.viewHeight };
        let frameNote = '';
        if (!found.isTop) {
          // The box is in the iframe's viewport: move it into the tab's (lib/frame-offset.ts). Every frame gets the
          // answerer first, then the video's frame measures; a failure keeps the iframe's box and says so.
          const off = await measureFrameOffset(tabId, best.frameId);
          if (isFrameOffset(off)) {
            found = { ...frameBoxToTop(found, off), viewWidth: off.viewWidth, viewHeight: off.viewHeight };
            view = { width: off.viewWidth, height: off.viewHeight };
            frameNote = ` (video in an iframe at ${Math.round(off.x)}, ${Math.round(off.y)} of the tab viewport, ${off.hops} level(s), ${off.messaged} cross-origin)`;
          } else {
            frameNote = ` (video in an iframe, its place in the tab is unknown: ${off.error}; the crop may be off)`;
          }
        }
        const c = regionToCapturePercent(region, found, view);
        diag = best.result.info;
        cropNote = c ? ` Crop (% of tab viewport): ${c.x}, ${c.y}, ${c.w}x${c.h}${frameNote}.` : '';
        return { href, frameId: best.frameId, box: found, viewport: view, crop: c };
      };
      const first = await aim();
      box = first.box;
      if (!first.box) throw new JobError('no-video', 'No visible video under the subtitle region');
      if (!first.crop) throw new JobError('region-off-screen', 'The subtitle region is outside the visible page');
      refuseUnknownLength(first.box);
      signal.throwIfAborted();

      // Step 3: start the OCR engine before the capture. On the first scan this downloads the model (about 6 MB),
      // which can take a while on a slow network: the popup shows it, and a failure there is reported as such, not as
      // a capture failure. The page has not been touched yet.
      await deps.ensureOffscreen();
      offscreenTouched = true;
      await deps.toOffscreen({ to: 'offscreen', type: 'stop' });
      plan = await readBackendPlan(deps);
      const ask = plan.ask;
      let ocr = await deps.toOffscreen({ to: 'offscreen', type: 'ocr-init', backend: ask });
      /** The popup was told about a download: it is told once the download is over too, while the engine starts. */
      let downloadShown = false;
      for (;;) {
        if (!ocr.ok) throw new JobError('capture', `Offscreen document did not answer the OCR start: ${ocr.error}`);
        const st = ocr.data as OcrInitState | null;
        ocrStart = st?.start ?? ocrStart;
        // A ready engine built for the other choice is about to be replaced: poll on until the one asked for is ready.
        const readyForAsk = st?.phase === 'ready' && (st.asked === undefined || st.asked === ask);
        if (readyForAsk) {
          if (st.gpuFailed && ask === 'auto') await rememberGpuFailure(deps, 'start', st.gpuFailed);
          break;
        }
        if (!st || st.phase === 'failed' || st.phase === 'idle') {
          const why = st?.error ?? `unexpected OCR start state ${st ? st.phase : 'null'}`;
          ocrStart = { ...ocrStart, failed: why };
          throw ocrStartError(st?.failure, `OCR could not start: ${why}`);
        }
        const fraction = modelDownloadFraction(st);
        if (st.phase === 'model' && fraction !== undefined) {
          downloadShown = true;
          onProgress(0, { modelDownload: fraction });
        } else if (st.phase === 'engine' && downloadShown) {
          // The whole model is in: the popup says the engine is starting rather than "100%" (lib/popup-view.ts).
          onProgress(0, { modelDownload: 1 });
        }
        await deps.sleep(POLL_MS, signal);
        ocr = await deps.toOffscreen({ to: 'offscreen', type: 'ocr-state' });
      }
      signal.throwIfAborted();

      // Step 3b: the wait for OCR may have been long. Probe again, so the crop comes from the video's box and frame as
      // they are now, and make sure the page still shows the video the run was started on: a page that moved on (an
      // autoplay during the first-run download, say) would otherwise be scanned and saved under the old video's key.
      // The page has still not been touched.
      const ocrWaitMs = deps.now() - scanBegan;
      const aimed = await aim();
      box = aimed.box;
      if (req.url && aimed.href && !sameEpisode(aimed.href, req.url)) {
        diag = `The page moved to another video while OCR started (${ocrWaitMs} ms after the scan began); nothing was scanned. ${diag}`;
        throw new JobError(
          'start-again',
          'The page moved to another video while OCR started',
          undefined,
          keyOf(aimed.href),
        );
      }
      if (!aimed.box || aimed.frameId === undefined)
        throw new JobError('no-video', 'No visible video under the subtitle region');
      if (!aimed.crop) throw new JobError('region-off-screen', 'The subtitle region is outside the visible page');
      refuseUnknownLength(aimed.box);
      const { crop, viewport } = aimed;
      const fid = aimed.frameId;
      frameId = fid;
      const video: PageVideoBox = aimed.box;
      signal.throwIfAborted();

      // Step 4: mark the video before the capture opens, so the translation overlay (lib/overlay.ts) hides before the
      // first frame is recorded. Best effort: a page that refuses it scans as before, with a note in the line.
      marked = true;
      const markRes = await deps
        .executeScript({
          target: { tabId, frameIds: [fid] },
          func: pageScan,
          args: [rate, seconds, 0.5, 0.5, false, region, true],
        })
        .catch((e): ScriptResult[] => [{ frameId: fid, result: { error: errText(e) } }]);
      const markError = (markRes[0]?.result as { error?: string } | undefined)?.error;
      if (markError) cropNote += ` Scan mark before capture failed: ${markError}.`;
      signal.throwIfAborted();

      // Step 5: open the capture. The stream ID is single use and expires within seconds: hand it over at once.
      // Asked for only now, after OCR start-up: how long after the scan began goes in the line (see the top of this file).
      let streamId: string;
      const askedAfter = deps.now() - scanBegan;
      streamNote = ` Stream ID asked ${askedAfter} ms after the scan began`;
      try {
        streamId = await deps.getMediaStreamId(tabId);
        streamNote += '.';
      } catch (e) {
        streamNote += `, refused: ${errText(e)}.`;
        // After a long start-up the wait may be what Chrome refused. The engine stays ready in the offscreen document
        // (only the capture side is stopped below), so a second click asks for the stream ID at once.
        if (askedAfter > SLOW_START_MS)
          throw new JobError('start-again', `Tab capture refused ${askedAfter} ms after the scan began: ${errText(e)}`);
        throw new JobError('capture', `Tab capture refused: ${errText(e)}`);
      }
      const cloudOcr =
        !control &&
        (await deps.local.get(CLOUD_OCR_ITEM).catch((): Record<string, unknown> => ({})))[CLOUD_OCR_ITEM] === true;
      const started = await deps.toOffscreen({
        to: 'offscreen',
        type: 'scan-start',
        streamId,
        settings: control
          ? { ...OCR_DEFAULTS, region: crop, viewport, snapEveryMs: control.snapMs, ocrBackend: ask }
          : { ...OCR_DEFAULTS, region: crop, viewport, ocrBackend: ask, ...(cloudOcr ? { cloudOcr } : {}) },
      });
      captureOpened = started.ok;
      if (!started.ok) {
        // The engine was ready a moment ago, so this is rare (the offscreen document restarted, say).
        if (started.code === 'ocr-download' || started.code === 'ocr-engine')
          throw ocrStartError(started.code, `OCR could not start: ${started.error}`);
        throw new JobError('capture', `Offscreen scan did not start: ${started.error}`);
      }

      // Step 6: fast-forward the video in that frame, then pin its rate in the page's own world.
      clockListeners.set(onClock, { tabId, frameId: fid });
      pageStarted = true;
      const runRes = await deps.executeScript({
        target: { tabId, frameIds: [fid] },
        func: pageScan,
        args: [rate, seconds, 0.5, 0.5, true, region],
      });
      diag = runRes[0]?.result?.info ?? diag;
      const pin = await deps
        .executeScript({ target: { tabId, frameIds: [fid] }, world: 'MAIN', func: pagePin, args: [rate] })
        .catch((e): ScriptResult[] => [{ frameId: fid, result: `pin failed: ${errText(e)}` }]);
      pinNote = ` Rate pin: ${pin[0]?.result}.`;

      // Step 7: wait for the page to reach the end and OCR to drain. Meanwhile cap the rate while the OCR queue is
      // long (C-04), and report progress that counts the OCR work left.
      const playStart = deps.now();
      // The watchdog counts from here: the page starts reporting once its video moves.
      lastReportAt = Math.max(lastReportAt, playStart);
      lastAdvanceAt = Math.max(lastAdvanceAt, playStart);
      const endAt = Math.min(video.duration > 0 ? video.duration - 0.2 : Infinity, video.currentTime + seconds);
      let progress = 0;
      let slowMachine = false;
      let slowChecked = false;
      let slowPolls = 0;
      let st: ScanState | undefined;
      for (;;) {
        await deps.sleep(POLL_MS, signal);
        const r = await deps.toOffscreen({ to: 'offscreen', type: 'scan-state' });
        if (!r.ok) throw new JobError('scan', `Offscreen state unavailable: ${r.error}`);
        st = r.data as ScanState;
        capture = st.capture ?? capture;
        if (st.phase === 'done') break;
        const playing = st.phase === 'scanning';
        // The page is due to report only while it fast-forwards. Once it said done, or once seeking has ended and
        // OCR reads the last frames, the page is no longer needed.
        if (playing && !pageDone) {
          const now = deps.now();
          if (self.gone) throw new StalledError('the scanning tab was closed');
          if (now - lastReportAt > CLOCK_SILENCE_MS)
            throw new StalledError(
              `the page sent no video clock for ${Math.round((now - lastReportAt) / 1000)} s (tab closed, reloaded or navigated away)`,
            );
          if (now - lastAdvanceAt > CLOCK_STALL_MS)
            throw new StalledError(
              `the video clock stayed at second ${lastT?.toFixed(1) ?? '?'} for ${Math.round((now - lastAdvanceAt) / 1000)} s (video stuck, network gone?)`,
            );
        }
        const backlog = st.backlog ?? 0;
        longestBacklog = Math.max(longestBacklog, backlog);
        // The machine is slow when OCR runs on WASM, or when the pace has held the rate at SLOW_SCAN_RATE or less for
        // SLOW_SCAN_POLLS polls (WebGPU on a weak GPU). Told once per machine, never in a cloud OCR scan.
        slowPolls = playing && !control && cap <= SLOW_SCAN_RATE ? slowPolls + 1 : 0;
        if (
          !slowChecked &&
          !cloudOcr &&
          capture?.backend &&
          (capture.backend === 'wasm' || slowPolls >= SLOW_SCAN_POLLS)
        ) {
          slowChecked = true;
          slowMachine = await firstSlowScan(deps);
        }
        // A control scan (B-01) must keep its fixed 1x, so it is never paced.
        if (playing && !control) {
          const d = decidePace({
            requestedRate: rate,
            cap,
            backlog,
            ocrMs: st.ocrMs,
            framesPerVideoSecond: st.framesPerVideoSecond,
            changesOutpaceOcr: st.changesOutpaceOcr,
          });
          pacePolls++;
          if (st.changesOutpaceOcr) outpacePolls++;
          if (d.cap !== cap) {
            cap = d.cap;
            capChanges++;
            lowestCap = Math.min(lowestCap, cap);
            await deps
              .executeScript({ target: { tabId, frameIds: [fid] }, func: pageScanCap, args: [cap] })
              .catch(() => {});
          }
        }
        const videoLeft = playing ? endAt - (lastT ?? video.currentTime) : 0;
        // A video of unknown length is scanned for TO_THE_END_SECONDS, so its bar barely moves until playback is done.
        if (Number.isFinite(videoLeft)) {
          const p = scanProgress({
            elapsed: (deps.now() - playStart) / 1000,
            videoLeft,
            rate: lastRate ?? cap,
            backlog,
          });
          progress = Math.max(progress, p);
        }
        // Once the video has finished seeking, say how many frames OCR still has to read.
        const ocrLeft = playing ? undefined : Math.max(1, st.queued);
        onProgress(progress, {
          ...(ocrLeft !== undefined ? { ocrLeft } : {}),
          ...(slowMachine ? { slowMachine } : {}),
        });
      }
      const res = st.result;
      if (res) {
        pageNote ||= res.pageNote ?? '';
        resultNote = ` Result: ${res.captions.length} lines in ${res.videoSeconds} s of video, real ${res.measuredRate}x, ${res.frames} OCR frames, playback ${res.scanWallSeconds} s, OCR done at ${res.ocrWallSeconds} s. ${snapNote(res)}`;
      }
      // OCR failed for good mid-scan (WebGPU, then WASM): an OCR error, with the full cleanup below.
      if (st.ocrFailed) throw new JobError('ocr-init', st.error ?? 'OCR failed mid-scan');
      if (st.error || !res) throw new JobError('scan', st.error ?? 'The scan ended without a result');
      return {
        cues: captionsToCues(dropLogoFragments(res.captions, res.logos ?? [])),
        videoSeconds: res.videoSeconds,
        scanRate: res.measuredRate,
        holes,
        wall: scanWall(res.scanWallSeconds, res.ocrWallSeconds),
        videoSpan:
          res.videoStart !== undefined && res.videoEnd !== undefined ? [res.videoStart, res.videoEnd] : undefined,
        frames: res.frames,
        logos: res.logos,
        ...(pageMoved ? { pageMoved } : {}),
        ...(video.duration > 0 ? { duration: video.duration } : {}),
      };
    } catch (e) {
      let err: unknown;
      if (signal.aborted) {
        resultNote += ' The user pressed stop.';
        err = signal.reason;
      } else if (e instanceof StalledError) {
        // The cues read so far are dropped: after the page went away the offscreen document stamped frames with a
        // made-up clock, and a partial scan saved as the episode would pass for a whole one.
        resultNote += ` Stopped by the scan watchdog: ${e.message}; the lines read so far were dropped.`;
        err = new JobError('scan-stalled', `Scan stopped: ${e.message}`);
      } else if (self.gone) {
        resultNote += ' Stopped: the scanning tab was closed; the lines read so far were dropped.';
        err = new JobError('scan-stalled', `Scan stopped: the scanning tab was closed (${errText(e)})`);
      } else if (e instanceof JobError) {
        if (e.code === 'scan' || (e.code === 'ocr-init' && captureOpened)) resultNote += ` Failed: ${e.message}.`;
        err = e;
      } else {
        resultNote += ` Failed: ${errText(e)}.`;
        err = new JobError('scan', `Scan failed: ${errText(e)}`);
      }
      // Put the video back exactly (position, rate, mute, unpin) and release the capture, on every path (rule 7).
      if (pageStarted && frameId !== undefined) await stopPage(tabId, [frameId]);
      if (offscreenTouched) await stopOffscreen();
      throw err;
    } finally {
      running.delete(self);
      clockListeners.delete(onClock);
      if (lastT !== undefined && !pageNote) pageNote = `last video clock: second ${lastT.toFixed(1)}`;
      if (!control && box)
        paceNote = ` OCR pace: rate capped ${capChanges} time${capChanges === 1 ? '' : 's'}${lowestCap < rate ? `, lowest ${lowestCap}x` : ''}, longest OCR backlog at a poll ${longestBacklog.toFixed(1)} s, region changing faster than OCR on ${outpacePolls}/${pacePolls} polls.`;
      // WebGPU failed mid-scan: later scans on this machine skip it until the version changes (lib/ocr-backend.ts).
      if (capture?.backendSwitch && plan?.ask === 'auto')
        await rememberGpuFailure(deps, 'scan', capture.backendSwitch.reason);
      const envNote = formatScanDiag({
        capture,
        ocrStart,
        ocrPlan: plan && describePlan(plan),
        viewport: box ? { width: box.viewWidth, height: box.viewHeight } : undefined,
        dpr: box?.dpr,
        agent: await agent.catch(() => undefined),
      });
      // Take the scan mark off on every exit (success, stop, error, watchdog): after `pageScanStop`, so it never strips
      // the mark of a video still being driven.
      if (marked && frameId !== undefined)
        await deps.executeScript({ target: { tabId, frameIds: [frameId] }, func: pageScanUnmark }).catch(() => {});
      if (captureOpened) await keepLastOcrImage(deps).catch(() => {});
      const line = `${modeNote}${diag}${cropNote}${streamNote}${pinNote}${resultNote}${paceNote}${envNote}${pageNote ? ` Video page: ${pageNote}` : ''}`;
      await deps.local.set({ [SCAN_DIAG_KEY]: line }).catch(() => {});
    }
  }

  return {
    scan,
    cleanup,
    onVideoTime: (m, from) => {
      let taken = false;
      for (const [l, src] of clockListeners) {
        if (from && (from.tabId !== src.tabId || (from.frameId ?? 0) !== src.frameId)) continue;
        l(m);
        taken = true;
      }
      return taken;
    },
    tabGone: (tabId) => {
      for (const r of running) if (r.tabId === tabId) r.gone = true;
    },
  };
}
