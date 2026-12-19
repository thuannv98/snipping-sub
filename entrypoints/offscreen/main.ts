import * as ort from 'onnxruntime-web';
import { PaddleOcrService, isWebGpuAvailable } from 'ppu-paddle-ocr/web';
import { browser } from 'wxt/browser';
import { refineByBand, withBandPosition, type BandReading } from '../../lib/band';
import { CaptionBuilder, readingText } from '../../lib/captions';
import { denoiseCaptions } from '../../lib/denoise';
import {
  type OffscreenMsg,
  type Reply,
  type ScanCaption,
  type ScanResult,
  type ScanState,
  type Settings,
  type VideoTimeMsg,
} from '../../lib/messages';
import { THUMB_H, THUMB_W, backlogSeconds, snapDecision, toGray } from '../../lib/snap-trigger';
import { WatermarkFilter } from '../../lib/watermark';

// Manifest V3 forbids loading code from a CDN: point onnxruntime-web at the WASM bundled in the extension.
ort.env.wasm.wasmPaths = browser.runtime.getURL('/ort/' as any);

const log = (...a: unknown[]) => console.log('[hardsub]', ...a);

type Item = { text: string; confidence: number; box: { x: number; y: number; width: number; height: number } };

// ---------- OCR ----------

let ocr: PaddleOcrService | null = null;
let ocrInit: Promise<void> | null = null;
const ocrInfo = { webgpu: false, initMs: 0 };

function initOcr(): Promise<void> {
  ocrInit ??= (async () => {
    const t0 = performance.now();
    ocrInfo.webgpu = await isWebGpuAvailable();
    // The offscreen document has no UI, so there is no need to yield the main thread between inferences.
    const service = new PaddleOcrService({ recognition: { mainThreadYieldMs: 0 } } as any);
    await service.initialize();
    ocr = service;
    ocrInfo.initMs = Math.round(performance.now() - t0);
  })();
  return ocrInit;
}

/** One OCR pass over an image cropped to the subtitle region. */
async function readText(frame: OffscreenCanvas): Promise<Item[]> {
  const r = await (ocr as any).recognize(frame, { flatten: true });
  return r.results ?? [];
}

// ---------- Capture session state ----------

const video = document.getElementById('v') as HTMLVideoElement;
const crop = new OffscreenCanvas(1, 1);
const cropCtx = crop.getContext('2d', { willReadFrequently: true })!;
const small = new OffscreenCanvas(THUMB_W, THUMB_H);
const smallCtx = small.getContext('2d', { willReadFrequently: true })!;

let stream: MediaStream | null = null;
let settings: Settings | null = null;
let watermark = new WatermarkFilter();
/** Control scan: video seconds a text must stay on screen before it can count as a watermark. */
const CONTROL_WATERMARK_SPAN_S = 10;

const CJK = /[㐀-鿿]/;

function drawCrop(): boolean {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || !settings) return false;
  const r = settings.region;
  const sx = Math.round((r.x / 100) * vw);
  const sy = Math.round((r.y / 100) * vh);
  const sw = Math.max(8, Math.round((r.w / 100) * vw));
  const sh = Math.max(8, Math.round((r.h / 100) * vh));
  // Downscale before OCR: OCR time grows with pixel count, and subtitle text has resolution to spare.
  const scale = Math.min(1, settings.ocrMaxWidth / sw);
  const dw = Math.max(8, Math.round(sw * scale));
  const dh = Math.max(8, Math.round(sh * scale));
  if (crop.width !== dw || crop.height !== dh) {
    crop.width = dw;
    crop.height = dh;
    cropCtx.imageSmoothingQuality = 'high';
  }
  cropCtx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
  return true;
}

function grayOfCrop(): Uint8Array {
  smallCtx.drawImage(crop, 0, 0, THUMB_W, THUMB_H);
  return toGray(smallCtx.getImageData(0, 0, THUMB_W, THUMB_H).data);
}

