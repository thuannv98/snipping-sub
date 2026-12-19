import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyKeyTestError, keyTestMessageKey, resolveBaseUrl, type KeyTestOutcome } from '../../lib/key-test';
import { LlmError } from '../../lib/llm';
import {
  errorAction,
  errorMessageKey,
  isSameTarget,
  JOB_ERROR_CODES,
  popupView,
  savedState,
} from '../../lib/popup-view';
import { DEFAULT_SETTINGS } from '../../lib/store';
import type { JobStatus } from '../../lib/job-protocol';
import { jobErrorDiag } from '../../lib/popup-view';
import type { JobPhase } from '../../lib/types';

const messages = JSON.parse(
  readFileSync(new URL('../../public/_locales/vi/messages.json', import.meta.url), 'utf8'),
) as Record<string, { message: string }>;
const vi = (key: string) => messages[key]?.message;

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567' };
const KEY = 'douyin:7412345678901234567';

function state(phase: JobPhase, extra: Partial<JobStatus> = {}): JobStatus {
  return { phase, tabId: TAB.id, episodeKey: KEY, progress: 0.42, ...extra };
}

describe('popupView main button', () => {
  const cases: Array<[JobPhase, string, boolean, string]> = [
    ['idle', 'actionScanAndTranslate', true, 'start'],
    ['scanning', 'actionStop', true, 'stop'],
    ['translating', 'actionStop', true, 'stop'],
    ['ready', 'actionScanAndTranslate', true, 'start'],
    ['error', 'actionScanAndTranslate', true, 'start'],
  ];
  for (const [phase, label, enabled, action] of cases)
    it(`${phase}: ${label}, ${enabled ? 'enabled' : 'disabled'}`, () => {
      const v = popupView(state(phase, { error: { code: 'scan', message: '' } }), TAB);
      expect(v.button).toEqual({ label, enabled, action });
    });

  it('uses the agreed Vietnamese labels', () => {
    expect(vi('actionScanAndTranslate')).toBe('Quét và dịch');
    expect(vi('actionStop')).toBe('Dừng');
    expect(vi('actionShowTranslation')).toBe('Hiện bản dịch');
    expect(vi('actionContinueTranslation')).toBe('Dịch tiếp');
    expect(vi('actionRetranslate')).toBe('Dịch lại');
    expect(vi('actionRescan')).toBe('Quét lại');
  });

  it('names the start button after what is saved for the video', () => {
    expect(popupView(state('idle'), TAB, 'none').button.label).toBe('actionScanAndTranslate');
    expect(popupView(state('idle'), TAB, 'scanned').button.label).toBe('actionContinueTranslation');
    expect(popupView(state('idle'), TAB, 'translated').button.label).toBe('actionShowTranslation');
  });

  it('keeps the button live when ready, so a reloaded page can show the translation again', () => {
    const v = popupView(state('ready'), TAB, 'translated');
    expect(v.button).toEqual({ label: 'actionShowTranslation', enabled: true, action: 'start' });
    expect(v.message?.key).toBe('phaseReady');
  });

  it('offers redo buttons only when something is saved and nothing runs', () => {
    expect(popupView(state('idle'), TAB, 'none').redo).toEqual([]);
    expect(popupView(state('idle'), TAB, 'scanned').redo).toEqual(['retranslate', 'rescan']);
    expect(popupView(state('ready'), TAB, 'translated').redo).toEqual(['retranslate', 'rescan']);
    expect(popupView(state('error', { error: { code: 'quota', message: '' } }), TAB, 'translated').redo).toEqual([
      'retranslate',
      'rescan',
    ]);
    expect(popupView(state('scanning'), TAB, 'translated').redo).toEqual([]);
    expect(popupView(undefined, undefined, 'translated').redo).toEqual([]);
  });

  it('reads a stored episode as a saved state', () => {
    const ep = { key: KEY, url: TAB.url, site: '', scannedAt: 1, videoSeconds: 1, scanRate: 8, holes: [] };
    const cue = { start: 0, end: 1, source: '好' };
    expect(savedState(undefined)).toBe('none');
    expect(savedState({ ...ep, cues: [] })).toBe('none');
    expect(savedState({ ...ep, cues: [cue] })).toBe('scanned');
    expect(savedState({ ...ep, cues: [cue], translation: { provider: 'g', model: 'm', at: 1, complete: false } })).toBe(
      'scanned',
    );
    const done = { provider: 'g', model: 'm', at: 1, complete: true };
    expect(savedState({ ...ep, cues: [{ ...cue, text: 'Được' }], translation: done })).toBe('translated');
    // Marked complete by an earlier version with a line missing: offered as Continue translating.
    expect(savedState({ ...ep, cues: [cue], translation: done })).toBe('scanned');
  });

  it('shows Start before the service worker answers', () => {
    expect(popupView(undefined, TAB).button).toEqual({
      label: 'actionScanAndTranslate',
      enabled: true,
      action: 'start',
    });
  });

  it('disables Start when there is no usable tab', () => {
    const v = popupView(undefined, undefined);
    expect(v.button.enabled).toBe(false);
    expect(v.message?.key).toBe('noTab');
  });

  it('offers Start on another tab or another video when this run is ready', () => {
    expect(popupView(state('ready'), { id: 8, url: TAB.url }).button.action).toBe('start');
    expect(popupView(state('ready'), { id: 7, url: 'https://www.douyin.com/video/1' }).button.action).toBe('start');
  });

  it('on the tab that moved to another video during the run, says the translation is saved for the scanned one', () => {
    const other = { id: 7, url: 'https://www.douyin.com/video/1' };
    const v = popupView(state('ready', { pageMoved: true }), other, 'none');
    expect(v.message?.key).toBe('phaseReadyPageMoved');
    expect(v.button).toEqual({ label: 'actionScanAndTranslate', enabled: true, action: 'start' });
    expect(vi('phaseReadyPageMoved')).toMatch(/đã được lưu/);
    // Back on the scanned video: the plain ready message.
    expect(popupView(state('ready', { pageMoved: true }), TAB).message?.key).toBe('phaseReady');
    // Another tab: nothing about this run.
    expect(popupView(state('ready', { pageMoved: true }), { id: 8, url: other.url }).message).toBe(undefined);
  });

  it('ready while the overlay waits for the video: says it will show once the video is there', () => {
    const v = popupView(state('ready', { overlayPending: true }), TAB, 'translated');
    expect(v.message?.key).toBe('phaseReadyOverlayPending');
    expect(v.button).toEqual({ label: 'actionShowTranslation', enabled: true, action: 'start' });
    expect(vi('phaseReadyOverlayPending')).toMatch(/Hiện bản dịch/);
    expect(popupView(state('ready'), TAB, 'translated').message?.key).toBe('phaseReady');
  });

  it('keeps Stop on any tab while a run is active', () => {
    expect(popupView(state('scanning'), { id: 99 }).button.action).toBe('stop');
  });
});

