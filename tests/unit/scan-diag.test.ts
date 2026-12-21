import { describe, expect, it } from 'vitest';
import {
  cropFileName,
  describeAgent,
  formatScanDiag,
  percentile,
  type CaptureStats,
  type ScanDiagInput,
} from '../../lib/scan-diag';

// The Windows 11 machine at 150% from the M3 report: a 1920x1080 stream for a 1272x554 viewport.
const CAPTURE: CaptureStats = {
  stream: { width: 1920, height: 1080 },
  content: { x: 0, y: 121.9, width: 1920, height: 836.2 },
  cropPx: { x: 192, y: 777, width: 1536, height: 216 },
  ocrInput: { width: 1280, height: 180 },
  ocrP50: 120.4,
  ocrP90: 300,
  ocrFrames: 412,
  backend: 'webgpu',
  providers: 'webgpu,wasm',
  maxQueue: 14,
  ocrFailures: 0,
};

const FULL: ScanDiagInput = {
  capture: CAPTURE,
  viewport: { width: 1272, height: 554 },
  dpr: 1.5,
  agent: { os: 'Windows 11 (platform 15.0.0)', browser: 'Edge 131.0.2903.70' },
  ocrStart: { modelSource: 'local', modelMs: 42.4, engineMs: 905 },
  ocrPlan: 'setting automatic (WebGPU when it works)',
};