function pct(xs: (number | undefined)[], p: number): number {
  const s = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

// ---------- Open, close ----------

async function openStream(streamId: string): Promise<void> {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
        // Cap at 1080p: Retina screens give a 4K stream, four times heavier and not needed for OCR.
        maxWidth: 1920,
        maxHeight: 1080,
        maxFrameRate: 30,
      },
    },
  } as any);

  // Capturing the stream mutes the tab. The audio is not routed back to the speakers: fast-forwarded audio is only
  // annoying, and the tab gets its sound back when the stream is released.

  video.srcObject = stream;
  await video.play();
}

async function stop(): Promise<Reply> {
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
  scan.active = false;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    log('Stopped');
  }
  return { ok: true, data: null };
}

// ---------- Pre-scan: fast-forward the video, collect every subtitle with timestamps ----------

type Shot = { blob: Promise<Blob>; vt: number };
const SCAN_TICK_MS = 33;
/** OCR times kept to estimate the queue backlog (the median of the latest ones). */
const RECENT_OCR = 20;
let scanTimer: ReturnType<typeof setInterval> | null = null;
const scan = {
  active: false,
  phase: 'idle' as ScanState['phase'],
  queue: [] as Shot[],
  frames: 0,
  /** Lines merged while scanning (first pass, watermark filter only). */
  lines: new CaptionBuilder(),
  /** Final lines (band and noise filters applied), set when the OCR queue is drained. */
  captions: [] as ScanCaption[],
  lastSnapGray: null as Uint8Array | null,
  lastSnapVt: null as number | null,
  /** Snaps by reason (B-02): the region changed, or the minimum cadence fired with no change. */
  snapsByChange: 0,
  snapsByCadence: 0,
  /** Cadence snaps dropped because the OCR queue was long (counted once per stretch of dropped ticks). */
  cadenceSkipped: 0,
  cadenceSkipping: false,
  /** OCR queue length when playback ended, and its estimated wall seconds of work. */
  queueAtEnd: 0,
  backlogAtEnd: 0,
  pendingTicks: 0,
  clock: null as { t: number; rate: number; at: number } | null,
  requestedRate: 1,
  videoStart: 0,
  videoEnd: 0,
  wallStart: 0,
  wallScanEnd: 0,
  ocrMs: [] as number[],
  /** Every raw reading, kept to filter by position once the scan is done. */
  readings: [] as BandReading[],
  droppedByBand: 0,
  pageNote: undefined as string | undefined,
  result: undefined as ScanResult | undefined,
  error: undefined as string | undefined,
};

/** Current video time, extrapolated from the page script's latest report. */
function videoNow(): number {
  const c = scan.clock;
  if (!c) return 0;
  return c.t + ((performance.now() - c.at) / 1000) * c.rate;
}

function scanTick(): void {
  if (!scan.active || !scan.clock || !drawCrop()) return;
  const g = grayOfCrop();
  const vt = videoNow();
  // Capture every frame that differs from the last capture, without waiting for the image to settle. At 8x a
  // 1-second line lasts only about four ticks, so waiting one or two more is enough to miss short back-to-back lines.
  // A frame caught mid-fade may be misread, but voting across readings filters it out.
  // "Differs" is decided by lib/snap-trigger.ts (B-02): a cluster of changed cells, so a 1 to 2 character line counts,
  // plus a snap at least every MAX_SNAP_GAP_SECONDS of video. A control scan (B-01) ticks every `snapEveryMs` and
  // captures every tick.
  let snap = true;
  if (!settings?.snapEveryMs) {
    const d = snapDecision({
      gray: g,
      lastGray: scan.lastSnapGray,
      w: THUMB_W,
      h: THUMB_H,
      vt,
      lastVt: scan.lastSnapVt,
      backlog: backlogSeconds(scan.queue.length, scan.ocrMs.slice(-RECENT_OCR)),
    });
    snap = d.snap;
    if (d.reason === 'change') scan.snapsByChange++;
    else if (d.reason === 'cadence') scan.snapsByCadence++;
    if (d.reason === 'cadence-skipped' && !scan.cadenceSkipping) scan.cadenceSkipped++;
    scan.cadenceSkipping = d.reason === 'cadence-skipped';
  }
  if (snap) {
    const copy = new OffscreenCanvas(crop.width, crop.height);
    copy.getContext('2d')!.drawImage(crop, 0, 0);
    scan.queue.push({ blob: copy.convertToBlob({ type: 'image/jpeg', quality: 0.92 }), vt });
    scan.frames++;
    scan.lastSnapGray = g;
    scan.lastSnapVt = vt;
  }
}

