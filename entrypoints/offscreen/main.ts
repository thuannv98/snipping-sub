import * as ort from 'onnxruntime-web';
import { PaddleOcrService, isWebGpuAvailable } from 'ppu-paddle-ocr/web';
import { browser } from 'wxt/browser';
import {
  similarity,
  type OffscreenMsg,
  type Reply,
  type ScanCaption,
  type ScanResult,
  type ScanState,
  type Settings,
  type VideoTimeMsg,
} from '../../lib/messages';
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
const SMALL_W = 64;
const SMALL_H = 16;
const small = new OffscreenCanvas(SMALL_W, SMALL_H);
const smallCtx = small.getContext('2d', { willReadFrequently: true })!;

let stream: MediaStream | null = null;
let audioCtx: AudioContext | null = null;
let settings: Settings | null = null;
let watermark = new WatermarkFilter();

/** Mean per-pixel difference (0 to 255 scale) above which the selected region counts as "changed". */
const DIFF_THRESHOLD = 4;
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
  smallCtx.drawImage(crop, 0, 0, SMALL_W, SMALL_H);
  const { data } = smallCtx.getImageData(0, 0, SMALL_W, SMALL_H);
  const g = new Uint8Array(SMALL_W * SMALL_H);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    g[j] = (data[i]! * 77 + data[i + 1]! * 150 + data[i + 2]! * 29) >> 8;
  }
  return g;
}

function meanDiff(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length;
}

function pct(xs: (number | undefined)[], p: number): number {
  const s = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

// ---------- Open, close ----------

async function openStream(streamId: string, withAudio: boolean): Promise<void> {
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

  // Capturing the stream mutes the tab: route the audio to the speakers so the viewer can still hear it.
  // Not during the pre-scan, because fast-forwarded audio is only annoying.
  if (withAudio) {
    audioCtx = new AudioContext();
    audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
  }

  video.srcObject = stream;
  await video.play();
}

async function start(streamId: string, s: Settings): Promise<Reply> {
  await stop();
  settings = s;
  await initOcr();
  await openStream(streamId, true);

  watermark = new WatermarkFilter();
  drawCrop();

  // The user closed the tab or Chrome ended the stream.
  stream?.getVideoTracks()[0]?.addEventListener('ended', () => void stop());

  const info = {
    stream: `${video.videoWidth}x${video.videoHeight}`,
    ocrInput: `${crop.width}x${crop.height}`,
    webgpu: ocrInfo.webgpu,
    ocrInitMs: ocrInfo.initMs,
    settings: s,
  };
  log('Frame preview opened ' + JSON.stringify(info));
  return { ok: true, data: info };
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
  if (audioCtx) {
    await audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  return { ok: true, data: null };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as string);
    fr.readAsDataURL(blob);
  });
}

/** Thumbnail of the whole tab frame, for the popup to draw the region on. */
async function frameThumb(): Promise<Reply> {
  if (!stream || !video.videoWidth) return { ok: false, error: 'Chưa mở khung hình. Bấm Mở khung hình trước.' };
  const w = 920;
  const h = Math.round((video.videoHeight / video.videoWidth) * w);
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d')!.drawImage(video, 0, 0, w, h);
  const dataUrl = await blobToDataUrl(await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 }));
  return { ok: true, data: { dataUrl } };
}

function setSettings(s: Settings): Reply {
  if (!stream || !settings) return { ok: false, error: 'Chưa chụp.' };
  settings = s;
  drawCrop();
  log('Settings changed ' + JSON.stringify({ region: s.region, ocrInput: `${crop.width}x${crop.height}` }));
  return { ok: true, data: { ocrInput: `${crop.width}x${crop.height}` } };
}

// ---------- Pre-scan: fast-forward the video, collect every subtitle with timestamps ----------

