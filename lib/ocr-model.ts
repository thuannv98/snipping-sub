// The OCR model files, fetched by the extension itself and kept in the extension's Cache Storage.
//
// ppu-paddle-ocr 6.11.0 in the browser (`ppu-paddle-ocr/web`) fetches its three default files from Hugging Face's
// `resolve/main` URLs on every `initialize()` and keeps nothing: only its Node build caches them (on disk). So every
// time the offscreen document started OCR it downloaded about 6.4 MB again, and a scan could not start offline. The
// library takes the files as ArrayBuffers (`options.model`), so we fetch them once, check them, keep them and pass the
// bytes in.
//
// We take the `.onnx` form of the library's default model (PP-OCRv6 tiny), not its `.ort` form: the `.ort` files were
// converted with CPU layout optimisations (`com.ms.internal.nhwc` operators) that onnxruntime's WebGPU backend cannot
// load, so with them every WebGPU session failed and the library silently fell back to WASM. Checked in headless
// Chromium (20/12/2026): `.ort` on WebGPU fails to create a session; `.onnx` runs on WebGPU and on WASM, reads the
// same test line the same way, and WASM is as fast with either (12 ms for a small line).
//
// The files are pinned to one commit of the model repo, with their size and SHA-256 (the library pins nothing:
// `resolve/main` can change under it). They are model weights and a character list, never code: nothing here is
// evaluated (rule 3). A cached copy is checked again each time it is read; a bad one is dropped and fetched again.
//
// Pure apart from the injected fetch, cache and hash, so it is unit-tested with fakes (tests/unit/ocr-model.test.ts).

import type { ModelSource } from './scan-diag';

/** The Hugging Face repo holding the models ppu-paddle-ocr 6.11.0 uses by default (`DEFAULT_MODEL_URLS`). */
export const OCR_MODEL_REPO = 'snowfluke/ppu-paddle-ocr-models';
/** The repo commit the files below were checked against (20/12/2026), `main` on that day. */
export const OCR_MODEL_REVISION = 'b703cc4d45acb2fd6efa0f1de1abc2c6d2938730';

export type ModelRole = 'detection' | 'recognition' | 'dictionary';

export interface ModelFile {
  role: ModelRole;
  /** Path in the repo. */
  path: string;
  bytes: number;
  /** Lowercase hex SHA-256 of the file. */
  sha256: string;
}

/** PP-OCRv6 tiny, ppu-paddle-ocr 6.11.0's default model: `.onnx` detection and recognition, and its dictionary. */
export const OCR_MODEL_FILES: readonly ModelFile[] = [
  {
    role: 'detection',
    path: 'detection/PP-OCRv6_tiny_det.onnx',
    bytes: 1_780_590,
    sha256: '193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8',
  },
  {
    role: 'recognition',
    path: 'recognition/PP-OCRv6_tiny_rec.onnx',
    bytes: 4_462_639,
    sha256: '9ef676d6ed3c88256a2d92c640c44f25b0c40947e111b14b8be8f594091563e6',
  },
  {
    role: 'dictionary',
    path: 'recognition/ppocrv6_tiny_dict.txt',
    bytes: 27_157,
    sha256: '2f3717bbd530b681b6db3be35cc485e8a41a932b9558b833986bf0894eb21f2d',
  },
];

/** All three files: what a first download costs. */
export const OCR_MODEL_BYTES = OCR_MODEL_FILES.reduce((n, f) => n + f.bytes, 0);

/** Cache Storage name. Bump the suffix when the files change; `dropOldModelCaches` removes the old ones. */
export const OCR_MODEL_CACHE = 'ocr-model-v1';
const CACHE_PREFIX = 'ocr-model-';

export function modelFileUrl(f: ModelFile): string {
  return `https://huggingface.co/${OCR_MODEL_REPO}/resolve/${OCR_MODEL_REVISION}/${f.path}`;
}

/**
 * The model could not be had: `download` when the network failed (blocked, offline, timed out, HTTP error),
 * `integrity` when what arrived does not match the pinned size and hash.
 */
export class OcrModelError extends Error {
  constructor(
    message: string,
    readonly kind: 'download' | 'integrity',
  ) {
    super(message);
    this.name = 'OcrModelError';
  }
}

export interface ModelCache {
  /** The stored bytes for `url`, or undefined. */
  match(url: string): Promise<ArrayBuffer | undefined>;
  put(url: string, bytes: ArrayBuffer): Promise<void>;
  remove(url: string): Promise<void>;
}

export interface ModelLoaderDeps {
  /** Absent where there is no Cache Storage: every load then goes to the network. */
  cache?: ModelCache;
  /**
   * The file's bytes from the network. Calls `onBytes` with each chunk's size as it arrives. Rejects on a network or
   * HTTP error, or once more than `maxBytes` arrived.
   */
  fetchBytes(url: string, maxBytes: number, onBytes: (n: number) => void): Promise<ArrayBuffer>;
  sha256(bytes: ArrayBuffer): Promise<string>;
}

export interface LoadedModel {
  detection: ArrayBuffer;
  recognition: ArrayBuffer;
  dictionary: ArrayBuffer;
  source: ModelSource;
  /** Bytes taken from the network this time (0 when all came from the local copy). */
  downloaded: number;
  /** False when a downloaded file could not be stored (storage full, say): the next start downloads it again. */
  stored: boolean;
}

/** Download progress: bytes received so far out of the bytes this load has to fetch. */
export interface ModelProgress {
  received: number;
  total: number;
}

/** Network attempts per file before giving up. Integrity failures are not retried. */
export const MODEL_FETCH_ATTEMPTS = 2;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function verified(deps: ModelLoaderDeps, f: ModelFile, bytes: ArrayBuffer): Promise<boolean> {
  if (bytes.byteLength !== f.bytes) return false;
  return (await deps.sha256(bytes)) === f.sha256;
}

