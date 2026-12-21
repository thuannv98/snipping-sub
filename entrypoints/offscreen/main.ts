import * as ort from 'onnxruntime-web';
import {
  CLOUD_BATCH,
  CLOUD_GIVE_UP_IN_A_ROW,
  CLOUD_PARALLEL,
  CLOUD_RETRY_MAX_MS,
  CLOUD_TRIES,
  CLOUD_WAIT_MS,
  LABEL_W,
  STRIP_GAP,
  type CloudOcrMsg,
  type CloudOcrReply,
} from '../../lib/cloud-ocr';
import { PaddleOcrService, isWebGpuAvailable } from 'ppu-paddle-ocr/web';
import {
  backendInUse,
  CHECK_CJK_TEXT,
  CHECK_LATIN_TEXT,
  gpuFailureOf,
  judgeSelfCheck,
  EmptyReadWatch,
  readFrameWithFallback,
  requestedProviders,
  type EmptyWatchHooks,
  type FrameFailures,
  type OcrBackendChoice,
} from '../../lib/ocr-backend';
import {
  cacheStorageModelCache,
  dropOldModelCaches,
  httpFetchBytes,
  loadOcrModel,
  webSha256,
  type LoadedModel,
} from '../../lib/ocr-model';
import { browser } from 'wxt/browser';
import { refineByBand, withBandPosition, type BandReading } from '../../lib/band';
import { CaptionBuilder, readingText } from '../../lib/captions';
import { denoiseCaptions } from '../../lib/denoise';
import {
  ScanGenerations,
  releaseCapture,
  type OcrInitFailure,
  type OcrInitState,
  type OffscreenMsg,
  type Reply,
  type ScanCaption,
  type ScanResult,
  type ScanState,
  type Settings,
  type VideoTimeMsg,
} from '../../lib/messages';
import { contentRectInStream, cropInStream, streamLimit } from '../../lib/capture-region';
import {
  percentile,
  type BackendSwitch,
  type CaptureStats,
  type OcrBackend,
  type OcrStartInfo,
  type Rect,
  type Size,
} from '../../lib/scan-diag';
import { THUMB_H, THUMB_W, backlogSeconds, medianOcrMs, snapDecision, toGray } from '../../lib/snap-trigger';
import { pushBounded } from '../../lib/scan-pace';
import { checkOffscreenSender } from '../../lib/sender-policy';
import { WatermarkFilter } from '../../lib/watermark';

// Manifest V3 forbids loading code from a CDN: point onnxruntime-web at the WASM bundled in the extension.
ort.env.wasm.wasmPaths = browser.runtime.getURL('/ort/' as any);

const log = (...a: unknown[]) => console.log('[hardsub]', ...a);

type Item = { text: string; confidence: number; box: { x: number; y: number; width: number; height: number } };

// ---------- OCR ----------

let ocr: PaddleOcrService | null = null;
let ocrInit: Promise<void> | null = null;
const ocrInfo = {
  backend: undefined as OcrBackend | undefined,
  providers: '',
  gpuNote: undefined as string | undefined,
};
/** How far the engine has started, for `ocr-init` and `ocr-state` (lib/scan-driver.ts polls it). */
let ocrStart: OcrInitState = { phase: 'idle' };

/** The execution providers the OCR library settled on (after its own fallback to WASM when a session fails). */
function resolvedProviders(service: PaddleOcrService): string[] {
  const opts = (service as any).options ?? {};
  const lists = [
    opts.session?.executionProviders,
    ...Object.values(opts.sessions ?? {}).map((o: any) => o?.executionProviders),
  ];
  const names = lists
    .filter(Array.isArray)
    .flat()
    .map((p: any) => (typeof p === 'string' ? p : p?.name))
    .filter((n: unknown): n is string => typeof n === 'string');
  return [...new Set(names)];
}

/** onnxruntime's WebGPU backend started: it defines `env.webgpu.device` once it has a device (lib/ocr-backend.ts). */
function gpuDeviceCreated(): boolean {
  const device = (ort.env.webgpu as { device?: unknown }).device;
  return !!device && typeof (device as { then?: unknown }).then !== 'function';
}

/**
 * Compare the WebGPU reading of the check image with a WASM reading of the same image (lib/ocr-backend.ts). It costs a
 * second, WASM, engine at start-up (built, read once, destroyed): 74 to 112 ms in headless Chromium on the author's
 * Mac (20/12/2026, `npm run test:ext`), well under the 2 s budget. It is in the diagnostic line ("WASM reference"), so
 * a slow machine shows. When false, the WebGPU reading is compared with the text drawn on the image instead.
 */
const CHECK_AGAINST_WASM = true;

/** Fonts for the Chinese line: the system CJK fonts of macOS, Windows and Linux, then whatever the browser picks. */
const CJK_FONTS =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", sans-serif';
const LATIN_FONTS = 'Arial, Helvetica, "Liberation Sans", sans-serif';
const CHECK_PX = 32;

/**
 * True when the machine has a font for the check's Chinese characters: each one renders with ink, and no two render
 * the same (a missing font draws the same box, or nothing, for every character).
 */
function cjkFontAvailable(): boolean {
  const size = CHECK_PX + 16;
  const c = new OffscreenCanvas(size, size);
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.font = `${CHECK_PX}px ${CJK_FONTS}`;
  const chars = [...CHECK_CJK_TEXT];
  const seen = new Set<string>();
  for (const ch of chars) {
    g.clearRect(0, 0, size, size);
    g.fillStyle = '#000';
    g.fillText(ch, 4, CHECK_PX + 4);
    const d = g.getImageData(0, 0, size, size).data;
    let ink = 0;
    let hash = 0;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i]! > 0) ink++;
      hash = (Math.imul(hash, 31) + d[i]!) | 0;
    }
    if (!ink) return false;
    seen.add(`${ink}:${hash}`);
  }
  return seen.size === chars.length;
}

/**
 * The start-up check image: a line of common Chinese characters (left out when the machine has no CJK font) over a
 * line of Latin text and digits, black on white, as subtitles are. Generated at start-up, so nothing is bundled.
 */
