import type { Caption } from './captions';
import type { CaptureStats } from './scan-diag';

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
  /**
   * Control scan (B-01): snap the region every this many ms whether or not it changed. Absent in normal scans, which
   * snap only when the region changes.
   */
  snapEveryMs?: number;
};

export const DEFAULT_SETTINGS: Settings = {
  region: { x: 10, y: 72, w: 80, h: 20 },
  minConfidence: 0.8,
  ocrMaxWidth: 1280,
  dropWatermark: true,
};

/**
 * Background -> offscreen, sent by lib/scan-driver.ts. `scan-start` opens the tab capture (with a stream ID, which is
 * single use) and starts the pre-scan; `scan-state` polls it; `stop` closes the capture; `last-ocr-image` replies
 * with the image OCR read last (`LastOcrImage`, or null), for diagnostics (C-02).
 */
export type OffscreenMsg = { to: 'offscreen' } & (
  | { type: 'scan-start'; streamId: string; settings: Settings }
  | { type: 'scan-state' }
  | { type: 'stop' }
  | { type: 'last-ocr-image' }
);

/** Reply data of `last-ocr-image`: the exact image fed to OCR for the most recent frame read. */
export type LastOcrImage = { dataUrl: string; width: number; height: number };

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
  /** With `done`: spans of video time [from, to] (seconds) that were never painted on screen. */
  holes?: Array<[number, number]>;
  /** With `done`: the page moved to another video during the scan (C-10), so `t` is the scanned video's last second. */
  moved?: boolean;
};

/** One subtitle line captured by the pre-scan, with video timestamps (seconds). */
export type ScanCaption = Caption;

export type ScanResult = {
  captions: ScanCaption[];
  requestedRate: number;
  /** Measured real rate: video seconds elapsed per wall-clock second. */
  measuredRate: number;
  videoSeconds: number;
  /** Video clock at the first and last report of the page (seconds, 0.1 s precision). */
  videoStart?: number;
  videoEnd?: number;
  scanWallSeconds: number;
  ocrWallSeconds: number;
  frames: number;
  /**
   * Why frames were snapped (B-02), normal scans only: the region changed, or the minimum cadence fired with no
   * change. A control scan snaps every tick and leaves both at 0. The first frame is in neither.
   */
  snapsByChange: number;
  snapsByCadence: number;
  /** Stretches of cadence snaps dropped because the OCR queue was long. */
  cadenceSkipped: number;
  /** OCR queue when playback ended: frames waiting, and the estimated wall seconds to read them. */
  queueAtEnd: number;
  backlogAtEnd: number;
  /** Text segments dropped for lying outside the subtitle band (watermarks, scene text). */
  droppedByBand: number;
  /** Diagnostic note from the video page: real rate, page rate resets, buffer state. */
  pageNote?: string;
  ocrP50: number;
  ocrP90: number;
  stream: string;
  ocrInput: string;
  /**
   * Logos the watermark filter trusted by the end of the scan (`WatermarkFilter.logos`), punctuation removed. Used to
   * drop one-character logo fragments (C-05) and kept with a control scan to strip logos when comparing.
   */
  logos?: string[];
};

export type ScanState = {
  phase: 'idle' | 'scanning' | 'ocr' | 'done';
  frames: number;
  queued: number;
  captions: number;
  videoTime: number;
  error?: string;
  result?: ScanResult;
  /** Capture and OCR facts so far, for the diagnostic line (C-02). Kept by the driver so a stopped scan has them. */
  capture?: CaptureStats;
};

export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