async function scanOcrLoop(): Promise<void> {
  const s = settings!;
  const work = new OffscreenCanvas(1, 1);
  const ctx = work.getContext('2d')!;
  while (scan.active || scan.queue.length) {
    const shot = scan.queue.shift();
    if (!shot) {
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    try {
      const bmp = await createImageBitmap(await shot.blob);
      work.width = bmp.width;
      work.height = bmp.height;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const t0 = performance.now();
      const items = await readText(work);
      scan.ocrMs.push(Math.round(performance.now() - t0));
      let kept = items.filter((it) => it.confidence >= s.minConfidence && CJK.test(it.text));
      scan.readings.push({ vt: shot.vt, items: kept.map((it) => withBandPosition(it, work.height)) });
      if (s.dropWatermark) kept = watermark.filter(kept, shot.vt).kept;
      scan.lines.feed(readingText(kept), shot.vt);
    } catch (e) {
      console.error('[hardsub] OCR error during scan', e);
    }
  }
  scan.captions = scan.lines.close(scan.videoEnd);
  // The band filter rebuilds the lines from the raw readings, so drop the watermarks from them first, using
  // everything the watermark filter learned over the whole scan (the first lines were read before it learned).
  const readings = s.dropWatermark
    ? scan.readings.map((r) => ({ vt: r.vt, items: r.items.filter((it) => !watermark.isWatermark(it.text)) }))
    : scan.readings;
  // Rebuild the lines from the subtitle band only. With too little text to find a band, keep the first pass.
  const band = refineByBand(readings, scan.videoEnd);
  if (band) {
    scan.captions = band.captions;
    scan.droppedByBand += band.dropped;
    log(
      `Band filter: subtitle band at ${(band.centre * 100).toFixed(0)}% of region height, tolerance ${(band.tolerance * 100).toFixed(0)}%, dropped ${scan.droppedByBand} segments outside the band`,
    );
  }
  // Fix the noise only visible on the whole list: lines broken in two by a missed frame.
  const before = scan.captions.length;
  scan.captions = denoiseCaptions(scan.captions);
  log(`Noise filter: ${before} lines in, ${scan.captions.length} out`);
  const wallEnd = performance.now();
  const videoSeconds = Math.max(0, scan.videoEnd - scan.videoStart);
  const scanWall = (scan.wallScanEnd - scan.wallStart) / 1000;
  scan.result = {
    captions: scan.captions,
    requestedRate: scan.requestedRate,
    measuredRate: scanWall > 0 ? Math.round((videoSeconds / scanWall) * 10) / 10 : 0,
    videoSeconds: Math.round(videoSeconds),
    videoStart: Math.round(scan.videoStart * 10) / 10,
    videoEnd: Math.round(scan.videoEnd * 10) / 10,
    scanWallSeconds: Math.round(scanWall * 10) / 10,
    ocrWallSeconds: Math.round(((wallEnd - scan.wallStart) / 1000) * 10) / 10,
    frames: scan.frames,
    snapsByChange: scan.snapsByChange,
    snapsByCadence: scan.snapsByCadence,
    cadenceSkipped: scan.cadenceSkipped,
    queueAtEnd: scan.queueAtEnd,
    backlogAtEnd: Math.round(scan.backlogAtEnd * 10) / 10,
    droppedByBand: scan.droppedByBand,
    pageNote: scan.pageNote,
    ocrP50: pct(scan.ocrMs, 50),
    ocrP90: pct(scan.ocrMs, 90),
    stream: `${video.videoWidth}x${video.videoHeight}`,
    ocrInput: `${crop.width}x${crop.height}`,
  };
  scan.phase = 'done';
  log('Scan finished ' + JSON.stringify({ ...scan.result, captions: scan.captions.length }));
  // Release the stream: the tab gets its audio back.
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
  }
}