function checkImage(): { image: OffscreenCanvas; cjk: boolean } {
  const cjk = cjkFontAvailable();
  const c = new OffscreenCanvas(440, cjk ? 112 : 60);
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#000';
  let y = CHECK_PX + 10;
  if (cjk) {
    g.font = `${CHECK_PX}px ${CJK_FONTS}`;
    g.fillText(CHECK_CJK_TEXT, 16, y);
    y += CHECK_PX + 20;
  }
  g.font = `${CHECK_PX}px ${LATIN_FONTS}`;
  g.fillText(CHECK_LATIN_TEXT, 16, y);
  return { image: c, cjk };
}

/** The texts an engine reads from `image`, in reading order. Also compiles the GPU shaders before the scan starts. */
async function readCheck(service: PaddleOcrService, image: OffscreenCanvas): Promise<string[]> {
  const r = await service.recognize(image as any, { flatten: true, noCache: true } as any);
  return ((r as any).results ?? []).map((it: Item) => it.text);
}

async function createEngine(model: LoadedModel, providers: string[], onFallback: (e: unknown) => void) {
  // The library frees `options.model` after initialize(): hand it copies so a rebuild on WASM still has the bytes.
  const service = new PaddleOcrService({
    model: {
      detection: model.detection.slice(0),
      recognition: model.recognition.slice(0),
      charactersDictionary: model.dictionary.slice(0),
    },
    // Explicit providers: with none, the library's defaults run everything on `cpu` (WASM). See lib/ocr-backend.ts.
    session: { executionProviders: providers, graphOptimizationLevel: 'all', onSessionFallback: onFallback },
    // The offscreen document has no UI, so there is no need to yield the main thread between inferences.
    recognition: { mainThreadYieldMs: 0 },
  } as any);
  await service.initialize();
  return service;
}

function ocrFailed(failure: OcrInitFailure, e: unknown): never {
  const error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  ocrStart = { ...ocrStart, phase: 'failed', failure, error, start: { ...ocrStart.start, failed: error } };
  console.error('[hardsub] OCR start failed', e);
  throw e;
}

/** The model bytes, kept once loaded: a rebuild (another backend, or WASM after a WebGPU failure) needs no reload. */
let ocrModel: LoadedModel | null = null;
/** What the engine in `ocr` was built for (`ocr-init`'s `backend`), and what the start in progress is for. */
let ocrBuiltFor: OcrBackendChoice | null = null;
let ocrInitFor: OcrBackendChoice | null = null;

/** True when `ocr-init` for `ask` has nothing to do: an engine built for it is ready, or one is starting. */
function ocrSettled(ask: OcrBackendChoice): boolean {
  return (!!ocr && ocrBuiltFor === ask && !ocrInit) || (!!ocrInit && ocrInitFor === ask);
}

/**
 * Starts the OCR engine for `ask` unless one built for it is ready or starting: the model files (local copy, else
 * Hugging Face; lib/ocr-model.ts), then the onnxruntime sessions, WebGPU first when `ask` is `auto` and the browser
 * offers it, with WASM behind it. An engine built for another `ask` is destroyed first, so a change of the setting
 * applies from the next scan. A failed start is forgotten, so the next call tries again (a blocked network may come
 * back). Never called while a scan reads frames: the driver stops the offscreen side before `ocr-init`.
 */
function initOcr(ask: OcrBackendChoice = 'auto'): Promise<void> {
  if (ocrSettled(ask)) return ocrInit ?? Promise.resolve();
  // A stopped scan's loop may still be in its last `recognize`: never destroy the engine under it.
  const before = Promise.all([ocrInit ?? Promise.resolve(), loopDone]);
  ocrInitFor = ask;
  // Said at once, so the driver's next poll does not see the old engine as ready for this `ask`.
  ocrStart = ocrModel ? { phase: 'engine', start: {} } : { phase: 'model', received: 0, toDownload: 0 };
  const tracked: Promise<void> = before
    .catch(() => {})
    .then(() => startOcr(ask))
    .finally(() => {
      if (ocrInit === tracked) ocrInit = null;
    });
  ocrInit = tracked;
  return tracked;
}

