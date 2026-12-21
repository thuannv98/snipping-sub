import type { Caption } from './captions';
import type { OcrBackendChoice } from './ocr-backend';
import type { CaptureStats, OcrBackend, OcrStartInfo } from './scan-diag';

/** Crop region, as a percentage of the tab viewport (0 to 100). See lib/capture-region.ts. */
export type Region = { x: number; y: number; w: number; h: number };

export type Settings = {
  region: Region;
  /**
   * The tab viewport in CSS pixels, for finding where the tab content sits in the capture stream when the stream has
   * another aspect ratio (C-03). Absent: the content is assumed to fill the stream.
   */
  viewport?: { width: number; height: number };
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
  /**
   * What OCR may run on (lib/ocr-backend.ts `planBackend`): `auto` tries WebGPU, `wasm` is WASM only. Absent: `auto`.
   * `scan-start` starts OCR with it when the engine is not ready yet (the offscreen document was recreated).
   */
  ocrBackend?: OcrBackendChoice;
  /** Experiment (lib/cloud-ocr.ts): frames are read by Gemini in batches instead of the local OCR engine. */
  cloudOcr?: boolean;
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
 *
 * `ocr-init` starts the OCR engine (model files, then onnxruntime sessions) unless it is ready or starting, and
 * replies at once with `OcrInitState`; `ocr-state` polls it. A failed start is retried by the next `ocr-init`.
 * `backend` (absent: `auto`) is what the engine may run on; an engine ready on something else is rebuilt, so a change of
 * the setting applies from the next scan.
 */
export type OffscreenMsg = { to: 'offscreen' } & (
  | { type: 'ocr-init'; backend?: OcrBackendChoice }
  | { type: 'ocr-state' }
  | { type: 'scan-start'; streamId: string; settings: Settings }
  | { type: 'scan-state' }
  | { type: 'stop' }
  | { type: 'last-ocr-image' }
);

/**
 * How far the OCR engine has started, for `ocr-init` and `ocr-state`.
 *
 * - `idle`: not started. `model`: getting the model files (`toDownload` > 0 when some come from the network).
 * - `engine`: creating the onnxruntime sessions. `ready`: OCR can run. `failed`: see `failure` and `error`.
 */
export type OcrInitState = {
  phase: 'idle' | 'model' | 'engine' | 'ready' | 'failed';
  /** While `model`: bytes received from the network so far, out of `toDownload`. */
  received?: number;
  toDownload?: number;
  /** With `failed`: `download` when the model files could not be had, `engine` when onnxruntime could not start. */
  failure?: OcrInitFailure;
  /** With `failed`: developer English. */
  error?: string;
  /** Model source and timings so far, for the diagnostic line. */
  start?: OcrStartInfo;
  /** With `ready`: the backend really in use (lib/ocr-backend.ts), the providers requested, why not WebGPU. */
  backend?: OcrBackend;
  providers?: string;
  gpuNote?: string;
  /** With `ready`: what the engine read from its start-up check image (a check, for tests and logs). */
  warmUpRead?: string;
  /** With `ready`: what the engine was asked to run on (`ocr-init`'s `backend`). */
  asked?: OcrBackendChoice;
  /**
   * With `ready`: WebGPU was tried and failed at start-up (its check, or a session), developer English. The engine runs
   * on WASM; the driver remembers the failure on this machine (lib/ocr-backend.ts `GpuFailure`).
   */
  gpuFailed?: string;
};

export type OcrInitFailure = 'download' | 'engine';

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
  /**
   * Change snaps put off because the OCR queue was past CHANGE_BACKLOG_LIMIT_SECONDS (lib/snap-trigger.ts): stretches
   * of them, and ticks in all. Optional: absent from results of builds before the throttle.
   */
  changeThrottled?: number;
  changeThrottledTicks?: number;
  /** OCR queue when playback ended: frames waiting, and the estimated wall seconds to read them. */
  queueAtEnd: number;
  backlogAtEnd: number;
  /** Cloud OCR experiment (lib/cloud-ocr.ts): batches, requests, errors and tokens, for the diagnostic line. */
  cloudNote?: string;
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
  /**
   * With `error`: OCR failed for good mid-scan (WebGPU failed and WASM failed too, or WASM kept failing). The driver
   * reports it as the OCR error `ocr-init`, not as a generic scan failure.
   */
  ocrFailed?: boolean;
  result?: ScanResult;
  /** Capture and OCR facts so far, for the diagnostic line (C-02). Kept by the driver so a stopped scan has them. */
  capture?: CaptureStats;
  /** Estimated wall seconds of OCR work waiting in the queue (C-04). */
  backlog?: number;
  /** Median OCR time of the latest frames read, in ms; absent before the first frame (C-04). */
  ocrMs?: number;
  /** Frames snapped per video second so far; absent until the video has moved a second (C-04). */
  framesPerVideoSecond?: number;
  /** Change snaps were put off for a long queue in the last few seconds: the region changes faster than OCR reads. */
  changesOutpaceOcr?: boolean;
};

/**
 * `code` on a failed reply: `ocr-download` or `ocr-engine` when `scan-start` failed because the OCR engine could not
 * start (`OcrInitFailure`), so the driver does not report it as a capture failure; `stopped` when a `stop` overtook
 * the `scan-start` while it awaited (nothing is left open).
 */
export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string; code?: string };

/**
 * Which scan the offscreen OCR loop belongs to. Every `scan-start` begins a new generation and every `stop` ends the
 * current one, so a loop left over from a stopped scan exits at its next check instead of reading frames (on the same
 * onnxruntime session) into the next scan, or running that scan's end-of-scan step. Kept here, apart from the offscreen
 * document, so it is unit-tested (tests/unit/scan-generation.test.ts).
 */
export class ScanGenerations {
  private current = 0;

  /** A new scan starts: its loop runs while `goesOn` says so. */
  begin(): number {
    return ++this.current;
  }

  /** The current scan is stopped: its loop exits at its next check. */
  end(): void {
    this.current++;
  }

  /** True while `gen` is the scan running now. */
  isCurrent(gen: number): boolean {
    return gen === this.current;
  }

  /** Whether the loop of scan `gen` reads on: still the current scan, and capturing or with frames left. */
  goesOn(gen: number, active: boolean, queued: number): boolean {
    return this.isCurrent(gen) && (active || queued > 0);
  }
}

/**
 * Stops every track of the tab capture: the tab gets its sound back and Chrome's capture indicator goes off. Returns
 * whether there was a stream to release. The offscreen document calls it as soon as playback ends (the queued frames
 * are already images, so OCR does not need the stream) and again on stop and at the end of the OCR loop: callers drop
 * their reference after the first call, so the later ones are no-ops.
 */
export function releaseCapture(stream: { getTracks(): Array<{ stop(): void }> } | null | undefined): boolean {
  if (!stream) return false;
  for (const t of stream.getTracks()) t.stop();
  return true;
}
