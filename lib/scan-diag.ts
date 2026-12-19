// Capture and machine part of the scan's diagnostic line (C-02): what the capture stream looked like, where the crop
// fell in it, what OCR was fed and how fast it ran, and which OS and browser ran the scan. Pure and unit-tested; the
// offscreen document collects `CaptureStats`, lib/scan-driver.ts adds the page and machine facts and writes the line.

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Size {
  x: number;
  y: number;
}

/** How onnxruntime ran the OCR models: on the GPU through WebGPU, or on the CPU through WASM. */
export type OcrBackend = 'webgpu' | 'wasm';

/** Collected by the offscreen document while it scans, and handed to the service worker in `ScanState.capture`. */
export interface CaptureStats {
  /** Capture stream frame size (video.videoWidth x videoHeight) at the latest crop. */
  stream?: Size;
  /** The crop actually read from the stream, in stream pixels. */
  cropPx?: Rect;
  /** Size of the image fed to OCR (the crop after downscaling). */
  ocrInput?: Size;
  /** OCR time per frame in ms over the frames read so far. Absent before the first frame is read. */
  ocrP50?: number;
  ocrP90?: number;
  /** Frames OCR has read so far. */
  ocrFrames: number;
  backend?: OcrBackend;
  /** Execution providers onnxruntime was given, after the OCR library's own fallback (e.g. `webgpu,wasm`). */
  providers?: string;
  /** Longest the OCR queue got during the scan, in frames. */
  maxQueue: number;
}

/** OS and browser, already turned into short labels by `describeAgent`. */
export interface AgentInfo {
  os: string;
  browser: string;
}

/** Everything the capture and machine part of the line is built from. Any field may be missing. */
export interface ScanDiagInput {
  capture?: CaptureStats;
  /** The tab's viewport in CSS pixels (innerWidth x innerHeight of the frame holding the video). */
  viewport?: Size;
  /** The page's devicePixelRatio (screen scaling times page zoom). */
  dpr?: number;
  agent?: AgentInfo;
}

const UNKNOWN = '?';

/** Nearest-rank percentile (p in 0..100) of `xs`, or undefined when there is nothing to rank. */
export function percentile(xs: readonly number[], p: number): number | undefined {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return undefined;
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * s.length);
  return s[Math.max(0, rank - 1)];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function size(s: Size | undefined): string {
  return s && isNum(s.width) && isNum(s.height) ? `${Math.round(s.width)}x${Math.round(s.height)}` : UNKNOWN;
}

function rect(r: Rect | undefined): string {
  return r && isNum(r.x) && isNum(r.y) ? `${size(r)} at (${Math.round(r.x)}, ${Math.round(r.y)})` : UNKNOWN;
}

function ms(v: number | undefined): string {
  return isNum(v) ? `${Math.round(v)} ms` : UNKNOWN;
}

/** Drops trailing zeros: 1.5 -> "1.5", 2 -> "2", 1.25 -> "1.25". */
function ratio(v: number | undefined): string {
  return isNum(v) && v > 0 ? String(Math.round(v * 100) / 100) : UNKNOWN;
}

function backendLabel(c: CaptureStats | undefined): string {
  if (!c?.backend) return 'backend ?';
  const name = c.backend === 'webgpu' ? 'WebGPU' : 'WASM';
  return c.providers ? `${name} (providers ${c.providers})` : name;
}

/**
 * The capture and machine part of the diagnostic line, in plain English for the developer. Starts with a space so
 * it can be appended to the rest of the line. Missing values show as `?`, never as 0, so "not measured" cannot be
 * mistaken for a real reading.
 *
 * Example: ` Capture: stream 1920x1080, viewport 1272x554 CSS px at DPR 1.5, crop 1536x216 at (192, 777) stream px,
 * OCR input 1280x180. OCR: 120 ms per frame (p50), 300 ms (p90) over 412 frames, WebGPU, longest queue 14 frames.
 * Machine: Windows 11, Edge 131.0.2903.70.`
 */
export function formatScanDiag(input: ScanDiagInput): string {
  const c = input.capture;
  const capture =
    `Capture: stream ${size(c?.stream)}, viewport ${size(input.viewport)} CSS px at DPR ${ratio(input.dpr)}, ` +
    `crop ${rect(c?.cropPx)} stream px, OCR input ${size(c?.ocrInput)}.`;
  const frames = isNum(c?.ocrFrames) ? c.ocrFrames : 0;
  const times =
    frames > 0
      ? `${ms(c?.ocrP50)} per frame (p50), ${ms(c?.ocrP90)} (p90) over ${frames} frame${frames === 1 ? '' : 's'}`
      : 'no frame read';
  const queue = isNum(c?.maxQueue)
    ? `longest queue ${c.maxQueue} frame${c.maxQueue === 1 ? '' : 's'}`
    : 'longest queue ?';
  const ocr = `OCR: ${times}, ${backendLabel(c)}, ${queue}.`;
  const machine = `Machine: ${input.agent?.os || UNKNOWN}, ${input.agent?.browser || UNKNOWN}.`;
  return ` ${capture} ${ocr} ${machine}`;
}

