import { describe, expect, it } from 'vitest';
import {
  CHECK_CJK_TEXT,
  CHECK_LATIN_TEXT,
  backendInUse,
  describePlan,
  gpuFailureOf,
  judgeSelfCheck,
  normalizeReading,
  readingByScript,
  MAX_WASM_FAILURES_IN_A_ROW,
  planBackend,
  readFrameWithFallback,
  requestedProviders,
  sanitizeGpuFailure,
  sanitizeOcrBackend,
  type FallbackHooks,
  type GpuFailure,
} from '../../lib/ocr-backend';

describe('requestedProviders', () => {
  it('asks for WebGPU first when the browser offers an adapter, with WASM behind it', () => {
    expect(requestedProviders(true)).toEqual(['webgpu', 'wasm']);
    expect(requestedProviders(false)).toEqual(['wasm']);
  });
});

describe('backendInUse', () => {
  const gpu = { requested: ['webgpu', 'wasm'], gpuDevice: true };

  it('is WebGPU only when requested, the device exists and nothing fell back', () => {
    expect(backendInUse(gpu)).toEqual({ backend: 'webgpu' });
  });

  it('is WASM when no adapter was offered', () => {
    expect(backendInUse({ requested: ['wasm'], gpuDevice: false })).toEqual({
      backend: 'wasm',
      gpuNote: 'no WebGPU adapter',
    });
  });

  it('is WASM when onnxruntime dropped WebGPU silently (no device)', () => {
    expect(backendInUse({ ...gpu, gpuDevice: false })).toEqual({
      backend: 'wasm',
      gpuNote: 'WebGPU device not created',
    });
  });

  it('is WASM when a WebGPU session fell back, or the first run failed', () => {
    expect(backendInUse({ ...gpu, sessionFallback: 'unsupported op' })).toEqual({
      backend: 'wasm',
      gpuNote: 'WebGPU session failed: unsupported op',
    });
    expect(backendInUse({ ...gpu, firstRunFailed: 'device lost' })).toEqual({
      backend: 'wasm',
      gpuNote: 'WebGPU failed its first run: device lost',
    });
  });
});

describe('backendInUse and gpuFailureOf with WASM only asked for', () => {
  const gpu = { requested: ['webgpu', 'wasm'], gpuDevice: true };

  it('says WebGPU was not tried when the scan asked for WASM only', () => {
    expect(backendInUse({ requested: ['wasm'], wasmOnly: true, gpuDevice: false })).toEqual({
      backend: 'wasm',
      gpuNote: 'WebGPU not tried (WASM only asked for)',
    });
  });

  it('remembers a failed start-up check or session, not a missing adapter or device', () => {
    expect(gpuFailureOf({ ...gpu, firstRunFailed: 'read "1" for "x"' })).toBe(
      'start-up check failed: read "1" for "x"',
    );
    expect(gpuFailureOf({ ...gpu, sessionFallback: 'op' })).toBe('session failed: op');
    expect(gpuFailureOf(gpu)).toBeUndefined();
    expect(gpuFailureOf({ ...gpu, gpuDevice: false })).toBeUndefined();
    expect(gpuFailureOf({ requested: ['wasm'], gpuDevice: false })).toBeUndefined();
    expect(
      gpuFailureOf({ requested: ['wasm'], wasmOnly: true, gpuDevice: false, firstRunFailed: 'x' }),
    ).toBeUndefined();
  });
});