describe('popupView progress', () => {
  it('shows a bar and percentage per phase', () => {
    const scan = popupView(state('scanning', { progress: 0.256 }), TAB);
    expect(scan.progress).toEqual({ label: 'phaseScanning', value: 0.256 });
    expect(scan.message).toEqual({ key: 'phaseScanning', subs: ['26'] });
    const tr = popupView(state('translating', { progress: 1.5 }), TAB);
    expect(tr.progress).toEqual({ label: 'phaseTranslating', value: 1 });
    expect(tr.message?.subs).toEqual(['100']);
  });

  it('has no bar when idle, ready or failed', () => {
    for (const phase of ['idle', 'ready', 'error'] as const)
      expect(popupView(state(phase), TAB).progress).toBe(undefined);
  });
});

describe('error messages', () => {
  const expected: Record<string, string> = {
    'bad-url': 'errorBadUrl',
    'no-region': 'errorNoRegion',
    'no-video': 'errorNoVideo',
    'region-off-screen': 'errorRegionOffScreen',
    capture: 'errorCapture',
    scan: 'errorScan',
    'no-cues': 'errorNoCues',
    interrupted: 'errorInterrupted',
    overlay: 'errorOverlay',
    'no-key': 'errorNoKey',
    'bad-key': 'errorBadKey',
    quota: 'errorQuota',
    network: 'errorNetwork',
    server: 'errorServer',
    provider: 'errorProvider',
    internal: 'errorInternal',
  };

  it('covers every JobErrorCode', () => {
    expect([...JOB_ERROR_CODES].sort()).toEqual(Object.keys(expected).sort());
  });

  for (const [code, key] of Object.entries(expected))
    it(`${code} -> ${key}`, () => {
      expect(errorMessageKey(code)).toBe(key);
      const v = popupView(state('error', { error: { code, message: 'dev note' } }), TAB);
      expect(v.error?.key).toBe(key);
      // A plain Vietnamese sentence that says what to do, with no em dash.
      const text = vi(key)!;
      expect(text).toMatch(/\.$/);
      expect(text).not.toMatch(/[—–]/);
    });

  it('matches the spec wording for no-key', () => {
    expect(vi('errorNoKey')).toBe('Chưa có API key. Mở Cài đặt để nhập.');
  });

  it('reads an unknown code as internal', () => {
    expect(errorMessageKey('something-new')).toBe('errorInternal');
  });

  it('leads no-region straight to picking a region, and key errors to settings', () => {
    expect(errorAction('no-region')).toBe('pick-region');
    expect(errorAction('no-cues')).toBe('pick-region');
    expect(errorAction('no-key')).toBe('open-settings');
    expect(errorAction('bad-key')).toBe('open-settings');
    expect(errorAction('quota')).toBe(undefined);
    expect(popupView(state('error', { error: { code: 'no-region', message: '' } }), TAB).error?.action).toBe(
      'pick-region',
    );
  });

  it('does not show an error from another tab', () => {
    const v = popupView(state('error', { error: { code: 'no-key', message: '' } }), { id: 8 });
    expect(v.error).toBe(undefined);
  });

  it('never shows the developer message', () => {
    const v = popupView(state('error', { error: { code: 'quota', message: 'HTTP 429 secret' } }), TAB);
    expect(JSON.stringify(v)).not.toContain('secret');
  });
});

