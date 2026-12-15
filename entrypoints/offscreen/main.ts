import * as ort from 'onnxruntime-web';
import { PaddleOcrService, isWebGpuAvailable } from 'ppu-paddle-ocr/web';
import { browser } from 'wxt/browser';
import {
  createZhViTranslator,
  describeReport,
  probeTranslator,
  similarity,
  type OffscreenMsg,
  type Reply,
  type ScanCaption,
  type ScanResult,
  type ScanState,
  type Settings,
  type VideoTimeMsg,
  type ZhViTranslator,
} from '../../lib/messages';
import { WatermarkFilter } from '../../lib/watermark';

// Manifest V3 cấm tải code từ CDN: trỏ onnxruntime-web về bản WASM đóng gói trong extension.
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
    // Offscreen document không có giao diện, nên không cần nhường main thread giữa các lần suy luận.
    const service = new PaddleOcrService({ recognition: { mainThreadYieldMs: 0 } } as any);
    await service.initialize();
    ocr = service;
    ocrInfo.initMs = Math.round(performance.now() - t0);
  })();
  return ocrInit;
}

/** Một lượt OCR. Trả về các đoạn chữ và thời gian từng pha (pha tách chỉ có khi bật splitPhases). */
async function readText(frame: OffscreenCanvas, split: boolean): Promise<{ items: Item[]; detMs?: number; recMs?: number }> {
  const svc = ocr as any;
  if (!split) {
    const r = await svc.recognize(frame, { flatten: true });
    return { items: r.results ?? [] };
  }
  const t0 = performance.now();
  const det = await svc.detect(frame);
  const t1 = performance.now();
  const boxes: Item['box'][] = det.boxes ?? [];
  if (boxes.length === 0) return { items: [], detMs: Math.round(t1 - t0), recMs: 0 };
  // recognizeBoxes đọc đúng khung được đưa, không tự nới: nới thêm 15% chiều cao để không cắt nét chữ.
  const padded = boxes
    .map((b) => {
      const p = Math.round(b.height * 0.15);
      const x = Math.max(0, b.x - p);
      const y = Math.max(0, b.y - p);
      return { x, y, width: Math.min(frame.width - x, b.width + 2 * p), height: Math.min(frame.height - y, b.height + 2 * p) };
    })
    .sort((a, b) => (Math.abs(a.y - b.y) > Math.min(a.height, b.height) / 2 ? a.y - b.y : a.x - b.x));
  const items: Item[] = await svc.recognizeBoxes(frame, padded);
  return { items, detMs: Math.round(t1 - t0), recMs: Math.round(performance.now() - t1) };
}

// ---------- Dịch (câu mới thắng) ----------

let translator: ZhViTranslator | null = null;
let translating = false;
let waiting: { id: number; text: string; tChange: number } | null = null;
const trMs: number[] = [];
const e2eMs: number[] = [];
let droppedTranslations = 0;

function requestTranslation(id: number, text: string, tChange: number): void {
  if (!translator) return;
  if (waiting) droppedTranslations++; // câu đang chờ bị câu mới thay
  waiting = { id, text, tChange };
  void pumpTranslations();
}

async function pumpTranslations(): Promise<void> {
  if (translating || !translator) return;
  translating = true;
  try {
    while (waiting) {
      const job = waiting;
      waiting = null;
      const t0 = performance.now();
      try {
        const vi = await translator.translate(job.text);
        const now = performance.now();
        const ms = Math.round(now - t0);
        trMs.push(ms);
        if (waiting) {
          droppedTranslations++; // về muộn: đã có câu mới hơn
        } else {
          e2eMs.push(Math.round(now - job.tChange));
          log(`   #${job.id} dịch: "${vi}" | dịch ${ms} ms, từ lúc thấy thay đổi ${Math.round(now - job.tChange)} ms`);
        }
      } catch (e) {
        console.error('[hardsub] Dịch lỗi', e);
      }
    }
  } finally {
    translating = false;
  }
}

// ---------- Trạng thái phiên chụp ----------

const video = document.getElementById('v') as HTMLVideoElement;
const crop = new OffscreenCanvas(1, 1);
const cropCtx = crop.getContext('2d', { willReadFrequently: true })!;
const SMALL_W = 64;
const SMALL_H = 16;
const small = new OffscreenCanvas(SMALL_W, SMALL_H);
const smallCtx = small.getContext('2d', { willReadFrequently: true })!;

