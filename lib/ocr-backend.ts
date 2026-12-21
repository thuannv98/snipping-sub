// Which onnxruntime backend the OCR really runs on (C-02, C-04).
//
// How it is chosen, read from ppu-paddle-ocr 6.11.0 and onnxruntime-web 1.31.1:
//
// - The library's own WebGPU detection (`getDefaultWebExecutionProviders`) never runs with default options: the base
//   class merges `DEFAULT_SESSION_OPTIONS` (`executionProviders: ['cpu']`) into the options first, and the web service
//   only resolves providers when none are set. So with default options every session ran on `cpu`, which
//   onnxruntime-web maps to its WASM backend, and no WebGPU device was ever created.
// - Given `['webgpu', 'wasm']`, onnxruntime-web initialises each named backend in turn (`resolveBackendAndExecutionProviders`).
//   When WebGPU cannot start (no adapter, `requestDevice` fails) it warns, drops `webgpu` from the list it hands the
//   session, and runs on WASM, without telling the caller. When WebGPU starts, it defines `ort.env.webgpu.device`.
// - If creating a session on WebGPU throws, the library retries it on `['wasm']` and calls `onSessionFallback`.
//
// So the backend that ran is WebGPU only when it was requested, the device exists, and no session fell back.

import type { OcrBackend } from './scan-diag';
import { similarity } from './similarity';

/** What to ask onnxruntime for: WebGPU first when the browser offers an adapter, with WASM behind it. */
export function requestedProviders(gpuAdapter: boolean): string[] {
  return gpuAdapter ? ['webgpu', 'wasm'] : ['wasm'];
}

export interface BackendFacts {
  /** The providers requested (`requestedProviders`, or `['wasm']` when the scan asked for WASM only). */
  requested: readonly string[];
  /** The scan asked for WASM only (`planBackend`), so WebGPU was not tried whatever the browser offers. */
  wasmOnly?: boolean;
  /** `ort.env.webgpu.device` was set: onnxruntime's WebGPU backend started. */
  gpuDevice: boolean;
  /** A session creation on WebGPU failed and the library fell back to WASM (its message), if it did. */
  sessionFallback?: string;
  /** The first inference on WebGPU failed (its message), and the engine was rebuilt on WASM. */
  firstRunFailed?: string;
}

export interface BackendInUse {
  backend: OcrBackend;
  /** Why WebGPU was not used although the browser offered it. Developer English, for the diagnostic line. */
  gpuNote?: string;
}

export function backendInUse(f: BackendFacts): BackendInUse {
  if (f.wasmOnly) return { backend: 'wasm', gpuNote: 'WebGPU not tried (WASM only asked for)' };
  if (!f.requested.includes('webgpu')) return { backend: 'wasm', gpuNote: 'no WebGPU adapter' };
  if (f.firstRunFailed) return { backend: 'wasm', gpuNote: `WebGPU failed its first run: ${f.firstRunFailed}` };
  if (!f.gpuDevice) return { backend: 'wasm', gpuNote: 'WebGPU device not created' };
  if (f.sessionFallback) return { backend: 'wasm', gpuNote: `WebGPU session failed: ${f.sessionFallback}` };
  return { backend: 'webgpu' };
}

/** A WebGPU failure worth remembering on this machine: a start-up check that failed, or a session that fell back. */
export function gpuFailureOf(f: BackendFacts): string | undefined {
  if (f.wasmOnly || !f.requested.includes('webgpu')) return undefined;
  if (f.firstRunFailed) return `start-up check failed: ${f.firstRunFailed}`;
  if (f.sessionFallback) return `session failed: ${f.sessionFallback}`;
  return undefined;
}

// ---------- The user's choice, and what this machine remembers (C-02 follow-up) ----------

/**
 * "Đọc chữ bằng" in the advanced settings: `auto` asks for WebGPU when the browser offers it (with WASM behind it and
 * the checks above), `wasm` is CPU only, the path every M1 and M2 acceptance run was measured on.
 */
export type OcrBackendChoice = 'auto' | 'wasm';
export const DEFAULT_OCR_BACKEND: OcrBackendChoice = 'auto';

/** `chrome.storage.local` item with the user's `OcrBackendChoice` (absent means DEFAULT_OCR_BACKEND). */
export const OCR_BACKEND_ITEM = 'ocr.backend';
/**
 * `chrome.storage.local` item with the last `GpuFailure` on this machine. Local storage is per browser profile, which
 * is as close to "per machine" as an extension gets. Cleared when the user picks automatic again.
 */