describe('formatScanDiag', () => {
  it('writes every field when all are known', () => {
    expect(formatScanDiag(FULL)).toBe(
      ' Capture: stream 1920x1080, tab content 1920x836 at (0, 122) stream px, viewport 1272x554 CSS px at DPR 1.5,' +
        ' crop 1536x216 at (192, 777) stream px,' +
        ' OCR input 1280x180. OCR: 120 ms per frame (p50), 300 ms (p90) over 412 frames, WebGPU (providers webgpu,wasm),' +
        ' OCR failures 0, longest queue 14 frames. OCR start: model from the local copy in 42 ms, engine ready in 905 ms.' +
        ' OCR backend: setting automatic (WebGPU when it works).' +
        ' Machine: Windows 11 (platform 15.0.0), Edge 131.0.2903.70.',
    );
  });

  it('starts with a space so it appends to the rest of the line', () => {
    expect(formatScanDiag(FULL).startsWith(' Capture: ')).toBe(true);
  });

  it('rounds fractional pixels and keeps DPR short', () => {
    const line = formatScanDiag({
      ...FULL,
      viewport: { width: 1272.4, height: 553.6 },
      dpr: 1.2500001,
      capture: { ...CAPTURE, cropPx: { x: 191.6, y: 777.2, width: 1536.49, height: 215.5 } },
    });
    expect(line).toContain('viewport 1272x554 CSS px at DPR 1.25');
    expect(line).toContain('crop 1536x216 at (192, 777) stream px');
    expect(formatScanDiag({ ...FULL, dpr: 2 })).toContain('at DPR 2,');
  });

  it('names WASM, and leaves out the provider list when unknown', () => {
    const line = formatScanDiag({ ...FULL, capture: { ...CAPTURE, backend: 'wasm', providers: undefined } });
    expect(line).toContain(', WASM, OCR failures 0, longest queue');
  });

  it('says why WebGPU was not used next to the providers', () => {
    const line = formatScanDiag({
      ...FULL,
      capture: { ...CAPTURE, backend: 'wasm', providers: 'wasm', gpuNote: 'WebGPU device not created' },
    });
    expect(line).toContain(', WASM (providers wasm; WebGPU device not created), OCR failures 0, longest queue');
    const bare = formatScanDiag({
      ...FULL,
      capture: { ...CAPTURE, backend: 'wasm', providers: undefined, gpuNote: 'x' },
    });
    expect(bare).toContain(', WASM (x), OCR failures 0, longest queue');
  });

  it('says where the model came from and why the start failed', () => {
    const net = formatScanDiag({
      ...FULL,
      ocrStart: { modelSource: 'network', modelBytes: 6_439_773, modelMs: 3100, engineMs: 800, notStored: true },
    });
    expect(net).toContain('OCR start: model downloaded (6.4 MB) in 3100 ms, not kept locally, engine ready in 800 ms.');
    const mixed = formatScanDiag({ ...FULL, ocrStart: { modelSource: 'mixed', modelBytes: 27_157 } });
    expect(mixed).toContain('OCR start: model partly downloaded (0.0 MB), engine ?.');
    const failed = formatScanDiag({ ...FULL, ocrStart: { failed: 'OcrModelError: HTTP 403' } });
    expect(failed).toContain('OCR start: model ?, engine ?, failed: OcrModelError: HTTP 403.');
  });

  it('says when, why and how fast OCR moved from WebGPU to WASM mid-scan, and counts the failures', () => {
    const line = formatScanDiag({
      ...FULL,
      capture: {
        ...CAPTURE,
        backend: 'wasm',
        providers: 'wasm',
        gpuNote: 'WebGPU failed mid-scan: WebGPU device lost: unknown',
        ocrFailures: 1,
        backendSwitch: {
          videoSecond: 81.24,
          scanSecond: 12.51,
          reason: 'WebGPU device lost: unknown',
          rebuildMs: 903.4,
        },
      },
    });
    expect(line).toContain(
      ', WASM (providers wasm; WebGPU failed mid-scan: WebGPU device lost: unknown), switched from WebGPU to WASM' +
        ' mid-scan at video second 81.2 (12.5 s into the scan, rebuilt in 903 ms) after: WebGPU device lost: unknown,' +
        ' OCR failures 1, longest queue 14 frames.',
    );
    const failed = formatScanDiag({
      ...FULL,
      capture: {
        ...CAPTURE,
        ocrFailures: 2,
        backendSwitch: { videoSecond: 3, scanSecond: 1, reason: 'WebGPU failed on a frame: x', failed: 'Error: y' },
      },
    });
    expect(failed).toContain('(1.0 s into the scan, WASM rebuild failed: Error: y) after: WebGPU failed on a frame: x');
    expect(failed).toContain('OCR failures 2,');
  });

  it('gives the start-up self-check and the cost of its WASM reference', () => {
    const line = formatScanDiag({
      ...FULL,
      ocrStart: {
        modelSource: 'local',
        modelMs: 40,
        engineMs: 214,
        check: 'WebGPU against WASM: passed (Chinese 1, Latin 1)',
        checkMs: 74,
      },
    });
    expect(line).toContain(
      'OCR start: model from the local copy in 40 ms, engine ready in 214 ms, self-check WebGPU against WASM: passed (Chinese 1, Latin 1), WASM reference 74 ms.',
    );
  });

  it('marks every missing value with ? rather than 0', () => {
    const line = formatScanDiag({});
    expect(line).toBe(
      ' Capture: stream ?, tab content ? stream px, viewport ? CSS px at DPR ?, crop ? stream px, OCR input ?.' +
        ' OCR: no frame read, backend ?, OCR failures ?, longest queue ?. OCR start: model ?, engine ?. OCR backend: ?. Machine: ?, ?.',
    );
    expect(line).not.toMatch(/\b0x0\b|NaN|undefined/);
  });

  it('treats NaN, zero sizes from a stopped stream and a zero DPR as unknown where they mean "not measured"', () => {
    const line = formatScanDiag({
      viewport: { width: NaN, height: 554 },
      dpr: 0,
      capture: { ...CAPTURE, ocrP90: NaN, cropPx: { x: NaN, y: 0, width: 10, height: 10 } },
    });
    expect(line).toContain('viewport ? CSS px at DPR ?');
    expect(line).toContain('crop ? stream px');
    expect(line).toContain('120 ms per frame (p50), ? (p90)');
  });

  it('a scan stopped before OCR read anything says so', () => {
    const line = formatScanDiag({
      ...FULL,
      capture: { ...CAPTURE, ocrFrames: 0, ocrP50: undefined, ocrP90: undefined },
    });
    expect(line).toContain('OCR: no frame read, WebGPU');
  });

  it('uses the singular for one frame', () => {
    const line = formatScanDiag({ ...FULL, capture: { ...CAPTURE, ocrFrames: 1, maxQueue: 1 } });
    expect(line).toContain('over 1 frame,');
    expect(line).toContain('longest queue 1 frame.');
  });
});