async function startOcr(ask: OcrBackendChoice): Promise<void> {
  if (ocr && ocrBuiltFor === ask) return;
  const t0 = performance.now();
  let model: LoadedModel;
  let start: OcrStartInfo;
  if (ocrModel) {
    model = ocrModel;
    start = { modelSource: 'local', modelBytes: 0, modelMs: 0 };
  } else {
    ocrStart = { phase: 'model', received: 0, toDownload: 0 };
    try {
      const storage = (globalThis as { caches?: CacheStorage }).caches;
      if (storage) void dropOldModelCaches(storage);
      model = await loadOcrModel(
        {
          cache: storage ? cacheStorageModelCache(storage) : undefined,
          fetchBytes: httpFetchBytes(fetch.bind(globalThis)),
          sha256: webSha256,
        },
        (p) => Object.assign(ocrStart, { received: p.received, toDownload: p.total }),
      );
    } catch (e) {
      return ocrFailed('download', e);
    }
    ocrModel = model;
    start = {
      modelSource: model.source,
      modelBytes: model.downloaded,
      modelMs: Math.round(performance.now() - t0),
      ...(model.stored ? {} : { notStored: true }),
    };
    log(`OCR model from ${model.source} (${model.downloaded} bytes downloaded) in ${start.modelMs} ms`);
  }
  const t1 = performance.now();
  ocrStart = { phase: 'engine', start };
  try {
    if (ocr) {
      const old = ocr;
      ocr = null;
      ocrBuiltFor = null;
      await old.destroy().catch(() => {});
    }
    const wasmOnly = ask === 'wasm';
    const requested = wasmOnly ? ['wasm'] : requestedProviders(await isWebGpuAvailable());
    let fallback: string | undefined;
    const onFallback = (e: unknown) => (fallback = e instanceof Error ? e.message : String(e));
    let service = await createEngine(model, requested, onFallback);
    // WebGPU really runs (requested, device created, no session fell back): check it reads like WASM before any frame
    // depends on it (lib/ocr-backend.ts, start-up self-check). A WASM engine is only read once, as a warm-up.
    const onGpu = requested.includes('webgpu') && !fallback && gpuDeviceCreated();
    const { image, cjk } = checkImage();
    let firstRunFailed: string | undefined;
    let warmUpRead: string;
    /** The WASM engine the check compared with: kept when WebGPU fails the check, so no third build is needed. */
    let reference: PaddleOcrService | undefined;
    let referenceRead: string[] | undefined;
    try {
      const read = await readCheck(service, image);
      warmUpRead = read.join(' ');
      if (onGpu) {
        if (CHECK_AGAINST_WASM) {
          const tc = performance.now();
          try {
            reference = await createEngine(model, ['wasm'], () => {});
            referenceRead = await readCheck(reference, image);
            start.checkMs = Math.round(performance.now() - tc);
          } catch (e) {
            // WASM could not be built for the comparison: judge against the expected text instead.
            log(`Self-check: no WASM reference (${e instanceof Error ? e.message : String(e)})`);
            await reference?.destroy().catch(() => {});
            reference = undefined;
          }
        }
        const verdict = judgeSelfCheck({ read, wasm: referenceRead, cjk });
        start.check = `WebGPU against ${verdict.against === 'wasm' ? 'WASM' : 'the expected text'}: ${verdict.ok ? 'passed' : 'failed'} (${cjk ? `Chinese ${verdict.scores.cjk}, ` : 'Chinese skipped: no CJK font, '}Latin ${verdict.scores.latin})`;
        log(
          `Self-check: ${start.check}; WebGPU read "${warmUpRead}"${referenceRead ? `, WASM read "${referenceRead.join(' ')}"` : ''}`,
        );
        if (!verdict.ok) throw new Error(`self-check ${verdict.why}`);
      }
    } catch (e) {
      // Rebuild on WASM alone: a WebGPU engine that fails or misreads its first run would do so on every frame.
      if (!requested.includes('webgpu')) throw e;
      firstRunFailed = e instanceof Error ? e.message : String(e);
      log(`WebGPU failed its first run (${firstRunFailed}); rebuilding OCR on WASM`);
      await service.destroy().catch(() => {});
      if (reference && referenceRead) {
        service = reference;
        warmUpRead = referenceRead.join(' ');
      } else {
        service = await createEngine(model, ['wasm'], onFallback);
        warmUpRead = (await readCheck(service, image)).join(' ');
      }
      reference = undefined;
    } finally {
      if (reference) await reference.destroy().catch(() => {});
    }
    const settled = firstRunFailed ? ['wasm'] : resolvedProviders(service);
    const facts = {
      requested,
      wasmOnly,
      gpuDevice: gpuDeviceCreated(),
      sessionFallback: fallback,
      firstRunFailed,
    };
    const used = backendInUse(facts);
    const gpuFailed = gpuFailureOf(facts);
    ocr = service;
    ocrBuiltFor = ask;
    ocrInfo.backend = used.backend;
    ocrInfo.providers = settled.join(',');
    ocrInfo.gpuNote = used.gpuNote;
    if (used.backend === 'webgpu') watchGpuDevice();
    start.engineMs = Math.round(performance.now() - t1);
    ocrStart = {
      phase: 'ready',
      start,
      backend: used.backend,
      providers: ocrInfo.providers,
      ...(used.gpuNote ? { gpuNote: used.gpuNote } : {}),
      warmUpRead,
      asked: ask,
      ...(gpuFailed ? { gpuFailed } : {}),
    };
    log(`OCR ready on ${used.backend} (requested ${requested.join(',')}${used.gpuNote ? `; ${used.gpuNote}` : ''})`);
  } catch (e) {
    return ocrFailed('engine', e);
  }
}

/** `ocr-init`: start the engine for `ask` unless one built for it is ready or starting, and say where it is. */
function ocrInitState(start: boolean, ask: OcrBackendChoice = 'auto'): OcrInitState {
  if (start && !ocrSettled(ask)) void initOcr(ask).catch(() => {});
  return structuredClone(ocrStart);
}

/** Set when the WebGPU device the engine runs on was lost (driver reset, GPU switch): why, developer English. */
let gpuLost: string | undefined;

/** Watches the WebGPU device of a freshly built engine: its `lost` promise resolves when the GPU goes away. */
function watchGpuDevice(): void {
  gpuLost = undefined;
  const device = (ort.env.webgpu as { device?: unknown }).device as
    { lost?: Promise<{ reason?: string; message?: string }> } | undefined;
  if (!device || typeof (device as { then?: unknown }).then === 'function') return;
  void device.lost?.then((info) => {
    // A device destroyed on purpose, or one an engine no longer runs on, is not a failure.
    if (info?.reason === 'destroyed' || ocrInfo.backend !== 'webgpu') return;
    gpuLost = `${info?.reason ?? 'unknown'}${info?.message ? `: ${info.message}` : ''}`;
    log(`WebGPU device lost (${gpuLost})`);
  });
}

/**
 * Rebuilds the engine on WASM in the middle of a scan, once (see `readFrameWithFallback` in lib/ocr-backend.ts), and
 * records when and why for the diagnostic line. Resolves with an error message when it could not.
 */
