/** Crop region, as a percentage of the tab capture frame (0 to 100). */
export type Region = { x: number; y: number; w: number; h: number };

export type Settings = {
  region: Region;
  /** Drop text segments with confidence below this. */
  minConfidence: number;
  /** Downscale the crop to at most this many pixels wide before OCR. */
  ocrMaxWidth: number;
  /** Drop text that repeats across many different lines (watermark). */
  dropWatermark: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  region: { x: 10, y: 72, w: 80, h: 20 },
  minConfidence: 0.8,
  ocrMaxWidth: 1280,
  dropWatermark: true,
};

/**
 * `start`, `stop`, `frame`, `set-settings`, `state`: open the tab capture stream so the popup can show a frame
 * for selecting the subtitle region.
 * `scan-*`: the pre-scan.
 */
export type Action =
  | { type: 'start'; tabId: number; settings: Settings }
  | { type: 'stop' }
  | { type: 'frame' }
  | { type: 'set-settings'; settings: Settings }
  | { type: 'state' }
  | { type: 'scan-start'; tabId: number; settings: Settings; rate: number; seconds: number }
  | { type: 'scan-stop' }
  | { type: 'scan-state' };

/** Popup -> background. */
export type PopupMsg = { to: 'bg' } & Action;

/** Background -> offscreen. `start` carries a stream ID instead of a tab ID. */
export type OffscreenMsg = { to: 'offscreen' } & (
  | { type: 'start'; streamId: string; settings: Settings }
  | { type: 'scan-start'; streamId: string; settings: Settings }
  | { type: 'scan-abort'; error: string }
  | Exclude<Action, { type: 'start' } | { type: 'scan-start' }>
);

/**
 * Video clock during the pre-scan. The video page sends it to the background (to: 'bg'),
 * which forwards it to offscreen (to: 'offscreen').
 */
export type VideoTimeMsg = {
  to: 'bg' | 'offscreen';
  type: 'vt';
  t: number;
  rate: number;
  req: number;
  done: boolean;
  note?: string;
};

/** One subtitle line captured by the pre-scan, with video timestamps (seconds). */
export type ScanCaption = { start: number; end: number; text: string; reads: number };

export type ScanResult = {
  /** Video page of the scan and when it finished. Filled in by the popup so results from different videos are not mixed. */
  url?: string;
  at?: number;
  captions: ScanCaption[];
  requestedRate: number;
  /** Measured real rate: video seconds elapsed per wall-clock second. */
  measuredRate: number;
  videoSeconds: number;
  scanWallSeconds: number;
  ocrWallSeconds: number;
  frames: number;
  /** Text segments dropped for lying outside the subtitle band (watermarks, scene text). */
  droppedByBand: number;
  /** Diagnostic note from the video page: real rate, page rate resets, buffer state. */
  pageNote?: string;
  ocrP50: number;
  ocrP90: number;
  stream: string;
  ocrInput: string;
};

export type ScanState = {
  phase: 'idle' | 'scanning' | 'ocr' | 'done';
  frames: number;
  queued: number;
  captions: number;
  videoTime: number;
  error?: string;
  result?: ScanResult;
};

/** Similarity of two strings from 0 to 1, based on Levenshtein distance. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[n]! / Math.max(m, n);
}

export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