describe('percentile', () => {
  it('nearest rank', () => {
    const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 90)).toBe(90);
    expect(percentile(xs, 100)).toBe(100);
    expect(percentile(xs, 0)).toBe(10);
  });

  it('does not depend on order and ignores non-numbers', () => {
    expect(percentile([300, NaN, 100, 200], 50)).toBe(200);
  });

  it('is undefined with nothing to rank', () => {
    expect(percentile([], 50)).toBeUndefined();
  });
});

describe('describeAgent', () => {
  const CHROME_MAC_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const EDGE_WIN_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

  it('tells Edge on Windows 11 from userAgentData', () => {
    expect(
      describeAgent(
        {
          brands: [
            { brand: 'Microsoft Edge', version: '131' },
            { brand: 'Chromium', version: '131' },
            { brand: 'Not_A Brand', version: '24' },
          ],
          fullVersionList: [
            { brand: 'Chromium', version: '131.0.6778.86' },
            { brand: 'Microsoft Edge', version: '131.0.2903.70' },
          ],
          platform: 'Windows',
          platformVersion: '15.0.0',
        },
        EDGE_WIN_UA,
      ),
    ).toEqual({ os: 'Windows 11 (platform 15.0.0)', browser: 'Edge 131.0.2903.70' });
  });

  it('Chrome on macOS, Windows 10', () => {
    const brands = [
      { brand: 'Chromium', version: '131' },
      { brand: 'Google Chrome', version: '131' },
    ];
    expect(describeAgent({ brands, platform: 'macOS', platformVersion: '15.1.0' }, CHROME_MAC_UA)).toEqual({
      os: 'macOS 15.1.0',
      browser: 'Chrome 131',
    });
    expect(describeAgent({ brands, platform: 'Windows', platformVersion: '10.0.0' }, '').os).toBe(
      'Windows 10 (platform 10.0.0)',
    );
  });

  it('falls back to the user agent string without userAgentData', () => {
    expect(describeAgent(undefined, EDGE_WIN_UA)).toEqual({
      os: 'Windows NT 10.0 (from user agent, 10 and 11 look the same)',
      browser: 'Edge 131.0.0.0',
    });
    expect(describeAgent(undefined, CHROME_MAC_UA)).toEqual({
      os: 'macOS (user agent says 10.15.7, frozen)',
      browser: 'Chrome 131.0.0.0',
    });
  });

  it('falls back field by field when the hints are only partial', () => {
    // High-entropy values refused: platform known, no version; brands empty.
    expect(describeAgent({ brands: [], platform: 'Windows' }, EDGE_WIN_UA)).toEqual({
      os: 'Windows',
      browser: 'Edge 131.0.0.0',
    });
  });

  it('gives ? when nothing is known', () => {
    expect(describeAgent(undefined, undefined)).toEqual({ os: '?', browser: '?' });
    expect(describeAgent({}, 'curl/8.0')).toEqual({ os: '?', browser: '?' });
  });
});

describe('cropFileName', () => {
  it('stamps local time and takes the extension from the image type', () => {
    const at = new Date(2026, 11, 19, 15, 30, 12).getTime();
    expect(cropFileName({ dataUrl: 'data:image/jpeg;base64,AAAA', at })).toBe('scan-crop-20261219-153012.jpg');
    expect(cropFileName({ dataUrl: 'data:image/png;base64,AAAA', at })).toBe('scan-crop-20261219-153012.png');
  });

  it('survives a bad time or an odd data URL', () => {
    expect(cropFileName({ dataUrl: 'nonsense', at: NaN })).toBe('scan-crop-unknown.img');
  });
});