async function switchToWasm(reason: string, vt: number): Promise<string | undefined> {
  if (scan.backendSwitch) return scan.backendSwitch.failed ?? 'already switched to WASM once in this scan';
  const t0 = performance.now();
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const record: BackendSwitch = { videoSecond: round1(vt), scanSecond: round1((t0 - scan.wallStart) / 1000), reason };
  scan.backendSwitch = record;
  log(`${reason}; rebuilding OCR on WASM at video second ${record.videoSecond}`);
  const old = ocr;
  ocr = null;
  ocrBuiltFor = null;
  gpuLost = undefined;
  await old?.destroy().catch(() => {});
  try {
    if (!ocrModel) throw new Error('no model bytes kept');
    ocr = await createEngine(ocrModel, ['wasm'], () => {});
  } catch (e) {
    record.failed = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    // The next scan builds a new engine (`ocr-init`).
    ocrStart = { phase: 'idle' };
    return record.failed;
  }
  record.rebuildMs = Math.round(performance.now() - t0);
  ocrBuiltFor = 'wasm';
  ocrInfo.backend = 'wasm';
  ocrInfo.providers = 'wasm';
  ocrInfo.gpuNote = `WebGPU failed mid-scan: ${reason}`;
  // The next scan asks for WASM (the driver remembers the failure), and finds this engine ready for it.
  const { gpuFailed: _old, ...rest } = ocrStart;
  ocrStart = { ...rest, backend: 'wasm', providers: 'wasm', gpuNote: ocrInfo.gpuNote, asked: 'wasm' };
  return undefined;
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

/**
 * Geometry of the latest crop (C-02 diagnostics): stream frame, where the tab content sits in it (C-03), crop in stream
 * pixels, image fed to OCR.
 */
let lastGeom: { stream: Size; content: Rect; cropPx: Rect; ocrInput: Size } | undefined;

function drawCrop(): boolean {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || !settings) return false;
  // The region is percent of the viewport: map it through the rectangle the tab content occupies in the stream, which
  // has bars when the stream's aspect ratio differs from the viewport's (C-03).
  const stream = { width: vw, height: vh };
  const content = contentRectInStream(stream, settings.viewport);
  const { x: sx, y: sy, width: sw, height: sh } = cropInStream(settings.region, stream, settings.viewport);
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
  lastGeom = {
    stream,
    content,
    cropPx: { x: sx, y: sy, width: sw, height: sh },
    ocrInput: { width: dw, height: dh },
  };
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

/**
 * Opens the tab capture for scan `gen`. Returns false, holding nothing, when that scan was stopped or replaced while the
 * capture opened: a `stop` that arrives while `getUserMedia` is pending must not be overtaken by it.
 */
async function openStream(streamId: string, viewport: Size | undefined, gen: number): Promise<boolean> {
  // Cap at 1080p: Retina screens give a 4K stream, four times heavier and not needed for OCR. The cap has the
  // viewport's aspect ratio so Chrome has no reason to letterbox the tab (C-03); cropInStream copes if it still does.
  const limit = streamLimit(viewport);
  const got = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
        maxWidth: limit.width,
        maxHeight: limit.height,
        maxFrameRate: 30,
      },
    },
  } as any);
  if (!generations.isCurrent(gen)) {
    releaseCapture(got);
    return false;
  }
  stream = got;

  // Capturing the stream mutes the tab. The audio is not routed back to the speakers: fast-forwarded audio is only
  // annoying, and the tab gets its sound back when the stream is released (`releaseStream`, as soon as playback ends).

  video.srcObject = got;
  await video.play();
  // A stop (or a newer scan's stop) during `play` already released this stream.
  return generations.isCurrent(gen);
}

/**
 * Releases the tab capture: the tab gets its sound back and the capture indicator goes off. Idempotent. Called when
 * playback ends (`scanFinish`), before the OCR queue drains: the queued frames are already images.
 */
function releaseStream(): boolean {
  const had = releaseCapture(stream);
  stream = null;
  video.srcObject = null;
  return had;
}

async function stop(): Promise<Reply> {
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
  scan.active = false;
  // The scan's OCR loop exits at its next check, and reads nothing more: see ScanGenerations.
  generations.end();
  scan.queue = [];
  if (releaseStream()) log('Stopped');
  return { ok: true, data: null };
}

// ---------- Pre-scan: fast-forward the video, collect every subtitle with timestamps ----------

/** A queued frame. `cadence`: snapped by the minimum cadence with no change in the region (dropped first when full). */
type Shot = { blob: Promise<Blob>; vt: number; cadence?: boolean };
const SCAN_TICK_MS = 33;
/** OCR times kept to estimate the queue backlog (the median of the latest ones). */
const RECENT_OCR = 20;
/**
 * How long after the latest change snap put off the region still counts as changing faster than OCR reads. Longer than
 * the gaps between put-off stretches (the queue drains under CHANGE_BACKLOG_LIMIT_SECONDS for a moment), so the pace
 * does not swing between its two rules.
 */
const OUTPACE_MEMORY_MS = 3_000;
let scanTimer: ReturnType<typeof setInterval> | null = null;
/** Each scan's OCR loop reads only while its scan is the current one (lib/messages.ts). */
const generations = new ScanGenerations();
/** Settles when the latest OCR loop has exited. Never rejects. */
let loopDone: Promise<void> = Promise.resolve();
/** How long `scan-start` waits for a stopped scan's loop to finish its last read before starting the new one. */
const LOOP_EXIT_WAIT_MS = 5_000;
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
  /** Wall clock (performance.now) at the last snap, to space change snaps when the queue is long. */
  lastSnapWall: null as number | null,
  /** Snaps by reason (B-02): the region changed, or the minimum cadence fired with no change. */
  snapsByChange: 0,
  snapsByCadence: 0,
  /** Cadence snaps dropped because the OCR queue was long (counted once per stretch of dropped ticks). */
  cadenceSkipped: 0,
  cadenceSkipping: false,
  /** Change snaps put off because the OCR queue was long: ticks in all, and stretches of them. */
  changeThrottledTicks: 0,
  changeThrottled: 0,
  changeThrottling: false,
  /** Wall clock (performance.now) of the latest change snap put off, for the pace (`changesOutpaceOcr`). */
  lastThrottledWall: null as number | null,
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
  /** Longest the OCR queue got (C-02). */
  maxQueue: 0,
  /** Frames dropped because the queue was at its cap (`pushBounded`). */
  queueDropped: 0,
  /** Capture stream size, kept when the stream is released at the end of playback (the result reports it later). */
  streamSize: '',
  /** OCR calls that threw, in all and in a row on WASM (lib/ocr-backend.ts `readFrameWithFallback`). */
  failureCounts: { failures: 0, inARow: 0 } as FrameFailures,
  /** The engine moved from WebGPU to WASM during this scan. */
  backendSwitch: undefined as BackendSwitch | undefined,
  /** OCR failed for good (WASM too): the scan ended with `error` and the driver reports an OCR error. */
  ocrFailed: false,
  /** The image OCR read last, kept for the popup's "save the crop" button (C-02). Never sent off the machine. */
  lastOcrImage: undefined as Blob | undefined,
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
  let cadence = false;
  if (!settings?.snapEveryMs) {
    const d = snapDecision({
      gray: g,
      lastGray: scan.lastSnapGray,
      w: THUMB_W,
      h: THUMB_H,
      vt,
      lastVt: scan.lastSnapVt,
      backlog: backlogSeconds(scan.queue.length, scan.ocrMs.slice(-RECENT_OCR)),
      wallMs: performance.now(),
      lastWallMs: scan.lastSnapWall,
      ocrMs: medianOcrMs(scan.ocrMs.slice(-RECENT_OCR)),
    });
    snap = d.snap;
    cadence = d.reason === 'cadence';
    if (d.reason === 'change') scan.snapsByChange++;
    else if (d.reason === 'cadence') scan.snapsByCadence++;
    if (d.reason === 'cadence-skipped' && !scan.cadenceSkipping) scan.cadenceSkipped++;
    scan.cadenceSkipping = d.reason === 'cadence-skipped';
    if (d.reason === 'change-throttled') {
      scan.changeThrottledTicks++;
      scan.lastThrottledWall = performance.now();
      if (!scan.changeThrottling) scan.changeThrottled++;
    }
    scan.changeThrottling = d.reason === 'change-throttled';
  }
  if (snap) {
    const copy = new OffscreenCanvas(crop.width, crop.height);
    copy.getContext('2d')!.drawImage(crop, 0, 0);
    // Bounded (MAX_OCR_QUEUE): the pace keeps the queue short, but a backend slower than 1x video could grow it without
    // limit over a long episode. When full, the oldest cadence snap goes first.
    const shot: Shot = { blob: copy.convertToBlob({ type: 'image/jpeg', quality: 0.92 }), vt, cadence };
    if (pushBounded(scan.queue, shot)) scan.queueDropped++;
    scan.maxQueue = Math.max(scan.maxQueue, scan.queue.length);
    scan.frames++;
    scan.lastSnapGray = g;
    scan.lastSnapVt = vt;
    scan.lastSnapWall = performance.now();
  }
}