let stream: MediaStream | null = null;
let audioCtx: AudioContext | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let settings: Settings | null = null;
let watermark = new WatermarkFilter();

let prevGray: Uint8Array | null = null;
let pendingSince: number | null = null; // thời điểm đầu tiên thấy vùng chọn thay đổi
let busy = false;
let lastText = '';
let seq = 0;

type Sample = { waitMs: number; ocrMs: number; totalMs: number; detMs?: number; recMs?: number };
let samples: Sample[] = [];
let lastSummary = 0;
const counters = { ticks: 0, ocrRuns: 0, sameText: 0, empty: 0, forced: 0 };

/** Ngưỡng khác biệt trung bình trên mỗi điểm ảnh (thang 0 đến 255) để coi là "vùng chọn đã đổi". */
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
  // Thu nhỏ trước khi OCR: thời gian OCR tăng theo số pixel, còn chữ phụ đề thì thừa độ phân giải.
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

function tick(): void {
  if (!settings || !drawCrop()) return;
  counters.ticks++;
  const now = performance.now();
  const g = grayOfCrop();
  const changed = !prevGray || meanDiff(g, prevGray) > DIFF_THRESHOLD;
  prevGray = g;

  if (changed) pendingSince ??= now;
  if (pendingSince === null || busy) return;

  // Hình còn đang đổi: chờ, nhưng không quá maxWaitMs. Nền video chuyển động liên tục
  // sẽ không bao giờ "đứng yên", nên phải có trần.
  const waited = now - pendingSince;
  if (changed && waited < settings.maxWaitMs) return;
  if (changed) counters.forced++;

  const tChange = pendingSince;
  pendingSince = null;
  void runOcr(tChange, now);
}

async function runOcr(tChange: number, tStable: number): Promise<void> {
  if (!ocr || !settings) return;
  const s = settings;
  busy = true;
  const id = ++seq;
  counters.ocrRuns++;
  try {
    // Chụp riêng một bản của vùng crop: vòng lặp vẫn tiếp tục vẽ lên `crop` trong lúc OCR chạy.
    const frame = new OffscreenCanvas(crop.width, crop.height);
    frame.getContext('2d')!.drawImage(crop, 0, 0);
    const t0 = performance.now();
    const { items, detMs, recMs } = await readText(frame, s.splitPhases);
    const t1 = performance.now();

    let kept = items.filter((it) => it.confidence >= s.minConfidence && CJK.test(it.text));
    if (s.dropWatermark) {
      const r = watermark.filter(kept);
      kept = r.kept;
      for (const k of r.learned) log(`Nhận ra watermark, từ giờ bỏ các đoạn bắt đầu bằng "${k}"`);
    }
    const text = kept.map((it) => it.text.trim()).join('');
    const sample: Sample = {
      waitMs: Math.round(tStable - tChange),
      ocrMs: Math.round(t1 - t0),
      totalMs: Math.round(t1 - tChange),
      detMs,
      recMs,
    };
    const phases = detMs === undefined ? '' : ` (phát hiện ${detMs} + nhận dạng ${recMs})`;

    if (text === lastText) {
      text ? counters.sameText++ : counters.empty++;
    } else {
      lastText = text;
      if (text) {
        samples.push(sample);
        const conf = Math.min(...kept.map((k) => k.confidence)).toFixed(2);
        log(`#${id} "${text}" | chờ ${sample.waitMs} ms, OCR ${sample.ocrMs} ms${phases}, tổng ${sample.totalMs} ms | tin cậy thấp nhất ${conf}`);
        if (s.translate) requestTranslation(id, text, tChange);
      } else {
        log(`#${id} (phụ đề biến mất) | OCR ${sample.ocrMs} ms${phases}`);
      }
    }
  } catch (e) {
    console.error('[hardsub] OCR lỗi', e);
  } finally {
    busy = false;
    maybeSummary();
  }
}