type Shot = { blob: Promise<Blob>; vt: number };
const SCAN_TICK_MS = 33;
let scanTimer: ReturnType<typeof setInterval> | null = null;
const scan = {
  active: false,
  phase: 'idle' as ScanState['phase'],
  queue: [] as Shot[],
  frames: 0,
  captions: [] as ScanCaption[],
  current: null as (ScanCaption & { votes: Map<string, number> }) | null,
  lastSnapGray: null as Uint8Array | null,
  prevTickGray: null as Uint8Array | null,
  pendingTicks: 0,
  clock: null as { t: number; rate: number; at: number } | null,
  requestedRate: 1,
  videoStart: 0,
  videoEnd: 0,
  wallStart: 0,
  wallScanEnd: 0,
  ocrMs: [] as number[],
  /** Every raw reading, kept to filter by position once the scan is done. */
  readings: [] as { vt: number; items: (Item & { cy: number; h: number })[] }[],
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
  // Capture every frame that differs from the last capture, without waiting for the image to settle. At 8x a
  // 1-second line lasts only about four ticks, so waiting one or two more is enough to miss short back-to-back lines.
  // A frame caught mid-fade may be misread, but voting across readings filters it out.
  if (!scan.lastSnapGray || meanDiff(g, scan.lastSnapGray) > DIFF_THRESHOLD) {
    const copy = new OffscreenCanvas(crop.width, crop.height);
    copy.getContext('2d')!.drawImage(crop, 0, 0);
    scan.queue.push({ blob: copy.convertToBlob({ type: 'image/jpeg', quality: 0.92 }), vt: videoNow() });
    scan.frames++;
    scan.lastSnapGray = g;
  }
  scan.prevTickGray = g;
}