/** Cloud OCR facts for the diagnostic line (experiment). */
const cloud = {
  requests: 0,
  failures: 0,
  retries: 0,
  frames: 0,
  inTokens: 0,
  outTokens: 0,
  ms: [] as number[],
  lastError: '',
  /** Frames read on the machine because Gemini refused their batch, or after it gave up. */
  localFrames: 0,
  /** Video second at which the rest of the scan went to the local engine, if it did. */
  gaveUpAt: undefined as number | undefined,
};

const localCanvas = new OffscreenCanvas(1, 1);
const localCtx = localCanvas.getContext('2d')!;

/** Reads one queued frame with the local engine (cloud OCR fallback). Undefined when it could not be read. */
async function readLocally(shot: Shot): Promise<{ items: Item[]; height: number } | undefined> {
  try {
    const bmp = await createImageBitmap(await shot.blob);
    localCanvas.width = bmp.width;
    localCanvas.height = bmp.height;
    localCtx.drawImage(bmp, 0, 0);
    bmp.close();
    const t0 = performance.now();
    const items = await readText(localCanvas);
    scan.ocrMs.push(Math.round(performance.now() - t0));
    cloud.localFrames++;
    return { items, height: localCanvas.height };
  } catch (e) {
    console.error('[hardsub] frame could not be read on the machine', e);
    return undefined;
  }
}