describe('isSameTarget', () => {
  it('compares tab id and episode key', () => {
    expect(isSameTarget(state('ready'), TAB)).toBe(true);
    expect(isSameTarget(state('ready'), { id: 7 })).toBe(true);
    expect(isSameTarget(state('ready'), { id: 7, url: 'not a url' })).toBe(true);
    expect(isSameTarget(state('ready'), undefined)).toBe(false);
  });
});

describe('translation waiting and lines left (B-03)', () => {
  it('says the run waits for the server, and how many seconds remain', () => {
    const waiting: JobStatus = { ...state('translating'), wait: { seconds: 14 } };
    const v = popupView(waiting, TAB, 'scanned');
    expect(v.message).toEqual({ key: 'phaseWaitingServer', subs: ['14', '42'] });
    expect(v.button.action).toBe('stop');
    expect(vi('phaseWaitingServer')).toMatch(/máy chủ/i);
    expect(vi('phaseWaitingServer')).toContain('$1 giây');
    expect(popupView(state('translating'), TAB).message?.key).toBe('phaseTranslating');
  });

  it('adds the exact count of lines left to a translation error', () => {
    const failed: JobStatus = { ...state('error', { error: { code: 'server', message: '' } }), untranslated: 80 };
    const v = popupView(failed, TAB, 'scanned');
    expect(v.error).toEqual({ key: 'errorServer', action: undefined, untranslated: 80 });
    expect(v.button.label).toBe('actionContinueTranslation');
    expect(vi('errorLinesLeft')).toContain('$1 câu');
    expect(popupView(state('error', { error: { code: 'server', message: '' } }), TAB).error?.untranslated).toBe(
      undefined,
    );
  });
});

describe('key test', () => {
  it('classifies like the translator', () => {
    expect(classifyKeyTestError(new LlmError(401, 'HTTP 401'))).toBe('bad-key');
    expect(classifyKeyTestError(new LlmError(403, 'HTTP 403'))).toBe('bad-key');
    expect(classifyKeyTestError(new LlmError(400, 'HTTP 400: API_KEY_INVALID'))).toBe('bad-key');
    expect(classifyKeyTestError(new LlmError(400, 'HTTP 400: bad model'))).toBe('provider');
    expect(classifyKeyTestError(new LlmError(429, 'HTTP 429'))).toBe('quota');
    expect(classifyKeyTestError(new LlmError(500, 'HTTP 500'))).toBe('server');
    expect(classifyKeyTestError(new TypeError('Failed to fetch'))).toBe('network');
  });

  it('has a message for every outcome', () => {
    const outcomes: KeyTestOutcome[] = ['ok', 'no-key', 'bad-key', 'quota', 'network', 'server', 'provider'];
    for (const o of outcomes) expect(vi(keyTestMessageKey(o))).toBeTruthy();
  });

  it('uses the same base URL as a translation run', () => {
    expect(resolveBaseUrl(DEFAULT_SETTINGS)).toBe('https://generativelanguage.googleapis.com/v1beta');
    expect(resolveBaseUrl({ ...DEFAULT_SETTINGS, provider: 'openai-compatible', model: 'm' })).toBe(
      'https://api.openai.com/v1',
    );
    expect(
      resolveBaseUrl({ ...DEFAULT_SETTINGS, provider: 'openai-compatible', model: 'm', baseUrl: 'https://x.test/v1' }),
    ).toBe('https://x.test/v1');
  });
});

describe('messages.json', () => {
  it('has no em dashes', () => {
    for (const [key, { message }] of Object.entries(messages)) expect(message, key).not.toMatch(/[—–]/);
  });
});

describe('jobErrorDiag', () => {
  it('is the code and message of a job in error, and nothing otherwise', () => {
    expect(
      jobErrorDiag(state('error', { error: { code: 'overlay', message: 'Overlay refused the cues: no reply' } })),
    ).toBe('Job error (overlay): Overlay refused the cues: no reply');
    expect(jobErrorDiag(state('error', { error: { code: 'internal', message: '' } }))).toBe('Job error (internal)');
    expect(jobErrorDiag(state('error'))).toBe(undefined);
    expect(jobErrorDiag(state('ready', { error: { code: 'x', message: 'y' } }))).toBe(undefined);
    expect(jobErrorDiag(undefined)).toBe(undefined);
  });
});