export const GPU_FAILURE_ITEM = 'ocr.gpuFailure';

/** WebGPU failed on this machine: at start-up (its check, or a session) or in the middle of a scan. */
export interface GpuFailure {
  during: 'start' | 'scan';
  /** Developer English, for the diagnostic line. */
  reason: string;
  /** Extension version it failed on: a new version tries WebGPU again. */
  version: string;
  /** ms since epoch. */
  at: number;
}

export function sanitizeOcrBackend(v: unknown): OcrBackendChoice {
  return v === 'wasm' ? 'wasm' : DEFAULT_OCR_BACKEND;
}

export function sanitizeGpuFailure(v: unknown): GpuFailure | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const f = v as Partial<GpuFailure>;
  if (f.during !== 'start' && f.during !== 'scan') return undefined;
  if (typeof f.reason !== 'string' || typeof f.version !== 'string') return undefined;
  return { during: f.during, reason: f.reason, version: f.version, at: typeof f.at === 'number' ? f.at : 0 };
}

/** What a scan asks the OCR engine for, and why, for the diagnostic line. */
export interface BackendPlan {
  /** `auto`: WebGPU when it works. `wasm`: WASM only. */
  ask: OcrBackendChoice;
  /** The user's setting. */
  choice: OcrBackendChoice;
  /** With `ask: 'wasm'` under `choice: 'auto'`: the remembered failure that made the scan skip WebGPU. */
  skipped?: GpuFailure;
}

/**
 * WASM when the user chose CPU only, or when WebGPU failed on this machine with this extension version (so a broken
 * GPU is not retried on every scan); WebGPU when it works otherwise. A failure on another version is ignored: the new
 * version may have fixed it.
 */
export function planBackend(choice: OcrBackendChoice, failure: GpuFailure | undefined, version: string): BackendPlan {
  if (choice === 'wasm') return { ask: 'wasm', choice };
  if (failure && failure.version === version) return { ask: 'wasm', choice, skipped: failure };
  return { ask: 'auto', choice };
}

/** The plan in developer English for the diagnostic line, e.g. `setting automatic, WebGPU skipped: ...`. */
export function describePlan(p: BackendPlan): string {
  const setting = p.choice === 'wasm' ? 'CPU only (WASM)' : 'automatic (WebGPU when it works)';
  if (!p.skipped) return `setting ${setting}`;
  const f = p.skipped;
  const when = f.at ? ` on ${new Date(f.at).toISOString().slice(0, 10)}` : '';
  return `setting ${setting}, WebGPU skipped: it failed ${f.during === 'start' ? 'at start-up' : 'mid-scan'}${when} on version ${f.version} (${f.reason})`;
}

// ---------- A WebGPU engine that fails mid-scan ----------
//
// After the start-up check passed, the GPU can still go away during a scan: a driver reset, a laptop switching GPUs,
// the device lost for any reason. Before, each such frame threw, was logged as "OCR error" and dropped, and the scan
// went on reading nothing. Now the first failure (or the device-lost signal) rebuilds the engine on WASM once, the same
// frame is read again there, and the scan goes on on WASM. If WASM fails too the scan ends with an OCR error.

/** WASM frames failing in a row that end the scan: one bad frame is skipped, a dead engine is not read on. */
export const MAX_WASM_FAILURES_IN_A_ROW = 3;

/** Failure counts kept by the offscreen document for one scan. */
export interface FrameFailures {
  /** Every OCR call that threw during the scan. */
  failures: number;
  /** WASM calls that threw since the last good read. */
  inARow: number;
}

export interface FallbackHooks<T> {
  /** One OCR call on the engine in use, over the frame already drawn (kept until this resolves). */
  read(): Promise<T>;
  /** The engine in use runs on WebGPU. */
  onGpu(): boolean;
  /** Set once the WebGPU device was lost (its `lost` promise resolved): why, developer English. */
  gpuLost(): string | undefined;
  /** Rebuilds the engine on WASM, once per scan; resolves with an error message when it could not. */
  switchToWasm(reason: string): Promise<string | undefined>;
}