/** The parts of `navigator.userAgentData` (and its high-entropy values) that `describeAgent` reads. */
export interface AgentHints {
  /** Low-entropy brands, e.g. `{ brand: 'Microsoft Edge', version: '131' }`. */
  brands?: ReadonlyArray<{ brand: string; version: string }>;
  /** High-entropy full versions, e.g. `{ brand: 'Google Chrome', version: '131.0.6778.86' }`. */
  fullVersionList?: ReadonlyArray<{ brand: string; version: string }>;
  /** `Windows`, `macOS`, `Linux`, `Chrome OS`... */
  platform?: string;
  /** High-entropy OS version. On Windows, 13 and above means Windows 11. */
  platformVersion?: string;
}

const BROWSERS: ReadonlyArray<[brand: string, label: string]> = [
  ['Microsoft Edge', 'Edge'],
  ['Google Chrome', 'Chrome'],
  ['Opera', 'Opera'],
  ['Brave', 'Brave'],
  ['Chromium', 'Chromium'],
];

function browserFromHints(h: AgentHints): string | undefined {
  for (const list of [h.fullVersionList, h.brands]) {
    if (!list?.length) continue;
    for (const [brand, label] of BROWSERS) {
      const hit = list.find((b) => b.brand === brand);
      if (hit) return hit.version ? `${label} ${hit.version}` : label;
    }
  }
  return undefined;
}

function osFromHints(h: AgentHints): string | undefined {
  const platform = h.platform?.trim();
  if (!platform) return undefined;
  const version = h.platformVersion?.trim();
  if (platform === 'Windows' && version) {
    // userAgentData reports the Windows "platform version", not the marketing name: 13+ is 11, 1 to 10 is 10.
    const major = Number(version.split('.')[0]);
    if (major >= 13) return `Windows 11 (platform ${version})`;
    if (major >= 1) return `Windows 10 (platform ${version})`;
    return `Windows 7 or 8 (platform ${version})`;
  }
  return version ? `${platform} ${version}` : platform;
}

function browserFromUa(ua: string): string | undefined {
  const edge = /\bEdg(?:e|A|iOS)?\/([\d.]+)/.exec(ua);
  if (edge) return `Edge ${edge[1]}`;
  const opera = /\bOPR\/([\d.]+)/.exec(ua);
  if (opera) return `Opera ${opera[1]}`;
  const chrome = /\bChrome\/([\d.]+)/.exec(ua);
  if (chrome) return `Chrome ${chrome[1]}`;
  const firefox = /\bFirefox\/([\d.]+)/.exec(ua);
  if (firefox) return `Firefox ${firefox[1]}`;
  return undefined;
}

function osFromUa(ua: string): string | undefined {
  // The user agent string is frozen: Windows 11 still says "Windows NT 10.0" and macOS says 10_15_7.
  const win = /Windows NT ([\d.]+)/.exec(ua);
  if (win) return `Windows NT ${win[1]} (from user agent, 10 and 11 look the same)`;
  const mac = /Mac OS X ([\d_.]+)/.exec(ua);
  if (mac) return `macOS (user agent says ${mac[1]!.replace(/_/g, '.')}, frozen)`;
  if (/CrOS/.test(ua)) return 'Chrome OS';
  if (/Android/.test(ua)) return 'Android';
  if (/Linux/.test(ua)) return 'Linux';
  return undefined;
}

/**
 * Short OS and browser labels. Prefers `navigator.userAgentData` (brands tell Edge from Chrome, and the high-entropy
 * platform version tells Windows 11 from 10); falls back to the user agent string field by field.
 */
export function describeAgent(hints: AgentHints | undefined, userAgent: string | undefined): AgentInfo {
  const ua = userAgent ?? '';
  return {
    os: (hints && osFromHints(hints)) || osFromUa(ua) || UNKNOWN,
    browser: (hints && browserFromHints(hints)) || browserFromUa(ua) || UNKNOWN,
  };
}

/**
 * `chrome.storage.session` item holding the image OCR read last in the latest scan (`CropImage`), for the popup's
 * "save the crop" button. Session storage stays in memory and is gone when the browser closes; the image never
 * leaves the machine (rule 4).
 */
export const SCAN_CROP_KEY = 'scanCrop';

/** The exact image fed to OCR for the most recent frame read, as the offscreen document encoded it. */
export interface CropImage {
  /** `data:image/jpeg;base64,...` */
  dataUrl: string;
  width: number;
  height: number;
  /** When the scan ended (ms since epoch). */
  at: number;
}

/** File name for a saved crop, local time: `scan-crop-20261219-153012.jpg`. */
export function cropFileName(image: Pick<CropImage, 'dataUrl' | 'at'>): string {
  const d = new Date(image.at);
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = Number.isFinite(d.getTime())
    ? `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
    : 'unknown';
  const mime = /^data:image\/([a-z+]+)[;,]/i.exec(image.dataUrl)?.[1]?.toLowerCase();
  const ext = mime === 'jpeg' ? 'jpg' : mime === 'png' || mime === 'webp' ? mime : 'img';
  return `scan-crop-${stamp}.${ext}`;
}