function pct(xs: (number | undefined)[], p: number): number {
  const s = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

/** p50 = trung vị: một nửa số câu nhanh hơn mức này. p90: 90% số câu nhanh hơn mức này. */
function summaryText(): string {
  const row = (name: string, xs: (number | undefined)[]) => `  ${name}: p50 ${pct(xs, 50)} ms, p90 ${pct(xs, 90)} ms`;
  const lines = [
    `TỔNG KẾT sau ${samples.length} câu`,
    row('Chờ hình ổn định', samples.map((s) => s.waitMs)),
    row('OCR', samples.map((s) => s.ocrMs)),
  ];
  if (samples.some((s) => s.detMs !== undefined)) {
    lines.push(row('  trong đó phát hiện chữ', samples.map((s) => s.detMs)));
    lines.push(row('  trong đó nhận dạng chữ', samples.map((s) => s.recMs)));
  }
  lines.push(row('Thấy thay đổi đến có chữ', samples.map((s) => s.totalMs)));
  if (trMs.length) {
    lines.push(row('Dịch', trMs));
    lines.push(row('Thấy thay đổi đến có bản dịch', e2eMs));
    const under = e2eMs.filter((x) => x < 500).length;
    lines.push(`  Tỉ lệ câu có bản dịch dưới 500 ms: ${Math.round((under / Math.max(1, e2eMs.length)) * 100)}% (${under}/${e2eMs.length})`);
    lines.push(`  Bản dịch bị bỏ vì câu mới đến trước: ${droppedTranslations}`);
  }
  lines.push(
    `  Lượt OCR: ${counters.ocrRuns}, trong đó ${counters.sameText} lượt chữ không đổi, ${counters.empty} lượt không có chữ, ${counters.forced} lượt chạy vì hết thời gian chờ`,
  );
  lines.push(`  Kích thước ảnh đưa vào OCR: ${crop.width}x${crop.height} px`);
  if (watermark.known.length) lines.push(`  Watermark đang bỏ: ${watermark.known.join(', ')}`);
  return lines.join('\n');
}

function maybeSummary(): void {
  const now = performance.now();
  if (now - lastSummary < 30_000 || samples.length === 0) return;
  lastSummary = now;
  log(summaryText());
}

// ---------- Bắt đầu, dừng ----------

async function openStream(streamId: string, withAudio: boolean): Promise<void> {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
        // Giới hạn ở 1080p: màn hình Retina cho stream 4K, nặng gấp bốn mà OCR không cần.
        maxWidth: 1920,
        maxHeight: 1080,
        maxFrameRate: 30,
      },
    },
  } as any);

  // Khi đã lấy stream thì tab mất tiếng: nối audio ra loa để người xem vẫn nghe được.
  // Lúc quét trước thì không nối, vì tiếng tua nhanh chỉ gây khó chịu.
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

  let translatorNote = 'tắt';
  translator = null;
  if (s.translate) {
    try {
      translator = await createZhViTranslator();
      translatorNote = 'tạo được trong offscreen document';
    } catch (e) {
      translatorNote = `KHÔNG tạo được trong offscreen document: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`;
    }
  }

  watermark = new WatermarkFilter();
  prevGray = null;
  pendingSince = null;
  lastText = '';
  samples = [];
  trMs.length = 0;
  e2eMs.length = 0;
  droppedTranslations = 0;
  waiting = null;
  Object.assign(counters, { ticks: 0, ocrRuns: 0, sameText: 0, empty: 0, forced: 0 });
  lastSummary = performance.now();
  drawCrop();
  timer = setInterval(tick, Math.round(1000 / s.fps));

  // Người dùng đóng tab hoặc Chrome ngắt stream.
  stream?.getVideoTracks()[0]?.addEventListener('ended', () => void stop());

  const info = {
    stream: `${video.videoWidth}x${video.videoHeight}`,
    'ảnh đưa vào OCR': `${crop.width}x${crop.height}`,
    webgpu: ocrInfo.webgpu,
    'khởi động OCR (ms)': ocrInfo.initMs,
    translator: translatorNote,
    settings: s,
  };
  log('Bắt đầu chụp ' + JSON.stringify(info));
  return { ok: true, data: info };
}

