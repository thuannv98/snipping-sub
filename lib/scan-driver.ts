// Chrome side of the job's scan step (A-05): probe the page for the video, map the region onto the capture frame,
// open the tab capture in the offscreen document, fast-forward the page to the end of the video, wait for OCR to
// drain, and write the diagnostic line. Not unit-tested (needs chrome); the pure parts live in lib/capture-region.ts,
// lib/scan-diag.ts and lib/job.ts.

import { browser } from 'wxt/browser';
import { regionToCapturePercent } from './capture-region';
import { captionsToCues } from './captions';
import { JobError, type ScanHooks, type ScanOutcome, type ScanRequest } from './job';
import { SCAN_DIAG_KEY } from './job-protocol';
import { scanWall } from './timing';
import {
  DEFAULT_SETTINGS as OCR_DEFAULTS,
  type OffscreenMsg,
  type Reply,
  type LastOcrImage,
  type ScanResult,
  type ScanState,
  type VideoTimeMsg,
} from './messages';
import { pagePin, pageScan, pageScanStop, type PageVideoBox } from './page-scan';
import {
  SCAN_CROP_KEY,
  describeAgent,
  formatScanDiag,
  type AgentHints,
  type AgentInfo,
  type CaptureStats,
  type CropImage,
} from './scan-diag';
import { dropLogoFragments } from './watermark';

const OFFSCREEN_URL = 'offscreen.html';
/** "Scan to the end": pageScan stops at the video's duration long before this many seconds. Must be JSON-safe. */
const TO_THE_END_SECONDS = 1e7;
const POLL_MS = 500;
/** Share of the scanning progress bar given to fast-forwarding; the rest covers the OCR queue draining. */
const PLAYBACK_SHARE = 0.95;

export async function ensureOffscreen(): Promise<void> {
  const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as any] });
  if (contexts.length > 0) return;
  await browser.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA' as any],
    justification: 'Hold the tab capture stream to read hard-coded subtitles with OCR.',
  });
}