describe('planBackend', () => {
  const failure: GpuFailure = { during: 'start', reason: 'r', version: '0.5.0', at: 0 };

  it('is automatic by default, WASM when the user chose CPU only', () => {
    expect(planBackend('auto', undefined, '0.5.0')).toEqual({ ask: 'auto', choice: 'auto' });
    expect(planBackend('wasm', undefined, '0.5.0')).toEqual({ ask: 'wasm', choice: 'wasm' });
    expect(planBackend('wasm', failure, '0.5.0')).toEqual({ ask: 'wasm', choice: 'wasm' });
  });

  it('skips WebGPU after a failure on this version only', () => {
    expect(planBackend('auto', failure, '0.5.0')).toEqual({ ask: 'wasm', choice: 'auto', skipped: failure });
    expect(planBackend('auto', failure, '0.5.1')).toEqual({ ask: 'auto', choice: 'auto' });
  });

  it('describes itself for the diagnostic line', () => {
    expect(describePlan({ ask: 'wasm', choice: 'wasm' })).toBe('setting CPU only (WASM)');
    expect(describePlan({ ask: 'wasm', choice: 'auto', skipped: failure })).toBe(
      'setting automatic (WebGPU when it works), WebGPU skipped: it failed at start-up on version 0.5.0 (r)',
    );
  });

  it('reads stored values defensively', () => {
    expect(sanitizeOcrBackend('wasm')).toBe('wasm');
    expect(sanitizeOcrBackend('webgpu')).toBe('auto');
    expect(sanitizeOcrBackend(undefined)).toBe('auto');
    expect(sanitizeGpuFailure(failure)).toEqual(failure);
    expect(sanitizeGpuFailure({ ...failure, during: 'later' })).toBeUndefined();
    expect(sanitizeGpuFailure({ during: 'scan', reason: 'x' })).toBeUndefined();
    expect(sanitizeGpuFailure('x')).toBeUndefined();
  });
});

describe('readFrameWithFallback (WebGPU failing mid-scan)', () => {
  /** A fake engine: `gpu` until switched; `fails(backend, call)` says whether the n-th call on it throws. */
  function engine(opts: {
    gpu?: boolean;
    fails?: (backend: string, n: number) => boolean;
    switchFails?: string;
    lost?: string;
  }) {
    let gpu = opts.gpu ?? true;
    const calls: string[] = [];
    const counts = { failures: 0, inARow: 0 };
    const n: Record<string, number> = { webgpu: 0, wasm: 0 };
    const hooks: FallbackHooks<string> = {
      read: async () => {
        const b = gpu ? 'webgpu' : 'wasm';
        calls.push(`read:${b}`);
        if (opts.fails?.(b, ++n[b]!)) throw new Error(`${b} broke`);
        return `text on ${b}`;
      },
      onGpu: () => gpu,
      gpuLost: () => opts.lost,
      switchToWasm: async (reason) => {
        calls.push(`switch:${reason}`);
        if (opts.switchFails) return opts.switchFails;
        gpu = false;
        opts.lost = undefined;
        return undefined;
      },
    };
    return { hooks, calls, counts, onGpu: () => gpu };
  }

  it('reads on WebGPU while it works', async () => {
    const e = engine({});
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: true, value: 'text on webgpu' });
    expect(e.calls).toEqual(['read:webgpu']);
    expect(e.counts).toEqual({ failures: 0, inARow: 0 });
  });

  it('moves to WASM on a WebGPU failure and reads the same frame again there', async () => {
    const e = engine({ fails: (b) => b === 'webgpu' });
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: true, value: 'text on wasm' });
    expect(e.calls).toEqual(['read:webgpu', 'switch:WebGPU failed on a frame: webgpu broke', 'read:wasm']);
    expect(e.counts.failures).toBe(1);
    expect(e.onGpu()).toBe(false);
    // Later frames stay on WASM.
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: true, value: 'text on wasm' });
  });

  it('moves to WASM before reading when the device was lost', async () => {
    const e = engine({ lost: 'unknown: GPU reset' });
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: true, value: 'text on wasm' });
    expect(e.calls).toEqual(['switch:WebGPU device lost: unknown: GPU reset', 'read:wasm']);
    expect(e.counts.failures).toBe(0);
  });

  it('ends the scan when WASM fails on the frame too, or cannot be built', async () => {
    const both = engine({ fails: () => true });
    expect(await readFrameWithFallback(both.hooks, both.counts)).toEqual({
      ok: false,
      fatal: true,
      error: 'WebGPU failed, then WASM failed on the same frame: wasm broke',
    });
    expect(both.counts.failures).toBe(2);
    const noWasm = engine({ fails: (b) => b === 'webgpu', switchFails: 'Error: out of memory' });
    expect(await readFrameWithFallback(noWasm.hooks, noWasm.counts)).toMatchObject({
      ok: false,
      fatal: true,
      error: 'WebGPU failed and OCR could not restart on WASM: Error: out of memory',
    });
    const lost = engine({ lost: 'x', switchFails: 'Error: z' });
    expect(await readFrameWithFallback(lost.hooks, lost.counts)).toMatchObject({ ok: false, fatal: true });
  });

  it('on WASM, skips a frame that fails, and ends the scan when frames keep failing', async () => {
    const e = engine({ gpu: false, fails: (_b, n) => n !== 2 });
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: false, fatal: false, error: 'wasm broke' });
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({ ok: true, value: 'text on wasm' });
    for (let i = 1; i < MAX_WASM_FAILURES_IN_A_ROW; i++)
      expect(await readFrameWithFallback(e.hooks, e.counts)).toMatchObject({ ok: false, fatal: false });
    expect(await readFrameWithFallback(e.hooks, e.counts)).toEqual({
      ok: false,
      fatal: true,
      error: `OCR failed on ${MAX_WASM_FAILURES_IN_A_ROW} frames in a row: wasm broke`,
    });
    expect(e.counts.failures).toBe(1 + MAX_WASM_FAILURES_IN_A_ROW);
    expect(e.calls.some((c) => c.startsWith('switch'))).toBe(false);
  });
});