async function stop(): Promise<Reply> {
  if (timer) clearInterval(timer);
  timer = null;
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
  scan.active = false;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    if (samples.length) log(summaryText());
    log('Đã dừng');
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

/** Ảnh thu nhỏ của cả khung hình tab, để popup vẽ vùng chọn lên. */
async function frameThumb(): Promise<Reply> {
  if (!stream || !video.videoWidth) return { ok: false, error: 'Chưa chụp. Bấm Bắt đầu trước.' };
  const w = 920;
  const h = Math.round((video.videoHeight / video.videoWidth) * w);
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d')!.drawImage(video, 0, 0, w, h);
  const dataUrl = await blobToDataUrl(await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 }));
  return { ok: true, data: { dataUrl, lastText } };
}

function setSettings(s: Settings): Reply {
  if (!stream || !settings) return { ok: false, error: 'Chưa chụp.' };
  const fpsChanged = s.fps !== settings.fps;
  settings = s;
  prevGray = null; // buộc đọc lại với vùng mới
  if (fpsChanged && timer) {
    clearInterval(timer);
    timer = setInterval(tick, Math.round(1000 / s.fps));
  }
  drawCrop();
  log('Đổi cài đặt ' + JSON.stringify({ region: s.region, 'ảnh đưa vào OCR': `${crop.width}x${crop.height}` }));
  return { ok: true, data: { ocrInput: `${crop.width}x${crop.height}` } };
}


// ---------- Quét trước: tua nhanh video, thu toàn bộ phụ đề kèm mốc thời gian ----------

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
  /** Mọi lượt đọc thô, giữ lại để lọc theo vị trí sau khi quét xong. */
  readings: [] as { vt: number; items: (Item & { cy: number; h: number })[] }[],
  droppedByBand: 0,
  pageNote: undefined as string | undefined,
  result: undefined as ScanResult | undefined,
  error: undefined as string | undefined,
};

/** Thời gian của video tại lúc này, ngoại suy từ lần báo gần nhất của content script. */
function videoNow(): number {
  const c = scan.clock;
  if (!c) return 0;
  return c.t + ((performance.now() - c.at) / 1000) * c.rate;
}