function closeCaption(at: number): void {
  const c = scan.current;
  if (!c) return;
  c.end = at;
  // Use the most frequent reading as the line's text: OCR often wobbles by a character or two between frames.
  c.text = [...c.votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  scan.current = null;
  // A single character seen for under 0.4 seconds is noise (scene detail read as text), not dialogue.
  if (c.text.length <= 1 && c.end - c.start < 0.4) return;
  scan.captions.push({ start: c.start, end: c.end, text: c.text, reads: c.reads });
}

/**
 * Whether two readings are the same line. Ratio similarity does not work for short strings
 * ("拦佳她" and "拦住她" are only 67% similar), so add a rule: same length and exactly one character off is the same line.
 * Different lengths are never merged, because "没事吧" followed by "没事" are two real lines.
 */
function sameCaption(a: string, b: string): boolean {
  if (similarity(a, b) >= 0.7) return true;
  if (a.length !== b.length || a.length < 2) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  return diff <= 1;
}

function feedReading(text: string, vt: number): void {
  const c = scan.current;
  if (!text) return closeCaption(vt);
  if (c && sameCaption(text, c.text)) {
    c.end = vt;
    c.reads++;
    c.votes.set(text, (c.votes.get(text) ?? 0) + 1);
    return;
  }
  closeCaption(vt);
  scan.current = { start: vt, end: vt, text, reads: 1, votes: new Map([[text, 1]]) };
}

/**
 * Subtitles always sit in the same horizontal band of the frame, while watermarks and scene text wander around.
 * After the scan, find the band with the most text and rebuild the line list from segments inside that band only.
 */
function refineByBand(): void {
  const all = scan.readings.flatMap((r) => r.items);
  if (all.length < 20) return; // too little data to trust a band
  const BINS = 40;
  const hist = new Array<number>(BINS).fill(0);
  for (const it of all) hist[Math.min(BINS - 1, Math.floor(it.cy * BINS))]! += it.text.length;
  // Combine two adjacent bins so a band straddling a bin boundary is not split in half.
  let best = 0;
  for (let i = 1; i < BINS - 1; i++) if (hist[i]! + hist[i + 1]! > hist[best]! + hist[best + 1]!) best = i;
  const inPeak = all.filter((it) => Math.abs(it.cy - (best + 1) / BINS) <= 1.5 / BINS);
  const heights = inPeak.map((it) => it.h).sort((a, b) => a - b);
  const lineH = heights[Math.floor(heights.length / 2)] ?? 0.1;
  const centre =
    inPeak.reduce((a, it) => a + it.cy * it.text.length, 0) /
    Math.max(
      1,
      inPeak.reduce((a, it) => a + it.text.length, 0),
    );
  // Allow one and a half lines of drift: two-line subtitles are still kept.
  const tol = Math.max(0.05, lineH * 1.5);
  scan.captions = [];
  scan.current = null;
  for (const r of scan.readings) {
    const kept = r.items.filter((it) => Math.abs(it.cy - centre) <= tol);
    scan.droppedByBand += r.items.length - kept.length;
    feedReading(kept.map((it) => it.text.trim()).join(''), r.vt);
  }
  closeCaption(scan.videoEnd);
  log(
    `Band filter: subtitle band at ${(centre * 100).toFixed(0)}% of region height, tolerance ${(tol * 100).toFixed(0)}%, dropped ${scan.droppedByBand} segments outside the band`,
  );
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
      scan.readings.push({
        vt: shot.vt,
        items: kept.map((it) => ({
          ...it,
          cy: (it.box.y + it.box.height / 2) / work.height,
          h: it.box.height / work.height,
        })),
      });
      if (s.dropWatermark) kept = watermark.filter(kept).kept;
      feedReading(kept.map((it) => it.text.trim()).join(''), shot.vt);
    } catch (e) {
      console.error('[hardsub] OCR error during scan', e);
    }
  }
  closeCaption(scan.videoEnd);
  refineByBand();
  const wallEnd = performance.now();
  const videoSeconds = Math.max(0, scan.videoEnd - scan.videoStart);
  const scanWall = (scan.wallScanEnd - scan.wallStart) / 1000;
  scan.result = {
    captions: scan.captions,
    requestedRate: scan.requestedRate,
    measuredRate: scanWall > 0 ? Math.round((videoSeconds / scanWall) * 10) / 10 : 0,
    videoSeconds: Math.round(videoSeconds),
    scanWallSeconds: Math.round(scanWall * 10) / 10,
    ocrWallSeconds: Math.round(((wallEnd - scan.wallStart) / 1000) * 10) / 10,
    frames: scan.frames,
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
  await initOcr();
  await openStream(streamId, false);
  watermark = new WatermarkFilter();
  Object.assign(scan, {
    active: true,
    phase: 'scanning',
    queue: [],
    frames: 0,
    captions: [],
    current: null,
    lastSnapGray: null,
    prevTickGray: null,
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
  scanTimer = setInterval(scanTick, SCAN_TICK_MS);
  void scanOcrLoop();
  // The video page should report its clock almost at once. 8 seconds of silence means the page script is not running.
  const startedAt = scan.wallStart;
  setTimeout(() => {
    if (!scan.active || scan.wallStart !== startedAt) return;
    if (!scan.clock) scanAbort('Không nhận được đồng hồ của video từ trang sau 8 giây.');
    else if (scan.videoEnd - scan.videoStart < 0.5)
      scanAbort('Video không chạy: sau 8 giây đồng hồ của video vẫn đứng yên. Có thể tool đã chọn nhầm thẻ video.');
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
    captions: scan.captions.length,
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
      case 'start':
        return start(msg.streamId, msg.settings);
      case 'stop':
        return stop();
      case 'frame':
        return frameThumb();
      case 'set-settings':
        return setSettings(msg.settings);
      case 'state':
        return { ok: true, data: { running: !!stream && scan.phase !== 'scanning' } };
      case 'scan-start':
        return scanStart(msg.streamId, msg.settings);
      case 'scan-abort':
        scanAbort(msg.error);
        return { ok: true, data: scanState() };
      case 'scan-stop':
        scanFinish();
        return { ok: true, data: scanState() };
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