/**
 * The three model files: from the local copy when it is there and intact, else from the network (then stored).
 * `onProgress` is called before the first network byte (with `received` 0) and as bytes arrive; never when everything
 * came from the local copy, so a caller can tell "downloading" from "loading". Rejects with `OcrModelError`.
 */
export async function loadOcrModel(
  deps: ModelLoaderDeps,
  onProgress?: (p: ModelProgress) => void,
): Promise<LoadedModel> {
  // Local copies first, so the total to download is known before any byte arrives.
  const local = await Promise.all(
    OCR_MODEL_FILES.map(async (f) => {
      const url = modelFileUrl(f);
      const bytes = await deps.cache?.match(url).catch(() => undefined);
      if (!bytes) return undefined;
      if (await verified(deps, f, bytes)) return bytes;
      // Damaged or from another version: drop it and fetch again.
      await deps.cache?.remove(url).catch(() => {});
      return undefined;
    }),
  );
  const missing = OCR_MODEL_FILES.filter((_, i) => !local[i]);
  const total = missing.reduce((n, f) => n + f.bytes, 0);
  const received = new Map<ModelFile, number>();
  const report = () => onProgress?.({ received: [...received.values()].reduce((a, b) => a + b, 0), total });
  if (missing.length) report();
  let stored = true;

  const fetchOne = async (f: ModelFile): Promise<ArrayBuffer> => {
    const url = modelFileUrl(f);
    let lastError: unknown;
    for (let attempt = 1; attempt <= MODEL_FETCH_ATTEMPTS; attempt++) {
      received.set(f, 0);
      let bytes: ArrayBuffer;
      try {
        bytes = await deps.fetchBytes(url, f.bytes, (n) => {
          received.set(f, (received.get(f) ?? 0) + n);
          report();
        });
      } catch (e) {
        if (e instanceof OcrModelError && e.kind === 'integrity') throw e;
        lastError = e;
        continue;
      }
      if (!(await verified(deps, f, bytes)))
        throw new OcrModelError(
          `${f.path}: got ${bytes.byteLength} bytes that do not match the pinned size (${f.bytes}) and SHA-256`,
          'integrity',
        );
      if (deps.cache) await deps.cache.put(url, bytes).catch(() => (stored = false));
      else stored = false;
      return bytes;
    }
    throw new OcrModelError(
      `${f.path}: download failed after ${MODEL_FETCH_ATTEMPTS} attempts (${errText(lastError)})`,
      'download',
    );
  };

  const files = await Promise.all(OCR_MODEL_FILES.map((f, i) => local[i] ?? fetchOne(f)));
  const byRole = (r: ModelRole) => files[OCR_MODEL_FILES.findIndex((f) => f.role === r)]!;
  return {
    detection: byRole('detection'),
    recognition: byRole('recognition'),
    dictionary: byRole('dictionary'),
    source: missing.length === 0 ? 'local' : missing.length === OCR_MODEL_FILES.length ? 'network' : 'mixed',
    downloaded: total,
    stored,
  };
}

// ---------- Browser implementations ----------

/** The model cache in the extension's Cache Storage. */
export function cacheStorageModelCache(storage: CacheStorage, name = OCR_MODEL_CACHE): ModelCache {
  const open = () => storage.open(name);
  return {
    async match(url) {
      const res = await (await open()).match(url);
      return res ? res.arrayBuffer() : undefined;
    },
    async put(url, bytes) {
      const headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) };
      await (await open()).put(url, new Response(bytes, { headers }));
    },
    async remove(url) {
      await (await open()).delete(url);
    },
  };
}

/** Deletes model caches left by older versions of the file list. Best effort. */
export async function dropOldModelCaches(storage: CacheStorage, keep = OCR_MODEL_CACHE): Promise<void> {
  try {
    for (const name of await storage.keys())
      if (name.startsWith(CACHE_PREFIX) && name !== keep) await storage.delete(name);
  } catch {
    // Nothing to gain from failing a scan over it.
  }
}

/** A network wait this long with no byte arriving counts as a failed download (a blocked host may just hang). */
export const MODEL_IDLE_TIMEOUT_MS = 30_000;

/**
 * `fetchBytes` over `fetch`: no referrer, gives up after `idleMs` without a byte, and stops reading past `maxBytes`
 * so a wrong file cannot fill memory.
 */
export function httpFetchBytes(fetchFn: typeof fetch, idleMs = MODEL_IDLE_TIMEOUT_MS): ModelLoaderDeps['fetchBytes'] {
  return async (url, maxBytes, onBytes) => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctrl.abort(new Error(`no data for ${Math.round(idleMs / 1000)} s`)), idleMs);
    };
    arm();
    try {
      const res = await fetchFn(url, { signal: ctrl.signal, referrerPolicy: 'no-referrer', credentials: 'omit' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!res.body) {
        const all = await res.arrayBuffer();
        onBytes(all.byteLength);
        return all;
      }
      const reader = res.body.getReader();
      const out = new Uint8Array(maxBytes);
      let n = 0;
      for (;;) {
        arm();
        const { done, value } = await reader.read();
        if (done) break;
        if (n + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new OcrModelError(`${url}: more than the expected ${maxBytes} bytes`, 'integrity');
        }
        out.set(value, n);
        n += value.byteLength;
        onBytes(value.byteLength);
      }
      return out.buffer.slice(0, n);
    } catch (e) {
      // An abort from the idle timer surfaces as an AbortError: report why.
      if (ctrl.signal.aborted) throw ctrl.signal.reason;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Lowercase hex SHA-256 with Web Crypto. */
export async function webSha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
