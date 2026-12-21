import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MODEL_FETCH_ATTEMPTS,
  OCR_MODEL_BYTES,
  OCR_MODEL_FILES,
  OCR_MODEL_REVISION,
  OcrModelError,
  httpFetchBytes,
  loadOcrModel,
  modelFileUrl,
  webSha256,
  type ModelCache,
  type ModelLoaderDeps,
  type ModelProgress,
} from '../../lib/ocr-model';

// Fake files: the loader trusts only the pinned size and hash, so the fakes are checked against a table built the
// same way. Small sizes keep the test fast; the real table is checked separately below.
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const hex = (b: ArrayBuffer) => createHash('sha256').update(new Uint8Array(b)).digest('hex');

/** Bytes whose size and hash the fake hash function maps onto the pinned ones of `f`. */
const GOOD = new Map(OCR_MODEL_FILES.map((f) => [modelFileUrl(f), enc(`good ${f.role}`)]));

/** sha256 that says "pinned hash" for the good fake bytes, and the real hash otherwise. */
async function fakeSha(bytes: ArrayBuffer): Promise<string> {
  for (const f of OCR_MODEL_FILES) {
    const good = GOOD.get(modelFileUrl(f))!;
    if (hex(good) === hex(bytes)) return f.sha256;
  }
  return hex(bytes);
}

/** The pinned sizes would not match the short fakes: pin each fake to its own size for the test. */
function withFakeSizes(): () => void {
  const saved = OCR_MODEL_FILES.map((f) => f.bytes);
  OCR_MODEL_FILES.forEach((f) => ((f as { bytes: number }).bytes = GOOD.get(modelFileUrl(f))!.byteLength));
  return () => OCR_MODEL_FILES.forEach((f, i) => ((f as { bytes: number }).bytes = saved[i]!));
}

function memoryCache(initial: Record<string, ArrayBuffer> = {}): ModelCache & { store: Map<string, ArrayBuffer> } {
  const store = new Map(Object.entries(initial));
  return {
    store,
    match: async (url) => store.get(url),
    put: async (url, bytes) => void store.set(url, bytes),
    remove: async (url) => void store.delete(url),
  };
}

function deps(over: Partial<ModelLoaderDeps> & { fetched?: string[] } = {}): ModelLoaderDeps {
  const fetched = over.fetched ?? [];
  return {
    cache: memoryCache(),
    sha256: fakeSha,
    fetchBytes: async (url, _max, onBytes) => {
      fetched.push(url);
      const b = GOOD.get(url)!;
      onBytes(b.byteLength);
      return b;
    },
    ...over,
  };
}