export type FrameOutcome<T> =
  | { ok: true; value: T }
  /** The frame is dropped; `fatal` ends the scan with an OCR error (`error` says why, developer English). */
  | { ok: false; fatal: boolean; error: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads one frame, moving the engine to WASM when WebGPU fails or is lost (see above). */
export async function readFrameWithFallback<T>(h: FallbackHooks<T>, counts: FrameFailures): Promise<FrameOutcome<T>> {
  const lost = h.onGpu() ? h.gpuLost() : undefined;
  if (lost) {
    const failed = await h.switchToWasm(`WebGPU device lost: ${lost}`);
    if (failed)
      return { ok: false, fatal: true, error: `WebGPU device lost and OCR could not restart on WASM: ${failed}` };
  }
  let firstError: string;
  try {
    const value = await h.read();
    counts.inARow = 0;
    return { ok: true, value };
  } catch (e) {
    counts.failures++;
    firstError = message(e);
  }
  if (h.onGpu()) {
    const failed = await h.switchToWasm(`WebGPU failed on a frame: ${firstError}`);
    if (failed) return { ok: false, fatal: true, error: `WebGPU failed and OCR could not restart on WASM: ${failed}` };
    try {
      const value = await h.read();
      counts.inARow = 0;
      return { ok: true, value };
    } catch (e) {
      counts.failures++;
      return { ok: false, fatal: true, error: `WebGPU failed, then WASM failed on the same frame: ${message(e)}` };
    }
  }
  counts.inARow++;
  if (counts.inARow >= MAX_WASM_FAILURES_IN_A_ROW)
    return { ok: false, fatal: true, error: `OCR failed on ${counts.inARow} frames in a row: ${firstError}` };
  return { ok: false, fatal: false, error: firstError };
}

// ---------- A WebGPU engine that reads nothing ----------
//
// ppu-paddle-ocr catches errors of its detection step, logs them and returns no text (core/base-detection.service.js),
// so a WebGPU engine that fails there never throws and `readFrameWithFallback` never moves to WASM: the scan would
// "succeed" with no lines. Many empty reads in a row while the snap trigger says the region keeps changing are
// suspicious, so the start-up self-check image is read again; if that fails the engine moves to WASM exactly as on a
// thrown error, and the frames held meanwhile are read again there. Empty readings are held (not used) while the count
// runs, so they are used in video order whatever the verdict.

/** Empty WebGPU reads of changed frames in a row that make the watch re-run the self-check. */
export const SUSPICIOUS_EMPTY_READS = 8;
/** Frames held at most while counting (changed and unchanged); past this they are let through unchecked. */
const MAX_HELD = SUSPICIOUS_EMPTY_READS * 4;
/** After a passing check, the count needed for the next one doubles up to this (a long stretch with no subtitles). */
const MAX_NEEDED = SUSPICIOUS_EMPTY_READS * 16;

export interface EmptyWatchHooks<F, T> {
  /** The engine in use runs on WebGPU. */
  onGpu(): boolean;
  isEmpty(value: T): boolean;
  /** Reads the start-up check image again on the engine in use: why it failed (developer English), or undefined. */
  selfCheck(): Promise<string | undefined>;
  /** Rebuilds the engine on WASM, as `FallbackHooks.switchToWasm`; resolves with an error message when it could not. */
  switchToWasm(reason: string): Promise<string | undefined>;
  /** Reads a held frame again (on WASM by then); undefined when it cannot be read any more (it is dropped). */
  reread(frame: F): Promise<T | undefined>;
}

export type WatchOutcome<F, T> =
  | { ok: true; readings: Array<{ frame: F; value: T }> }
  /** Moving to WASM failed: the scan ends with an OCR error, as in `readFrameWithFallback`. */
  | { ok: false; error: string };

/** Watches WebGPU readings for the "reads nothing, throws nothing" failure (see above). One per scan. */
export class EmptyReadWatch<F, T> {
  private held: Array<{ frame: F; value: T }> = [];
  private count = 0;
  private needed = SUSPICIOUS_EMPTY_READS;
  /** Self-checks re-run during the scan, and whether one failed (for the log). */
  checks = 0;

  /**
   * Takes the reading of one frame (`changed`: the snap trigger saw the region change) and returns the readings to use
   * now, in video order: none while empty readings are held, all of them once a reading with text comes or the check
   * has passed, or the held frames read again on WASM after it failed.
   */
  async take(frame: F, value: T, changed: boolean, h: EmptyWatchHooks<F, T>): Promise<WatchOutcome<F, T>> {
    if (!h.onGpu() || !h.isEmpty(value)) {
      this.count = 0;
      return { ok: true, readings: [...this.flush(), { frame, value }] };
    }
    this.held.push({ frame, value });
    if (changed) this.count++;
    if (this.count < this.needed) {
      if (this.held.length >= MAX_HELD) {
        this.count = 0;
        return { ok: true, readings: this.flush() };
      }
      return { ok: true, readings: [] };
    }
    const reads = this.count;
    this.count = 0;
    this.checks++;
    const why = await h.selfCheck();
    if (!why) {
      this.needed = Math.min(MAX_NEEDED, this.needed * 2);
      return { ok: true, readings: this.flush() };
    }
    const failed = await h.switchToWasm(
      `WebGPU read nothing on ${reads} changed frames in a row and failed the self-check: ${why}`,
    );
    if (failed) {
      this.held = [];
      return { ok: false, error: `WebGPU read nothing and OCR could not restart on WASM: ${failed}` };
    }
    const readings: Array<{ frame: F; value: T }> = [];
    for (const { frame: f } of this.flush()) {
      const again = await h.reread(f);
      if (again !== undefined) readings.push({ frame: f, value: again });
    }
    return { ok: true, readings };
  }

  /** The readings still held, in order, and forgets them: at the end of the scan they are used as read. */
  flush(): Array<{ frame: F; value: T }> {
    const out = this.held;
    this.held = [];
    return out;
  }
}

// ---------- Start-up self-check ----------
//
// Before a scan relies on WebGPU, the engine reads a generated image with a line of common Chinese characters and a
// line of Latin text and digits. A WebGPU engine that throws or misreads it is replaced by WASM before the scan starts.
// When affordable, the same image is read by a WASM engine too and WebGPU must agree with it: WASM is the path every
// acceptance run was measured on, so agreeing with it is a stronger check than matching the expected text, and it does
// not depend on how the machine's fonts render. The Chinese line is skipped (not failed) on a machine with no CJK font.

/** Common characters every system CJK font has (PingFang, Microsoft YaHei, Noto Sans CJK, Source Han Sans). */
export const CHECK_CJK_TEXT = '我们今天一起去看电影';
/** Latin letters and digits: read the same whatever the machine's fonts. */
export const CHECK_LATIN_TEXT = 'Subtitle check 2468';
/** A line reads well enough when its similarity to the expected text (or to WASM's reading) is at least this. */
export const CHECK_MIN_SIMILARITY = 0.8;

const CJK_CHAR = /[㐀-鿿]/;

/** Text for comparing readings: no spaces or punctuation, Latin in upper case. */
export function normalizeReading(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]/gu, '').toUpperCase();
}