function scanTick(): void {
  if (!scan.active || !scan.clock || !drawCrop()) return;
  const g = grayOfCrop();
  // Chụp mọi khung khác với khung vừa chụp, không chờ hình đứng yên. Khi tua 8x, một câu thoại dài 1 giây
  // chỉ tồn tại khoảng bốn nhịp, nên chờ thêm một hai nhịp là đủ để sót những câu ngắn nối sát nhau.
  // Khung chụp lúc chữ đang hiện dần có thể bị đọc sai, nhưng việc bỏ phiếu giữa các lần đọc sẽ loại nó.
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
  // Chọn bản đọc xuất hiện nhiều nhất làm chữ của câu: OCR hay dao động một hai ký tự giữa các khung hình.
  c.text = [...c.votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  scan.current = null;
  // Một ký tự lẻ chỉ thoáng qua dưới 0,4 giây là nhiễu (nét trong cảnh bị đọc thành chữ), không phải lời thoại.
  if (c.text.length <= 1 && c.end - c.start < 0.4) return;
  scan.captions.push({ start: c.start, end: c.end, text: c.text, reads: c.reads });
}

/**
 * Hai bản đọc có phải cùng một câu không. Chuỗi ngắn thì độ giống theo tỉ lệ không dùng được
 * ("拦佳她" và "拦住她" chỉ giống 67%), nên thêm luật: cùng độ dài và lệch đúng một ký tự là cùng câu.
 * Khác độ dài thì không gộp, vì "没事吧" rồi "没事" là hai câu thoại thật.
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
 * Phụ đề luôn nằm trên cùng một dải ngang của khung hình, còn watermark và chữ trong cảnh thì trôi lung tung.
 * Sau khi quét xong, tìm dải có nhiều chữ nhất rồi dựng lại danh sách câu chỉ từ các đoạn chữ nằm trong dải đó.
 */
function refineByBand(): void {
  const all = scan.readings.flatMap((r) => r.items);
  if (all.length < 20) return; // quá ít dữ liệu để tin vào một dải
  const BINS = 40;
  const hist = new Array<number>(BINS).fill(0);
  for (const it of all) hist[Math.min(BINS - 1, Math.floor(it.cy * BINS))]! += it.text.length;
  // Gộp hai ô liền nhau để một dải nằm vắt qua ranh giới ô không bị chia đôi.
  let best = 0;
  for (let i = 1; i < BINS - 1; i++) if (hist[i]! + hist[i + 1]! > hist[best]! + hist[best + 1]!) best = i;
  const inPeak = all.filter((it) => Math.abs(it.cy - (best + 1) / BINS) <= 1.5 / BINS);
  const heights = inPeak.map((it) => it.h).sort((a, b) => a - b);
  const lineH = heights[Math.floor(heights.length / 2)] ?? 0.1;
  const centre = inPeak.reduce((a, it) => a + it.cy * it.text.length, 0) / Math.max(1, inPeak.reduce((a, it) => a + it.text.length, 0));
  // Cho phép lệch một dòng rưỡi: phụ đề hai dòng vẫn được giữ.
  const tol = Math.max(0.05, lineH * 1.5);
  scan.captions = [];
  scan.current = null;
  for (const r of scan.readings) {
    const kept = r.items.filter((it) => Math.abs(it.cy - centre) <= tol);
    scan.droppedByBand += r.items.length - kept.length;
    feedReading(kept.map((it) => it.text.trim()).join(''), r.vt);
  }
  closeCaption(scan.videoEnd);
  log(`Lọc theo vị trí: dải phụ đề ở ${(centre * 100).toFixed(0)}% chiều cao vùng chọn, dung sai ${(tol * 100).toFixed(0)}%, bỏ ${scan.droppedByBand} đoạn chữ nằm ngoài dải`);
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
      const { items } = await readText(work, false);
      scan.ocrMs.push(Math.round(performance.now() - t0));
      let kept = items.filter((it) => it.confidence >= s.minConfidence && CJK.test(it.text));
      scan.readings.push({ vt: shot.vt, items: kept.map((it) => ({ ...it, cy: (it.box.y + it.box.height / 2) / work.height, h: it.box.height / work.height })) });
      if (s.dropWatermark) kept = watermark.filter(kept).kept;
      feedReading(kept.map((it) => it.text.trim()).join(''), shot.vt);
    } catch (e) {
      console.error('[hardsub] OCR lỗi khi quét', e);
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
  log('Quét xong ' + JSON.stringify({ ...scan.result, captions: scan.captions.length }));
  // Giải phóng stream: tab có tiếng trở lại.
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
  // Trang video phải báo đồng hồ gần như ngay. Im lặng 8 giây nghĩa là đoạn mã trong trang không chạy.
  const startedAt = scan.wallStart;
  setTimeout(() => {
    if (!scan.active || scan.wallStart !== startedAt) return;
    if (!scan.clock) scanAbort('Không nhận được đồng hồ của video từ trang sau 8 giây.');
    else if (scan.videoEnd - scan.videoStart < 0.5) scanAbort('Video không chạy: sau 8 giây đồng hồ của video vẫn đứng yên. Có thể tool đã chọn nhầm thẻ video.');
  }, 8000);
  log('Bắt đầu quét trước ' + JSON.stringify({ stream: `${video.videoWidth}x${video.videoHeight}`, 'ảnh đưa vào OCR': `${crop.width}x${crop.height}` }));
  return { ok: true, data: null };
}

/** Dừng chụp, để vòng OCR xử lý nốt hàng đợi. */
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
  log('Huỷ quét: ' + error);
  scanFinish();
}

function onVideoTime(msg: VideoTimeMsg): void {
  if (!scan.active) return;
  if (!scan.clock) {
    scan.videoStart = msg.t;
    // `rate` là tốc độ thật đo được ở từng nhịp (dùng để ngoại suy mốc thời gian), `req` mới là tốc độ được yêu cầu.
    scan.requestedRate = msg.req;
  }
  scan.clock = { t: msg.t, rate: msg.rate, at: performance.now() };
  scan.videoEnd = msg.t;
  if (msg.note) scan.pageNote = msg.note;
  if (msg.done) scanFinish();
}

function scanState(): ScanState {
  return { phase: scan.phase, frames: scan.frames, queued: scan.queue.length, captions: scan.captions.length, videoTime: Math.round(videoNow()), error: scan.error, result: scan.result };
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
      case 'translator-test': {
        const report = await probeTranslator('offscreen document');
        log(describeReport(report));
        return { ok: true, data: report };
      }
      case 'state':
        return { ok: true, data: { running: !!stream && scan.phase !== 'scanning', lastText, summary: samples.length ? summaryText() : '' } };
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

log('Offscreen document đã tải');