describe('the pinned model', () => {
  it('pins a commit, sizes and hashes for the three files ppu-paddle-ocr uses by default', () => {
    expect(OCR_MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(OCR_MODEL_FILES.map((f) => f.role).sort()).toEqual(['detection', 'dictionary', 'recognition']);
    for (const f of OCR_MODEL_FILES) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(modelFileUrl(f)).toBe(
        `https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/${OCR_MODEL_REVISION}/${f.path}`,
      );
    }
    // About 6 MB, as the popup and PRIVACY.md say.
    expect(OCR_MODEL_BYTES).toBe(6_270_386);
  });

  it('is the library default model, in its .onnx form (the .ort form cannot run on WebGPU)', async () => {
    const lib = await import('ppu-paddle-ocr/web');
    const defaults = lib.DEFAULT_MODEL_URLS as Record<string, string>;
    const path = (u: string) => u.replace(/^.*\/resolve\/main\//, '').replace(/\/ort\/(.*)\.ort$/, '/$1.onnx');
    expect(OCR_MODEL_FILES.map((f) => f.path).sort()).toEqual(
      [defaults.detection!, defaults.recognition!, defaults.charactersDictionary!].map(path).sort(),
    );
  });
});

describe('loadOcrModel', () => {
  it('downloads everything on the first start, keeps it, and reports progress up to the total', async () => {
    const restore = withFakeSizes();
    try {
      const cache = memoryCache();
      const progress: ModelProgress[] = [];
      const m = await loadOcrModel(deps({ cache }), (p) => progress.push(p));
      expect(m.source).toBe('network');
      expect(m.stored).toBe(true);
      const total = OCR_MODEL_FILES.reduce((n, f) => n + f.bytes, 0);
      expect(m.downloaded).toBe(total);
      expect(progress[0]).toEqual({ received: 0, total });
      expect(progress.at(-1)).toEqual({ received: total, total });
      expect(cache.store.size).toBe(3);
      expect(new TextDecoder().decode(m.recognition)).toBe('good recognition');
      expect(new TextDecoder().decode(m.dictionary)).toBe('good dictionary');
    } finally {
      restore();
    }
  });

  it('starts from the local copy with no network and no progress', async () => {
    const restore = withFakeSizes();
    try {
      const cache = memoryCache(Object.fromEntries(GOOD));
      const fetched: string[] = [];
      const progress: ModelProgress[] = [];
      const m = await loadOcrModel(
        deps({
          cache,
          fetched,
          fetchBytes: async () => {
            throw new TypeError('Failed to fetch');
          },
        }),
        (p) => progress.push(p),
      );
      expect(m.source).toBe('local');
      expect(m.downloaded).toBe(0);
      expect(fetched).toEqual([]);
      expect(progress).toEqual([]);
    } finally {
      restore();
    }
  });

  it('drops a damaged local file and fetches only that one', async () => {
    const restore = withFakeSizes();
    try {
      const rec = OCR_MODEL_FILES.find((f) => f.role === 'recognition')!;
      const recUrl = modelFileUrl(rec);
      // Same size, other bytes: only the hash can tell.
      const bad = enc('g00d recognition');
      const cache = memoryCache({ ...Object.fromEntries(GOOD), [recUrl]: bad });
      const fetched: string[] = [];
      const m = await loadOcrModel(deps({ cache, fetched }));
      expect(m.source).toBe('mixed');
      expect(fetched).toEqual([recUrl]);
      expect(m.downloaded).toBe(rec.bytes);
      expect(cache.store.get(recUrl)).toBe(GOOD.get(recUrl));
    } finally {
      restore();
    }
  });

  it('retries a failed download once, then fails as a download error', async () => {
    const restore = withFakeSizes();
    try {
      const fetched: string[] = [];
      const e = await loadOcrModel(
        deps({
          fetched,
          fetchBytes: async (url) => {
            fetched.push(url);
            throw new TypeError('Failed to fetch');
          },
        }),
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(OcrModelError);
      expect((e as OcrModelError).kind).toBe('download');
      expect((e as Error).message).toContain('Failed to fetch');
      expect(fetched.filter((u) => u === fetched[0])).toHaveLength(MODEL_FETCH_ATTEMPTS);
    } finally {
      restore();
    }
  });

  it('gets through a single dropped connection', async () => {
    const restore = withFakeSizes();
    try {
      let failures = 0;
      const progress: ModelProgress[] = [];
      const base = deps();
      const m = await loadOcrModel(
        deps({
          fetchBytes: async (url, max, onBytes) => {
            if (url.endsWith('.ort') && url.includes('rec') && failures++ === 0) {
              onBytes(3); // part of the file, then the connection drops
              throw new TypeError('network error');
            }
            return base.fetchBytes(url, max, onBytes);
          },
        }),
        (p) => progress.push(p),
      );
      expect(m.source).toBe('network');
      // The partial bytes of the failed attempt are not counted twice.
      expect(progress.at(-1)!.received).toBe(progress.at(-1)!.total);
    } finally {
      restore();
    }
  });

  it('refuses a download that does not match the pinned hash, and keeps nothing of it', async () => {
    const restore = withFakeSizes();
    try {
      const cache = memoryCache();
      const e = await loadOcrModel(
        deps({
          cache,
          fetchBytes: async (url, _max, onBytes) => {
            const good = GOOD.get(url)!;
            const evil = new Uint8Array(good.byteLength).fill(0x41).buffer as ArrayBuffer;
            onBytes(evil.byteLength);
            return evil;
          },
        }),
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(OcrModelError);
      expect((e as OcrModelError).kind).toBe('integrity');
      expect(cache.store.size).toBe(0);
    } finally {
      restore();
    }
  });

  it('still starts when the local copy cannot be written, and says so', async () => {
    const restore = withFakeSizes();
    try {
      const cache = memoryCache();
      cache.put = async () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      };
      const m = await loadOcrModel(deps({ cache }));
      expect(m.stored).toBe(false);
      const none = await loadOcrModel(deps({ cache: undefined }));
      expect(none.stored).toBe(false);
      expect(none.source).toBe('network');
    } finally {
      restore();
    }
  });

  it('treats a cache that throws on read as empty', async () => {
    const restore = withFakeSizes();
    try {
      const cache = memoryCache();
      cache.match = async () => {
        throw new Error('cache broken');
      };
      expect((await loadOcrModel(deps({ cache }))).source).toBe('network');
    } finally {
      restore();
    }
  });
});

describe('httpFetchBytes', () => {
  const body = (chunks: Uint8Array[], delayMs = 0) =>
    new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        const c = chunks.shift();
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (c) ctrl.enqueue(c);
        else ctrl.close();
      },
    });

  it('reads the body in chunks, counts them, and sends no referrer or cookies', async () => {
    let init: RequestInit | undefined;
    const f = httpFetchBytes((async (_u: string, i?: RequestInit) => {
      init = i;
      return new Response(body([new Uint8Array([1, 2]), new Uint8Array([3])]));
    }) as typeof fetch);
    const seen: number[] = [];
    const out = await f('https://huggingface.co/x', 10, (n) => seen.push(n));
    expect([...new Uint8Array(out)]).toEqual([1, 2, 3]);
    expect(seen).toEqual([2, 1]);
    expect(init).toMatchObject({ referrerPolicy: 'no-referrer', credentials: 'omit' });
  });

  it('fails on an HTTP error', async () => {
    const f = httpFetchBytes((async () => new Response('blocked', { status: 403 })) as typeof fetch);
    await expect(f('https://huggingface.co/x', 10, () => {})).rejects.toThrow('HTTP 403');
  });

  it('stops reading past the expected size', async () => {
    const f = httpFetchBytes((async () => new Response(body([new Uint8Array(8), new Uint8Array(8)]))) as typeof fetch);
    const e = await f('https://huggingface.co/x', 10, () => {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OcrModelError);
    expect((e as OcrModelError).kind).toBe('integrity');
  });

  it('gives up on a host that stops sending', async () => {
    const f = httpFetchBytes(
      (async (_u: string, i?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          i?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        )) as typeof fetch,
      30,
    );
    await expect(f('https://huggingface.co/x', 10, () => {})).rejects.toThrow('no data for 0 s');
  });
});

describe('webSha256', () => {
  it('matches Node for a known input', async () => {
    const b = enc('abc');
    expect(await webSha256(b)).toBe(hex(b));
    expect(await webSha256(b)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