/** Readings split by script: the items with Chinese characters, and the rest, each joined in reading order. */
export function readingByScript(items: readonly string[]): { cjk: string; latin: string } {
  const cjk = items.filter((t) => CJK_CHAR.test(t));
  const latin = items.filter((t) => !CJK_CHAR.test(t));
  return { cjk: normalizeReading(cjk.join('')), latin: normalizeReading(latin.join('')) };
}

export interface SelfCheckInput {
  /** Texts the engine under test (WebGPU) read from the check image. */
  read: readonly string[];
  /** Texts a WASM engine read from the same image, when the check could afford one. */
  wasm?: readonly string[];
  /** False when the machine has no CJK font: the Chinese line was not drawn and is not checked. */
  cjk: boolean;
}

export interface SelfCheckVerdict {
  ok: boolean;
  /** What it was compared with. */
  against: 'wasm' | 'expected';
  /** Similarity per checked line (0..1). */
  scores: { cjk?: number; latin: number };
  /** With `ok: false`: developer English. */
  why?: string;
}

/**
 * Judges the start-up reading. Against WASM when a WASM reading is given: every checked line must match it closely;
 * otherwise against the expected text. Pure.
 */
export function judgeSelfCheck(input: SelfCheckInput): SelfCheckVerdict {
  const got = readingByScript(input.read);
  const ref = input.wasm
    ? readingByScript(input.wasm)
    : { cjk: normalizeReading(CHECK_CJK_TEXT), latin: normalizeReading(CHECK_LATIN_TEXT) };
  const against = input.wasm ? 'wasm' : 'expected';
  const scores: SelfCheckVerdict['scores'] = { latin: score(got.latin, ref.latin) };
  if (input.cjk) scores.cjk = score(got.cjk, ref.cjk);
  const bad = (['cjk', 'latin'] as const).filter((k) => scores[k] !== undefined && scores[k]! < CHECK_MIN_SIMILARITY);
  if (!bad.length) return { ok: true, against, scores };
  const what = bad.map((k) => `"${got[k]}" where ${against === 'wasm' ? 'WASM read' : 'the image says'} "${ref[k]}"`);
  return { ok: false, against, scores, why: `read ${what.join(' and ')}` };
}

function score(a: string, b: string): number {
  return Math.round(similarity(a, b) * 100) / 100;
}