export function toOffscreen(msg: OffscreenMsg): Promise<Reply> {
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
  return `Snaps: ${perSecond} per video second, ${res.snapsByChange} on change, ${res.snapsByCadence} on cadence, ${res.cadenceSkipped} cadence stretches skipped for a long OCR queue; OCR queue at end of playback ${res.queueAtEnd} frames (about ${res.backlogAtEnd} s).`;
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
async function keepLastOcrImage(): Promise<void> {
  const r = await toOffscreen({ to: 'offscreen', type: 'last-ocr-image' });
  const img = r.ok ? (r.data as LastOcrImage | null) : null;
  if (!img) return;
  const item: CropImage = { ...img, at: Date.now() };
  await browser.storage.session.set({ [SCAN_CROP_KEY]: item });
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ScanDriver {
  scan(req: ScanRequest, hooks: ScanHooks): Promise<ScanOutcome>;
  /** Stop any page scan in the tab and close the capture. Best effort. */
  cleanup(tabId: number): Promise<void>;
  /** Feed the video clock messages the page sends to the background. */
  onVideoTime(msg: VideoTimeMsg): void;
}

export function createScanDriver(): ScanDriver {
  const clockListeners = new Set<(m: VideoTimeMsg) => void>();

  async function stopPage(tabId: number, frameIds?: number[]): Promise<void> {
    await browser.scripting
      .executeScript({ target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true }, func: pageScanStop })
      .catch(() => {});
  }

  async function cleanup(tabId: number): Promise<void> {
    await stopPage(tabId);
    await toOffscreen({ to: 'offscreen', type: 'stop' }).catch(() => {});
  }

  async function scan(req: ScanRequest, { signal, onProgress }: ScanHooks): Promise<ScanOutcome> {
    signal.throwIfAborted();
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
    // Capture, OCR and machine facts (C-02): kept from every poll so a stopped or failed scan still has them.
    let capture: CaptureStats | undefined;
    let captureOpened = false;
    const agent = readAgent();
    // The previous scan's crop image must not pass for this one's.
    await browser.storage.session.remove(SCAN_CROP_KEY).catch(() => {});
    let holes: Array<[number, number]> = [];
    let pageMoved = false;
    let frameId: number | undefined;
    let box: PageVideoBox | undefined;
    let lastT: number | undefined;
    const onClock = (m: VideoTimeMsg) => {
      lastT = m.t;
      if (m.note) pageNote = m.note;
      if (m.done && m.holes) holes = m.holes;
      if (m.done && m.moved) pageMoved = true;
      if (!box) return;
      const end = Math.min(box.duration > 0 ? box.duration - 0.2 : NaN, box.currentTime + seconds);
      const span = end - box.currentTime;
      if (span > 0) onProgress(Math.min(1, Math.max(0, (m.t - box.currentTime) / span)) * PLAYBACK_SHARE);
    };

    try {
      // Step 1: ask every frame which one has a video under the region (region laid on each candidate's own box).
      const probes = await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: pageScan,
        args: [rate, seconds, 0.5, 0.5, false, region],
      });
      const best = probes
        .filter((p) => (p.result?.score ?? 0) > 0)
        .sort((a, b) => b.result!.score - a.result!.score)[0];
      if (!best?.result?.box) {
        diag = `No visible video on the page (${probes.map((p) => p.result?.info ?? 'unreadable').join(' | ')}).`;
        throw new JobError('no-video', 'No visible video under the subtitle region');
      }
      frameId = best.frameId;
      box = best.result.box;
      diag = best.result.info;

      // Step 2: the region as percent of the capture frame. Inside an iframe the box is relative to the iframe, so
      // the crop would be off; flagged in the diagnostic line.
      const crop = regionToCapturePercent(region, box, { width: box.viewWidth, height: box.viewHeight });
      if (!crop) throw new JobError('region-off-screen', 'The subtitle region is outside the visible page');
      cropNote = ` Crop (% of capture frame): ${crop.x}, ${crop.y}, ${crop.w}x${crop.h}${box.isTop ? '' : ' (video in an iframe: the crop may be off)'}.`;
      signal.throwIfAborted();

      // Step 3: open the capture. The stream ID is single use and expires within seconds: hand it over at once.
      await ensureOffscreen();
      await toOffscreen({ to: 'offscreen', type: 'stop' });
      let streamId: string;
      try {
        streamId = await browser.tabCapture.getMediaStreamId({ targetTabId: tabId });
      } catch (e) {
        throw new JobError('capture', `Tab capture refused: ${errText(e)}`);
      }
      const started = await toOffscreen({
        to: 'offscreen',
        type: 'scan-start',
        streamId,
        settings: control
          ? { ...OCR_DEFAULTS, region: crop, snapEveryMs: control.snapMs }
          : { ...OCR_DEFAULTS, region: crop },
      });
      captureOpened = started.ok;
      if (!started.ok) {
        await toOffscreen({ to: 'offscreen', type: 'stop' }).catch(() => {});
        throw new JobError('capture', `Offscreen scan did not start: ${started.error}`);
      }

      // Step 4: fast-forward the video in that frame, then pin its rate in the page's own world.
      clockListeners.add(onClock);
      const runRes = await browser.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: pageScan,
        args: [rate, seconds, 0.5, 0.5, true, region],
      });
      diag = runRes[0]?.result?.info ?? diag;
      const pin = await browser.scripting
        .executeScript({ target: { tabId, frameIds: [frameId] }, world: 'MAIN', func: pagePin, args: [rate] })
        .catch((e) => [{ result: `pin failed: ${errText(e)}` }]);
      pinNote = ` Rate pin: ${pin[0]?.result}.`;

      // Step 5: wait for the page to reach the end and OCR to drain.
      let st: ScanState | undefined;
      for (;;) {
        await sleep(POLL_MS, signal);
        const r = await toOffscreen({ to: 'offscreen', type: 'scan-state' });
        if (!r.ok) throw new JobError('scan', `Offscreen state unavailable: ${r.error}`);
        st = r.data as ScanState;
        capture = st.capture ?? capture;
        if (st.phase === 'ocr') onProgress(PLAYBACK_SHARE + (1 - PLAYBACK_SHARE) / (1 + st.queued / 10));
        if (st.phase === 'done') break;
      }
      const res = st.result;
      if (res) {
        pageNote ||= res.pageNote ?? '';
        resultNote = ` Result: ${res.captions.length} lines in ${res.videoSeconds} s of video, real ${res.measuredRate}x, ${res.frames} OCR frames, playback ${res.scanWallSeconds} s, OCR done at ${res.ocrWallSeconds} s. ${snapNote(res)}`;
      }
      if (st.error || !res) {
        await stopPage(tabId, [frameId]);
        throw new JobError('scan', st.error ?? 'The scan ended without a result');
      }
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
      };
    } catch (e) {
      if (signal.aborted) {
        // Stop: put the video back exactly (position, rate, mute, unpin) and release the capture.
        resultNote += ' The user pressed stop.';
        if (frameId !== undefined) await stopPage(tabId, [frameId]);
        await toOffscreen({ to: 'offscreen', type: 'stop' }).catch(() => {});
        throw signal.reason;
      }
      if (e instanceof JobError) throw e;
      // An unexpected failure mid-scan: make sure the page is not left fast-forwarding.
      if (frameId !== undefined) await stopPage(tabId, [frameId]);
      await toOffscreen({ to: 'offscreen', type: 'stop' }).catch(() => {});
      throw new JobError('scan', `Scan failed: ${errText(e)}`);
    } finally {
      clockListeners.delete(onClock);
      if (lastT !== undefined && !pageNote) pageNote = `last video clock: second ${lastT.toFixed(1)}`;
      const envNote = formatScanDiag({
        capture,
        viewport: box ? { width: box.viewWidth, height: box.viewHeight } : undefined,
        dpr: box?.dpr,
        agent: await agent,
      });
      if (captureOpened) await keepLastOcrImage().catch(() => {});
      const line = `${modeNote}${diag}${cropNote}${pinNote}${resultNote}${envNote}${pageNote ? ` Video page: ${pageNote}` : ''}`;
      await browser.storage.local.set({ [SCAN_DIAG_KEY]: line }).catch(() => {});
    }
  }

  return {
    scan,
    cleanup,
    onVideoTime: (m) => {
      for (const l of clockListeners) l(m);
    },
  };
}