async function scanStart(streamId: string, s: Settings): Promise<Reply> {
  await stop();
  settings = s;
  // Use the stream ID first: it expires within seconds, and the first OCR init downloads the model.
  await openStream(streamId);
  try {
    await initOcr();
  } catch (e) {
    await stop();
    throw e;
  }
  // Control scan: flag a watermark only once it has stayed for 10 s of video (see WatermarkFilter).
  watermark = new WatermarkFilter(3, s.snapEveryMs ? CONTROL_WATERMARK_SPAN_S : 0);
  Object.assign(scan, {
    active: true,
    phase: 'scanning',
    queue: [],
    frames: 0,
    lines: new CaptionBuilder(),
    captions: [],
    lastSnapGray: null,
    lastSnapVt: null,
    snapsByChange: 0,
    snapsByCadence: 0,
    cadenceSkipped: 0,
    cadenceSkipping: false,
    queueAtEnd: 0,
    backlogAtEnd: 0,
    pendingTicks: 0,
    clock: null,
    ocrMs: [],
    readings: [],
    droppedByBand: 0,
    pageNote: undefined,
    result: undefined,
    error: undefined,
    wallStart: performance.now(),
    wallScanEnd: 0,
    videoStart: 0,
    videoEnd: 0,
  });
  drawCrop();
  scanTimer = setInterval(scanTick, s.snapEveryMs || SCAN_TICK_MS);
  void scanOcrLoop();
  // The video page should report its clock almost at once. 8 seconds of silence means the page script is not running.
  const startedAt = scan.wallStart;
  setTimeout(() => {
    if (!scan.active || scan.wallStart !== startedAt) return;
    if (!scan.clock) scanAbort('No video clock from the page after 8 seconds.');
    else if (scan.videoEnd - scan.videoStart < 0.5)
      scanAbort(
        'Video not playing: the video clock has not moved after 8 seconds. The wrong video element may have been chosen.',
      );
  }, 8000);
  log(
    'Pre-scan started ' +
      JSON.stringify({ stream: `${video.videoWidth}x${video.videoHeight}`, ocrInput: `${crop.width}x${crop.height}` }),
  );
  return { ok: true, data: null };
}

/** Stop capturing and let the OCR loop drain the queue. */
function scanFinish(): void {
  if (!scan.active) return;
  scan.active = false;
  scan.phase = 'ocr';
  scan.wallScanEnd = performance.now();
  scan.queueAtEnd = scan.queue.length;
  scan.backlogAtEnd = backlogSeconds(scan.queue.length, scan.ocrMs.slice(-RECENT_OCR));
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
}

function scanAbort(error: string): void {
  scan.error = error;
  log('Scan aborted: ' + error);
  scanFinish();
}

function onVideoTime(msg: VideoTimeMsg): void {
  if (!scan.active) return;
  if (!scan.clock) {
    scan.videoStart = msg.t;
    // `rate` is the real rate measured each tick (used to extrapolate timestamps); `req` is the requested rate.
    scan.requestedRate = msg.req;
  }
  scan.clock = { t: msg.t, rate: msg.rate, at: performance.now() };
  scan.videoEnd = msg.t;
  if (msg.note) scan.pageNote = msg.note;
  if (msg.done) scanFinish();
}

function scanState(): ScanState {
  return {
    phase: scan.phase,
    frames: scan.frames,
    queued: scan.queue.length,
    captions: (scan.phase === 'done' ? scan.captions : scan.lines.captions).length,
    videoTime: Math.round(videoNow()),
    error: scan.error,
    result: scan.result,
  };
}

browser.runtime.onMessage.addListener((msg: OffscreenMsg | VideoTimeMsg, _sender, sendResponse) => {
  if (msg?.to !== 'offscreen') return;
  if (msg.type === 'vt') return void onVideoTime(msg);
  const run = async (): Promise<Reply> => {
    switch (msg.type) {
      case 'stop':
        return stop();
      case 'scan-start':
        return scanStart(msg.streamId, msg.settings);
      case 'scan-state':
        return { ok: true, data: scanState() };
    }
  };
  run()
    .then(sendResponse)
    .catch((e) => {
      console.error('[hardsub]', e);
      sendResponse({ ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    });
  return true;
});

log('Offscreen document loaded');
