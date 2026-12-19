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
  cropPx: { x: 192, y: 777, width: 1536, height: 216 },
  ocrInput: { width: 1280, height: 180 },
  ocrP50: 120.4,
  ocrP90: 300,
  ocrFrames: 412,
  backend: 'webgpu',
  providers: 'webgpu,wasm',
  maxQueue: 14,
};

const FULL: ScanDiagInput = {
  capture: CAPTURE,
  viewport: { width: 1272, height: 554 },
  dpr: 1.5,
  agent: { os: 'Windows 11 (platform 15.0.0)', browser: 'Edge 131.0.2903.70' },
};

describe('formatScanDiag', () => {
  it('writes every field when all are known', () => {
    expect(formatScanDiag(FULL)).toBe(
      ' Capture: stream 1920x1080, viewport 1272x554 CSS px at DPR 1.5, crop 1536x216 at (192, 777) stream px,' +
        ' OCR input 1280x180. OCR: 120 ms per frame (p50), 300 ms (p90) over 412 frames, WebGPU (providers webgpu,wasm),' +
        ' longest queue 14 frames. Machine: Windows 11 (platform 15.0.0), Edge 131.0.2903.70.',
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
    expect(line).toContain(', WASM, longest queue');
  });

  it('marks every missing value with ? rather than 0', () => {
    const line = formatScanDiag({});
    expect(line).toBe(
      ' Capture: stream ?, viewport ? CSS px at DPR ?, crop ? stream px, OCR input ?.' +
        ' OCR: no frame read, backend ?, longest queue ?. Machine: ?, ?.',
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