describe('start-up self-check', () => {
  const GOOD = [CHECK_CJK_TEXT, CHECK_LATIN_TEXT];

  it('normalizes and splits readings by script', () => {
    expect(normalizeReading(' Subtitle check, 2468! ')).toBe('SUBTITLECHECK2468');
    expect(readingByScript(['我们今天', 'Subtitle', '一起去看电影', 'check 2468'])).toEqual({
      cjk: '我们今天一起去看电影',
      latin: 'SUBTITLECHECK2468',
    });
  });

  it('passes a reading that matches the image, with or without a WASM reference', () => {
    expect(judgeSelfCheck({ read: GOOD, cjk: true })).toEqual({
      ok: true,
      against: 'expected',
      scores: { cjk: 1, latin: 1 },
    });
    expect(judgeSelfCheck({ read: GOOD, wasm: GOOD, cjk: true })).toMatchObject({ ok: true, against: 'wasm' });
    // Small slips are tolerated: spacing, case, one character.
    expect(judgeSelfCheck({ read: ['我们今天一起去看电彯', 'subtitlecheck 2468'], cjk: true }).ok).toBe(true);
  });

  it('fails a WebGPU reading that differs from WASM on the same image', () => {
    const v = judgeSelfCheck({ read: ['我们', 'Subtitle check 2468'], wasm: GOOD, cjk: true });
    expect(v.ok).toBe(false);
    expect(v.why).toBe('read "我们" where WASM read "我们今天一起去看电影"');
    const empty = judgeSelfCheck({ read: [], wasm: GOOD, cjk: true });
    expect(empty.ok).toBe(false);
    expect(empty.scores).toEqual({ cjk: 0, latin: 0 });
  });

  it('follows WASM rather than the expected text when both read the same thing', () => {
    // Odd font rendering: both backends read a slip the same way; the GPU is not at fault.
    const odd = ['我们今天一起去看电', 'Subtltle check 2468'];
    expect(judgeSelfCheck({ read: odd, wasm: odd, cjk: true }).ok).toBe(true);
    expect(judgeSelfCheck({ read: ['xx'], cjk: true })).toMatchObject({ ok: false, against: 'expected' });
  });

  it('skips the Chinese line on a machine with no CJK font rather than failing', () => {
    const v = judgeSelfCheck({ read: [CHECK_LATIN_TEXT], cjk: false });
    expect(v).toEqual({ ok: true, against: 'expected', scores: { latin: 1 } });
    expect(judgeSelfCheck({ read: ['Subtitle'], cjk: false }).ok).toBe(false);
  });
});