/** Draws `bitmaps` as numbered strips separated by magenta bars into one JPEG, base64 without the prefix. */
async function stackStrips(bitmaps: ImageBitmap[]): Promise<{ image: string; blob: Blob }> {
  const w = LABEL_W + Math.max(...bitmaps.map((b) => b.width));
  const h = bitmaps.reduce((n, b) => n + b.height, 0) + STRIP_GAP * (bitmaps.length - 1);
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d')!;
  g.fillStyle = '#ff00ff';
  g.fillRect(0, 0, w, h);
  let y = 0;
  bitmaps.forEach((b, i) => {
    g.fillStyle = '#000';
    g.fillRect(0, y, LABEL_W, b.height);
    g.fillStyle = '#fff';
    g.font = `bold ${Math.min(28, Math.round(b.height * 0.5))}px sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(i + 1), LABEL_W / 2, y + b.height / 2);
    g.drawImage(b, LABEL_W, y);
    y += b.height + STRIP_GAP;
  });
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { image: btoa(bin), blob };
}

/** Sends one stacked image to the service worker, retrying rate limits and server errors a few times. */
async function cloudRead(image: string, count: number, gen: number): Promise<CloudOcrReply> {
  let last: CloudOcrReply = { ok: false, error: 'not sent' };
  for (let attempt = 0; attempt < CLOUD_TRIES; attempt++) {
    if (!generations.isCurrent(gen)) return { ok: false, error: 'the scan was stopped' };
    const msg: CloudOcrMsg = { to: 'bg', type: 'cloud-ocr', image, count };
    last = ((await browser.runtime.sendMessage(msg).catch((e: unknown) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }))) as CloudOcrReply | undefined) ?? { ok: false, error: 'no reply from the service worker' };
    cloud.requests++;
    if (last.ok) return last;
    const retryable =
      last.status === 429 || (last.status !== undefined && last.status >= 500) || last.status === undefined;
    if (!retryable) return last;
    if (attempt === CLOUD_TRIES - 1) break;
    cloud.retries++;
    const wait = last.ok ? 0 : Math.min(CLOUD_RETRY_MAX_MS, last.retryAfterMs ?? 1000 * 2 ** attempt);
    await new Promise((r) => setTimeout(r, wait));
  }
  return last;
}

/**
 * The OCR loop of a cloud OCR scan: takes the queued frames in batches of up to CLOUD_BATCH (a partial batch once its
 * oldest frame waited CLOUD_WAIT_MS, or once playback is over), keeps up to CLOUD_PARALLEL requests in flight, and
 * feeds the readings in video order. Returns false when scan `gen` was stopped or replaced.
 */
async function cloudOcrLoop(
  gen: number,
  useReading: (items: Item[], vt: number, height: number) => void,
): Promise<boolean> {
  type Batch = { shots: Shot[]; heights: number[]; widths: number[]; done: boolean; reply?: CloudOcrReply };
  const pending: Batch[] = [];
  let failuresInARow = 0;
  let oldestSince: number | null = null;
  while (generations.goesOn(gen, scan.active, scan.queue.length) || pending.length) {
    if (!generations.isCurrent(gen)) return false;
    // Feed finished batches, in order.
    while (pending[0]?.done) {
      const b = pending.shift()!;
      const r = b.reply!;
      if (!r.ok) {
        cloud.failures++;
        cloud.lastError = r.error;
        console.error('[hardsub] cloud OCR batch refused, reading it on the machine', r.error);
        if (++failuresInARow >= CLOUD_GIVE_UP_IN_A_ROW && cloud.gaveUpAt === undefined) {
          cloud.gaveUpAt = b.shots[0]?.vt ?? 0;
          log(`Cloud OCR: ${failuresInARow} batches refused in a row; reading the rest on the machine`);
        }
        // The same frames, in the same order, on the local engine: no stretch of video is lost.
        for (const shot of b.shots) {
          const got = await readLocally(shot);
          if (!generations.isCurrent(gen)) return false;
          if (got) useReading(got.items, shot.vt, got.height);
        }
        continue;
      }
      failuresInARow = 0;
      cloud.ms.push(r.ms);
      cloud.inTokens += r.inTokens ?? 0;
      cloud.outTokens += r.outTokens ?? 0;
      cloud.frames += b.shots.length;
      // Wall time per frame with CLOUD_PARALLEL requests at once: what the queue estimate and the pace work from.
      const perFrame = Math.max(1, Math.round(r.ms / (b.shots.length * CLOUD_PARALLEL)));
      b.shots.forEach((shot, i) => {
        scan.ocrMs.push(perFrame);
        const text = r.texts[i] ?? '';
        const items: Item[] = text
          ? [{ text, confidence: 1, box: { x: 0, y: 0, width: b.widths[i]!, height: b.heights[i]! } }]
          : [];
        useReading(items, shot.vt, b.heights[i]!);
      });
    }
    // Gemini gave up: once the batches in flight are fed, read what is left on the machine, frame by frame.
    if (cloud.gaveUpAt !== undefined) {
      if (pending.length) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      const shot = scan.queue.shift();
      if (!shot) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      const got = await readLocally(shot);
      if (!generations.isCurrent(gen)) return false;
      if (got) useReading(got.items, shot.vt, got.height);
      continue;
    }
    const queued = scan.queue.length;
    if (queued && oldestSince === null) oldestSince = performance.now();
    const due =
      queued >= CLOUD_BATCH ||
      (queued > 0 && (!scan.active || performance.now() - (oldestSince ?? performance.now()) >= CLOUD_WAIT_MS));
    if (pending.length < CLOUD_PARALLEL && due) {
      const shots = scan.queue.splice(0, CLOUD_BATCH);
      oldestSince = scan.queue.length ? performance.now() : null;
      const batch: Batch = { shots, heights: [], widths: [], done: false };
      pending.push(batch);
      void (async () => {
        try {
          const bitmaps: ImageBitmap[] = [];
          for (const shot of shots) bitmaps.push(await createImageBitmap(await shot.blob));
          batch.heights = bitmaps.map((b) => b.height);
          batch.widths = bitmaps.map((b) => b.width);
          const { image, blob } = await stackStrips(bitmaps);
          bitmaps.forEach((b) => b.close());
          scan.lastOcrImage = blob;
          batch.reply = await cloudRead(image, shots.length, gen);
        } catch (e) {
          batch.reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
        batch.done = true;
      })();
      continue;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return generations.isCurrent(gen);
}

/** The cloud OCR part of the diagnostic line, or undefined when the scan read on the machine. */
function cloudNote(): string | undefined {
  if (!cloud.requests && !cloud.frames) return undefined;
  const p50 = pct(cloud.ms, 50);
  return `Cloud OCR (experiment): ${cloud.frames} frames in ${cloud.ms.length} batches of up to ${CLOUD_BATCH}, ${cloud.requests} requests (${cloud.retries} retried, ${cloud.failures} batches refused${cloud.lastError ? `, last error: ${cloud.lastError}` : ''}), ${p50} ms per request (p50), ${cloud.inTokens} tokens in, ${cloud.outTokens} out; ${cloud.localFrames} frames read on the machine instead${cloud.gaveUpAt !== undefined ? `, all of them from video second ${cloud.gaveUpAt.toFixed(1)} on` : ''}.`;
}

/**
 * Reads the queued frames of scan `gen` until it is done, then builds its result. Exits without touching `scan` as soon
 * as `gen` is no longer the current scan (stopped, or replaced by a new `scan-start`), so two loops never share it.
 */
async function scanOcrLoop(gen: number): Promise<void> {
  const s = settings!;
  const work = new OffscreenCanvas(1, 1);
  const ctx = work.getContext('2d')!;
  /** One reading put to use: the same steps for a frame read now and for one held by the empty-read watch. */
  const useReading = (items: Item[], vt: number, height: number) => {
    let kept = items.filter((it) => it.confidence >= s.minConfidence && CJK.test(it.text));
    scan.readings.push({ vt, items: kept.map((it) => withBandPosition(it, height)) });
    if (s.dropWatermark) kept = watermark.filter(kept, vt).kept;
    scan.lines.feed(readingText(kept), vt);
  };
  // WebGPU failing inside the OCR library reads nothing and throws nothing (lib/ocr-backend.ts, EmptyReadWatch).
  type Held = { vt: number; blob: Blob; height: number };
  const emptyWatch = new EmptyReadWatch<Held, Item[]>();
  let watchVt = 0;
  const again = new OffscreenCanvas(1, 1);
  const againCtx = again.getContext('2d')!;
  const watchHooks: EmptyWatchHooks<Held, Item[]> = {
    onGpu: () => ocrInfo.backend === 'webgpu',
    isEmpty: (items) => items.length === 0,
    selfCheck: async () => {
      try {
        const { image, cjk } = checkImage();
        const verdict = judgeSelfCheck({ read: await readCheck(ocr!, image), cjk });
        log(`Self-check again after empty reads: ${verdict.ok ? 'passed' : `failed, ${verdict.why}`}`);
        return verdict.ok ? undefined : (verdict.why ?? 'failed');
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },
    switchToWasm: (reason) =>
      generations.isCurrent(gen) ? switchToWasm(reason, watchVt) : Promise.resolve('the scan was stopped'),
    reread: async (f) => {
      if (!generations.isCurrent(gen)) return undefined;
      try {
        const bmp = await createImageBitmap(f.blob);
        again.width = bmp.width;
        again.height = bmp.height;
        againCtx.drawImage(bmp, 0, 0);
        bmp.close();
        return await readText(again);
      } catch (e) {
        console.error('[hardsub] held frame could not be read again on WASM', e);
        return undefined;
      }
    },
  };
  // EXPERIMENT (lib/cloud-ocr.ts): Gemini reads the frames in batches; the local engine reads none.
  if (s.cloudOcr && !(await cloudOcrLoop(gen, useReading))) return;
  while (!s.cloudOcr && generations.goesOn(gen, scan.active, scan.queue.length)) {
    const shot = scan.queue.shift();
    if (!shot) {
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    let blob: Blob;
    try {
      blob = await shot.blob;
      const bmp = await createImageBitmap(blob);
      work.width = bmp.width;
      work.height = bmp.height;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
    } catch (e) {
      // Not an OCR failure: the frame could not be encoded or decoded. Dropped, as before.
      console.error('[hardsub] frame could not be decoded', e);
      continue;
    }
    if (!generations.isCurrent(gen)) return;
    // The frame stays in `work` until it has been read, through a move to WASM if WebGPU fails on it.
    let readMs = 0;
    const out = await readFrameWithFallback(
      {
        read: async () => {
          const t0 = performance.now();
          const items = await readText(work);
          readMs = Math.round(performance.now() - t0);
          return items;
        },
        onGpu: () => ocrInfo.backend === 'webgpu',
        gpuLost: () => gpuLost,
        switchToWasm: (reason) =>
          generations.isCurrent(gen) ? switchToWasm(reason, shot.vt) : Promise.resolve('the scan was stopped'),
      },
      scan.failureCounts,
    );
    // Stopped while this frame was read: the reading belongs to no scan.
    if (!generations.isCurrent(gen)) return;
    if (!out.ok) {
      console.error('[hardsub] OCR error during scan', out.error);
      if (out.fatal) {
        ocrFatal(out.error);
        break;
      }
      continue;
    }
    scan.ocrMs.push(readMs);
    scan.lastOcrImage = blob;
    watchVt = shot.vt;
    // A control scan snaps every tick: every frame counts as changed there.
    const watched = await emptyWatch.take(
      { vt: shot.vt, blob, height: work.height },
      out.value,
      !shot.cadence,
      watchHooks,
    );
    if (!generations.isCurrent(gen)) return;
    if (!watched.ok) {
      console.error('[hardsub] OCR error during scan', watched.error);
      ocrFatal(watched.error);
      break;
    }
    for (const r of watched.readings) useReading(r.value, r.frame.vt, r.frame.height);
  }
  // A stopped scan has no end-of-scan step: the next scan, if any, owns `scan` now.
  if (!generations.isCurrent(gen)) return;
  // Empty readings still held at the end are used as read.
  for (const r of emptyWatch.flush()) useReading(r.value, r.frame.vt, r.frame.height);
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
    changeThrottled: scan.changeThrottled,
    changeThrottledTicks: scan.changeThrottledTicks,
    queueAtEnd: scan.queueAtEnd,
    backlogAtEnd: Math.round(scan.backlogAtEnd * 10) / 10,
    droppedByBand: scan.droppedByBand,
    pageNote: scan.pageNote,
    ocrP50: pct(scan.ocrMs, 50),
    ocrP90: pct(scan.ocrMs, 90),
    stream: scan.streamSize || `${video.videoWidth}x${video.videoHeight}`,
    ocrInput: `${crop.width}x${crop.height}`,
    // Logos the filter trusted, so one-character fragments of them can be dropped (C-05).
    logos: s.dropWatermark ? watermark.logos : undefined,
    cloudNote: cloudNote(),
  };
  scan.phase = 'done';
  log('Scan finished ' + JSON.stringify({ ...scan.result, captions: scan.captions.length }));
  // Normally released when playback ended (`scanFinish`); a no-op then.
  releaseStream();
}

/** The reply of a `scan-start` overtaken by a `stop` (or a newer `scan-start`) while it awaited. Holds nothing open. */
const OVERTAKEN: Reply = { ok: false, error: 'The scan was stopped while it started', code: 'stopped' };

async function scanStart(streamId: string, s: Settings): Promise<Reply> {
  await stop();
  // This scan's generation from the start: a `stop` that arrives during any await below ends it, and each await is
  // followed by a check, so the capture never opens (or stays open) after the stop (see ScanGenerations).
  const gen = generations.begin();
  settings = s;
  // The driver started OCR before asking for the stream ID (`ocr-init`), so this is normally instant. Start it here
  // too in case this document was recreated since: the stream ID expires within seconds, so open the stream first.
  if (!(await openStream(streamId, s.viewport, gen))) return OVERTAKEN;
  // A stopped scan's loop may still be in its last `recognize` on the same engine: let it finish first (bounded, so a
  // hung read cannot block the scan forever).
  await Promise.race([loopDone, new Promise((r) => setTimeout(r, LOOP_EXIT_WAIT_MS))]);
  // Whoever ended this generation (a stop, or a newer scan-start's stop) has released the stream.
  if (!generations.isCurrent(gen)) return OVERTAKEN;
  try {
    await initOcr(s.ocrBackend);
  } catch (e) {
    if (!generations.isCurrent(gen)) return OVERTAKEN;
    await stop();
    const failure = ocrStart.failure ?? 'engine';
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { replyCode: `ocr-${failure}` });
  }
  if (!generations.isCurrent(gen)) return OVERTAKEN;
  // Control scan: flag a watermark only once it has stayed for 10 s of video (see WatermarkFilter).
  watermark = new WatermarkFilter(3, s.snapEveryMs ? CONTROL_WATERMARK_SPAN_S : 0);
  Object.assign(cloud, {
    requests: 0,
    failures: 0,
    retries: 0,
    frames: 0,
    inTokens: 0,
    outTokens: 0,
    ms: [],
    lastError: '',
  });
  Object.assign(scan, {
    active: true,
    phase: 'scanning',
    queue: [],
    frames: 0,
    lines: new CaptionBuilder(),
    captions: [],
    lastSnapGray: null,
    lastSnapVt: null,
    lastSnapWall: null,
    snapsByChange: 0,
    snapsByCadence: 0,
    cadenceSkipped: 0,
    cadenceSkipping: false,
    changeThrottledTicks: 0,
    changeThrottled: 0,
    changeThrottling: false,
    lastThrottledWall: null,
    queueAtEnd: 0,
    backlogAtEnd: 0,
    pendingTicks: 0,
    clock: null,
    ocrMs: [],
    maxQueue: 0,
    queueDropped: 0,
    streamSize: '',
    failureCounts: { failures: 0, inARow: 0 },
    backendSwitch: undefined,
    ocrFailed: false,
    lastOcrImage: undefined,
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
  lastGeom = undefined;
  drawCrop();
  scanTimer = setInterval(scanTick, s.snapEveryMs || SCAN_TICK_MS);
  loopDone = scanOcrLoop(gen).catch((e) => console.error('[hardsub] OCR loop failed', e));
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
  // Playback is over and every queued frame is already an image: release the capture now, so the tab gets its sound
  // back and the capture indicator goes off while OCR drains the queue, not minutes later.
  if (video.videoWidth) scan.streamSize = `${video.videoWidth}x${video.videoHeight}`;
  releaseStream();
}

/**
 * OCR cannot go on (WebGPU failed and WASM failed too, or WASM keeps failing): end the scan with an error rather than
 * read nothing for the rest of the video. The queue is dropped; the loop then releases the stream as on any end, and
 * the driver stops the page and reports an OCR error (`ScanState.ocrFailed`).
 */
function ocrFatal(error: string): void {
  scan.ocrFailed = true;
  scan.error = `OCR failed mid-scan: ${error}`;
  log('Scan aborted: ' + scan.error);
  scanFinish();
  scan.queue = [];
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

/** Capture and OCR facts for the diagnostic line (C-02), from the latest crop and the frames read so far. */
function captureStats(): CaptureStats {
  return {
    ...lastGeom,
    ocrP50: percentile(scan.ocrMs, 50),
    ocrP90: percentile(scan.ocrMs, 90),
    ocrFrames: scan.ocrMs.length,
    backend: ocrInfo.backend,
    providers: ocrInfo.providers || undefined,
    gpuNote: ocrInfo.gpuNote,
    maxQueue: scan.maxQueue,
    queueDropped: scan.queueDropped,
    ocrFailures: scan.failureCounts.failures,
    ...(scan.backendSwitch ? { backendSwitch: { ...scan.backendSwitch } } : {}),
  };
}

/** The image OCR read last, as a data URL (the popup saves it to disk). Null before any frame was read. */
async function lastOcrImage(): Promise<Reply> {
  const blob = scan.lastOcrImage;
  if (!blob) return { ok: true, data: null };
  const bmp = await createImageBitmap(blob);
  const size = { width: bmp.width, height: bmp.height };
  bmp.close();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  return { ok: true, data: { dataUrl, ...size } };
}

/** Median of the latest OCR times (ms), the speed the queue estimate uses. Undefined before any frame is read. */
function recentOcrMs(): number | undefined {
  const s = scan.ocrMs.slice(-RECENT_OCR).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : undefined;
}

function scanState(): ScanState {
  const videoSpan = (scan.phase === 'scanning' ? videoNow() : scan.videoEnd) - scan.videoStart;
  return {
    phase: scan.phase,
    frames: scan.frames,
    queued: scan.queue.length,
    captions: (scan.phase === 'done' ? scan.captions : scan.lines.captions).length,
    videoTime: Math.round(videoNow()),
    error: scan.error,
    ...(scan.ocrFailed ? { ocrFailed: true } : {}),
    result: scan.result,
    capture: captureStats(),
    backlog: backlogSeconds(scan.queue.length, scan.ocrMs.slice(-RECENT_OCR)),
    ocrMs: recentOcrMs(),
    framesPerVideoSecond: scan.clock && videoSpan >= 1 ? scan.frames / videoSpan : undefined,
    changesOutpaceOcr:
      scan.lastThrottledWall !== null && performance.now() - scan.lastThrottledWall < OUTPACE_MEMORY_MS,
  };
}

const self = { id: browser.runtime.id, base: browser.runtime.getURL('/') };

browser.runtime.onMessage.addListener((msg: OffscreenMsg | VideoTimeMsg, sender, sendResponse) => {
  // Only messages addressed here, from our own context with no tab (the service worker): lib/sender-policy.ts. No
  // reply otherwise, so a broadcast meant for another context is left to it.
  if (!checkOffscreenSender(msg, sender, self)) return;
  if (msg.type === 'vt') return void onVideoTime(msg);
  const run = async (): Promise<Reply> => {
    switch (msg.type) {
      case 'ocr-init':
        return { ok: true, data: ocrInitState(true, msg.backend) };
      case 'ocr-state':
        return { ok: true, data: ocrInitState(false) };
      case 'stop':
        return stop();
      case 'scan-start':
        return scanStart(msg.streamId, msg.settings);
      case 'scan-state':
        return { ok: true, data: scanState() };
      case 'last-ocr-image':
        return lastOcrImage();
    }
  };
  run()
    .then(sendResponse)
    .catch((e) => {
      console.error('[hardsub]', e);
      const code = (e as { replyCode?: unknown } | null)?.replyCode;
      sendResponse({
        ok: false,
        error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
        ...(typeof code === 'string' ? { code } : {}),
      });
    });
  return true;
});

log('Offscreen document loaded');
