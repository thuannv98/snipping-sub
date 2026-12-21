import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyKeyTestError, keyTestMessageKey, resolveBaseUrl, type KeyTestOutcome } from '../../lib/key-test';
import { LlmError } from '../../lib/llm';
import {
  draftProgress,
  errorAction,
  errorMessageKey,
  isSameTarget,
  JOB_ERROR_CODES,
  popupView,
  rescanWarning,
  savedState,
  untranslatedCount,
  withoutDraft,
} from '../../lib/popup-view';
import { DEFAULT_SETTINGS } from '../../lib/store';
import type { JobStatus } from '../../lib/job-protocol';
import { episodeLabel, jobErrorDiag, retryHint } from '../../lib/popup-view';
import type { Episode, JobPhase } from '../../lib/types';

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
    expect(popupView(state('ready', { pageMoved: true }), TAB, 'translated').message?.key).toBe('phaseReady');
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

  it('ready with lines still untranslated: says how many, why the button continues, and that lines can be edited', () => {
    const v = popupView(state('ready'), TAB, 'scanned', false, 3);
    expect(v.button).toEqual({ label: 'actionContinueTranslation', enabled: true, action: 'start' });
    expect(v.message).toEqual({ key: 'phaseReadyIncomplete', subs: ['3'] });
    expect(vi('phaseReadyIncomplete')).toMatch(/\$1 câu chưa dịch/);
    expect(vi('phaseReadyIncomplete')).toMatch(/Dịch tiếp/);
    expect(vi('phaseReadyIncomplete')).toMatch(/sửa tay/);
    // No longer the message that contradicts the button.
    expect(vi('phaseReadyIncomplete')).not.toMatch(/Hiện bản dịch/);
    // Marked incomplete yet every line has a text: no count to give.
    expect(popupView(state('ready'), TAB, 'scanned', false, 0).message?.key).toBe('phaseReadyIncompleteNoCount');
    expect(vi('phaseReadyIncompleteNoCount')).toMatch(/Dịch tiếp/);
    // The overlay still waiting for the video wins: that is why nothing shows.
    expect(popupView(state('ready', { overlayPending: true }), TAB, 'scanned', false, 3).message?.key).toBe(
      'phaseReadyOverlayPending',
    );
  });

  it('counts the lines without a translation', () => {
    expect(untranslatedCount(undefined)).toBe(0);
    const ep = {
      key: KEY,
      url: TAB.url,
      site: 'https://www.douyin.com',
      scannedAt: 1,
      videoSeconds: 10,
      scanRate: 8 as const,
      holes: [],
      cues: [
        { start: 0, end: 1, source: 'a', text: 'A' },
        { start: 1, end: 2, source: 'b' },
        { start: 2, end: 3, source: 'c', text: '' },
      ],
    };
    expect(untranslatedCount(ep)).toBe(1);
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

  it('says how many frames OCR still reads once the video has finished seeking (C-04)', () => {
    const v = popupView(state('scanning', { progress: 0.873, ocrLeft: 12 }), TAB);
    expect(v.progress).toEqual({ label: 'phaseScanning', value: 0.873 });
    expect(v.message).toEqual({ key: 'phaseScanningOcr', subs: ['12', '87'] });
    expect(vi('phaseScanningOcr')).toMatch(/đọc nốt \$1 khung/);
    // Not while translating, even if a stale count were there.
    expect(popupView(state('translating', { ocrLeft: 3 }), TAB).message?.key).toBe('phaseTranslating');
  });

  it('says the OCR model is downloading instead of a silent 0%', () => {
    const v = popupView(state('scanning', { progress: 0, modelDownload: 0.456 }), TAB);
    expect(v.button.action).toBe('stop');
    expect(v.progress).toEqual({ label: 'phaseScanning', value: 0 });
    expect(v.message).toEqual({ key: 'phaseLoadingModel', subs: ['46'] });
    expect(vi('phaseLoadingModel')).toMatch(/mô hình đọc chữ.*\$1%/);
    expect(popupView(state('scanning', { progress: 0 }), TAB).message?.key).toBe('phaseScanning');
    expect(popupView(state('translating', { modelDownload: 0.5 }), TAB).message?.key).toBe('phaseTranslating');
  });

  it('says the reading engine is starting once the download is complete, not "100%"', () => {
    const v = popupView(state('scanning', { progress: 0, modelDownload: 1 }), TAB);
    expect(v.button.action).toBe('stop');
    expect(v.message).toEqual({ key: 'phaseStartingOcr', subs: [] });
    expect(vi('phaseStartingOcr')).toMatch(/khởi động bộ đọc chữ/);
  });

  it('start-again says the model is ready and to press once more', () => {
    const v = popupView(
      { phase: 'error', tabId: TAB.id, progress: 0, error: { code: 'start-again', message: 'x' } },
      TAB,
    );
    expect(v.error).toEqual({ key: 'errorStartAgain', action: undefined });
    expect(vi('errorStartAgain')).toMatch(/sẵn sàng.*chưa bị đụng tới.*Bấm lại nút ở trên/s);
  });

  it('a failed model download does not read as a capture problem', () => {
    expect(vi('errorOcrModel')).toMatch(/mô hình đọc chữ/);
    expect(vi('errorOcrModel')).toMatch(/mạng/);
    expect(vi('errorOcrModel')).not.toMatch(/Tải lại trang/);
  });

  it('tells about a slow machine only while scanning with the flag set (C-04)', () => {
    expect(popupView(state('scanning', { slowMachine: true }), TAB).notice).toBe('noticeSlowMachine');
    expect(popupView(state('scanning'), TAB).notice).toBeUndefined();
    expect(popupView(state('ready', { slowMachine: true }), TAB).notice).toBeUndefined();
    expect(vi('noticeSlowMachine')).toMatch(/chậm/);
    expect(vi('noticeSlowMachine')).not.toMatch(/WebGPU|Tool/);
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
    'live-video': 'errorLiveVideo',
    capture: 'errorCapture',
    'ocr-model': 'errorOcrModel',
    'ocr-init': 'errorOcrInit',
    'start-again': 'errorStartAgain',
    scan: 'errorScan',
    'scan-stalled': 'errorScanStalled',
    'no-cues': 'errorNoCues',
    interrupted: 'errorInterrupted',
    overlay: 'errorOverlay',
    'storage-full': 'errorStorageFull',
    'storage-full-translate': 'errorStorageFullTranslate',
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

  describe('an error raised after the page moved to another video', () => {
    const MOVED_URL = 'https://www.douyin.com/video/7499999999999999999';
    const MOVED_KEY = 'douyin:7499999999999999999';
    const moved = (code: string) => state('error', { error: { code, message: '' }, movedTo: MOVED_KEY });

    it.each(['start-again', 'scan-stalled', 'interrupted'])('%s shows on the video the tab moved to', (code) => {
      const v = popupView(moved(code), { id: TAB.id, url: MOVED_URL });
      expect(v.error?.key).toBe(errorMessageKey(code));
      expect(v.button.action).toBe('start');
    });

    it('start-again still shows on the scanned video', () => {
      expect(popupView(moved('start-again'), TAB).error?.key).toBe('errorStartAgain');
    });

    it('not on a third video, nor on another tab with the moved-to video', () => {
      expect(popupView(moved('start-again'), { id: TAB.id, url: 'https://www.douyin.com/video/1' }).error).toBe(
        undefined,
      );
      expect(popupView(moved('start-again'), { id: 8, url: MOVED_URL }).error).toBe(undefined);
    });

    it('without a moved key, an error stays on the scanned video only', () => {
      const plain = state('error', { error: { code: 'start-again', message: '' } });
      expect(popupView(plain, { id: TAB.id, url: MOVED_URL }).error).toBe(undefined);
    });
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

  it('says the connection is lost, or the rate limit hit, when that is why the run waits', () => {
    const at = (reason: 'network' | 'server' | 'quota') =>
      popupView({ ...state('translating'), wait: { seconds: 6, reason } }, TAB, 'scanned').message;
    expect(at('network')).toEqual({ key: 'phaseWaitingNetwork', subs: ['6', '42'] });
    expect(at('server')).toEqual({ key: 'phaseWaitingServer', subs: ['6', '42'] });
    expect(at('quota')).toEqual({ key: 'phaseWaitingQuota', subs: ['6', '42'] });
    expect(vi('phaseWaitingNetwork')).toMatch(/mất kết nối/i);
    for (const key of ['phaseWaitingNetwork', 'phaseWaitingQuota'] as const) {
      expect(vi(key)).toContain('$1 giây');
      expect(vi(key)).toContain('$2%');
    }
  });

  it('adds the exact count of lines left to a translation error', () => {
    const failed: JobStatus = { ...state('error', { error: { code: 'server', message: '' } }), untranslated: 80 };
    const v = popupView(failed, TAB, 'scanned');
    expect(v.error).toEqual({ key: 'errorServer', action: undefined, untranslated: 80, hint: 'hintContinue' });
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

  it('a key saved for another server asks to check the base URL or enter the key again', () => {
    expect(keyTestMessageKey('other-server')).toBe('keyOtherServer');
    for (const k of ['keyOtherServer', 'keyOtherServerHosts', 'errorKeyOtherServer'])
      expect(vi(k)).toMatch(/địa chỉ máy chủ.*nhập lại key/);
    expect(vi('keyOtherServerHosts')).toContain('$1');
    expect(vi('keyOtherServerHosts')).toContain('$2');
    expect(vi('keyPlaceholderOtherServer')).toBeTruthy();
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

const EP: Episode = {
  key: KEY,
  url: TAB.url,
  site: 'https://www.douyin.com',
  scannedAt: 1,
  videoSeconds: 1,
  scanRate: 8,
  holes: [],
  cues: [
    { start: 0, end: 1, source: '好', text: 'Được' },
    { start: 1, end: 2, source: '走', text: 'Đi' },
  ],
  translation: { provider: 'g', model: 'm', at: 1, complete: true },
};

describe('unfinished retranslation draft', () => {
  const draft: Episode = {
    ...EP,
    retranslation: {
      cues: [
        { start: 0, end: 1, source: '好', text: 'Ừ' },
        { start: 1, end: 2, source: '走' },
      ],
    },
  };

  it('counts the draft lines done, and nothing without a draft', () => {
    expect(draftProgress(undefined)).toBeUndefined();
    expect(draftProgress(EP)).toBeUndefined();
    expect(draftProgress(draft)).toEqual({ done: 1, total: 2 });
    expect(withoutDraft(draft)).toEqual(EP);
  });

  it('keeps Continue translating as the main button and adds the draft when no run is active', () => {
    const d = draftProgress(draft);
    expect(savedState(draft)).toBe('scanned');
    const idle = popupView(state('idle'), TAB, savedState(draft), false, 0, d);
    expect(idle.button.label).toBe('actionContinueTranslation');
    expect(idle.draft).toEqual({ done: 1, total: 2 });
    // The run that left the draft failed: the error stays, the draft is offered beside it.
    const failed = popupView(state('error', { error: { code: 'quota', message: '' } }), TAB, 'scanned', false, 0, d);
    expect(failed.error?.key).toBe('errorQuota');
    expect(failed.draft).toEqual(d);
    // Ready on this video with a draft: no "lines left" message about the live translation.
    const ready = popupView(state('ready'), TAB, 'scanned', false, 0, d);
    expect(ready.message).toBeUndefined();
    expect(ready.draft).toEqual(d);
  });

  it('has no draft while a run is active or without a tab', () => {
    const d = { done: 1, total: 2 };
    expect(popupView(state('translating'), TAB, 'scanned', false, 0, d).draft).toBeUndefined();
    expect(popupView(state('scanning'), TAB, 'scanned', false, 0, d).draft).toBeUndefined();
    expect(popupView(undefined, undefined, 'scanned', false, 0, d).draft).toBeUndefined();
  });

  it('has Vietnamese text that says the old translation is still in use', () => {
    expect(vi('draftPending')).toContain('$1/$2');
    expect(vi('draftPending')).toContain('Bản dịch cũ');
    expect(vi('draftShowOld')).toBe('Hiện bản dịch cũ');
    // One name for the draft everywhere.
    expect(vi('draftDiscard')).toBe('Bỏ bản dịch lại đang dở');
    for (const k of ['draftPending', 'draftDiscardConfirm', 'draftDiscardWarning', 'draftDiscarded'])
      expect(vi(k), k).toMatch(/[Bb]ản dịch lại đang dở/);
    for (const k of ['draftShowOldShown', 'draftShowOldFailed', 'draftDiscardWarning', 'draftDiscarded'])
      expect(vi(k), k).toBeTruthy();
  });
});

describe('rescan warning', () => {
  it('warns about hand edits, and about any imported episode', () => {
    expect(rescanWarning(undefined)).toBeUndefined();
    expect(rescanWarning(EP)).toBeUndefined();
    const edited = { ...EP, cues: [{ ...EP.cues[0]!, edited: true }, EP.cues[1]!] };
    expect(rescanWarning(edited)).toEqual({ key: 'rescanEditedWarning', subs: ['1'] });
    const imported: Episode = {
      ...EP,
      cues: EP.cues.map((c) => ({ ...c, source: '' })),
      translation: { provider: 'import', model: 'srt', at: 1, complete: true },
    };
    expect(rescanWarning(imported)).toEqual({ key: 'rescanImportedWarning', subs: ['2'] });
    expect(vi('rescanImportedWarning')).toContain('$1');
  });
});

describe('a saved translation with no text at all', () => {
  const empty: Episode = { ...EP, cues: EP.cues.map((c) => ({ ...c, text: '' })) };

  it('reads as empty, not as a translation to show', () => {
    expect(savedState(empty)).toBe('empty');
    expect(savedState({ ...EP, cues: [{ ...EP.cues[0]!, text: '  ' }] })).toBe('empty');
    expect(savedState({ ...EP, cues: [{ ...EP.cues[0]!, text: '' }, EP.cues[1]!] })).toBe('translated');
  });

  it('disables the main button and says why, idle or ready', () => {
    for (const s of [state('idle'), state('ready'), undefined]) {
      const v = popupView(s, TAB, 'empty');
      expect(v.button).toEqual({ label: 'actionNothingToShow', enabled: false, action: 'start' });
      expect(v.message?.key).toBe('savedNoTranslatedText');
      expect(v.redo).toEqual(['retranslate', 'rescan']);
    }
    expect(vi('actionNothingToShow')).toBeTruthy();
    expect(vi('savedNoTranslatedText')).toContain('Quét lại');
  });
});

describe('stale job state (the cause was fixed, or the run is elsewhere)', () => {
  const err = (code: string) => state('error', { error: { code, message: '' } });

  it('drops no-region once a region is saved, and keeps it while unknown or still missing', () => {
    expect(popupView(err('no-region'), TAB, 'none', false, 0, undefined, { hasRegion: true }).error).toBeUndefined();
    expect(popupView(err('no-region'), TAB, 'none', false, 0, undefined, { hasRegion: false }).error?.key).toBe(
      'errorNoRegion',
    );
    expect(popupView(err('no-region'), TAB).error?.key).toBe('errorNoRegion');
    const fixed = popupView(err('no-region'), TAB, 'none', false, 0, undefined, { hasRegion: true });
    expect(fixed.button).toEqual({ label: 'actionScanAndTranslate', enabled: true, action: 'start' });
    expect(vi('regionSaved')).toContain('Mở lại tiện ích và bấm Quét và dịch.');
  });

  it('drops no-key once a key is saved, and bad-key once a new key was saved after the run', () => {
    expect(popupView(err('no-key'), TAB, 'none', false, 0, undefined, { hasKey: true }).error).toBeUndefined();
    expect(popupView(err('no-key'), TAB, 'none', false, 0, undefined, { hasKey: false }).error?.key).toBe('errorNoKey');
    // A key that was saved all along is the one refused.
    expect(popupView(err('bad-key'), TAB, 'none', false, 0, undefined, { hasKey: true }).error?.key).toBe(
      'errorBadKey',
    );
    expect(popupView(err('bad-key'), TAB, 'none', false, 0, undefined, { keyChanged: true }).error).toBeUndefined();
    // Other errors are not touched by what is fixed.
    expect(popupView(err('quota'), TAB, 'scanned', false, 0, undefined, { hasKey: true }).error?.key).toBe(
      'errorQuota',
    );
  });

  it('names the button that is shown in a scan error: Quét và dịch, or Quét lại once something is saved', () => {
    for (const code of ['interrupted', 'no-cues']) {
      expect(popupView(err(code), TAB, 'none').error?.hint).toBe('hintScanAndTranslate');
      expect(popupView(err(code), TAB, 'translated').error?.hint).toBe('hintRescan');
      expect(popupView(err(code), TAB, 'translated').button.label).toBe('actionShowTranslation');
    }
    for (const key of ['errorInterrupted', 'errorNoCues']) expect(vi(key)).not.toMatch(/Quét và dịch|Quét lại/);
    expect(vi('hintScanAndTranslate')).toContain('Quét và dịch');
    expect(vi('hintRescan')).toContain('Quét lại');
  });

  it('names Dịch tiếp only when it is the button shown after a translation error', () => {
    for (const code of ['quota', 'network', 'server']) {
      expect(retryHint(code, 'scanned', false)).toBe('hintContinue');
      // A failed retranslation that saved no draft: the main button shows the old one, Dịch lại tries again.
      expect(retryHint(code, 'translated', false)).toBe('hintRetranslate');
      expect(retryHint(code, 'translated', true)).toBe('hintRescan');
      expect(retryHint(code, 'none', false)).toBe('hintScanAndTranslate');
      expect(vi(errorMessageKey(code))).not.toContain('Dịch tiếp');
    }
    const v = popupView(err('network'), TAB, 'translated');
    expect(v.button.label).toBe('actionShowTranslation');
    expect(v.redo).toContain('retranslate');
    expect(v.error?.hint).toBe('hintRetranslate');
    expect(vi('hintRetranslate')).toContain('Dịch lại');
    expect(vi('hintContinue')).toContain('Dịch tiếp');
    expect(retryHint('capture', 'none', false)).toBeUndefined();
  });

  it('storage full: names the main button, which saves the kept scan (no rescan) or continues the translation', () => {
    expect(popupView(err('storage-full'), TAB, 'none').error?.hint).toBe('hintKeptScanAndTranslate');
    expect(popupView(err('storage-full'), TAB, 'scanned').error?.hint).toBe('hintKeptContinue');
    expect(popupView(err('storage-full'), TAB, 'translated').error?.hint).toBe('hintKeptShow');
    expect(vi('hintKeptScanAndTranslate')).toContain('Quét và dịch');
    expect(vi('hintKeptContinue')).toContain('Dịch tiếp');
    expect(vi('hintKeptShow')).toContain('Hiện bản dịch');
    // Kept until the browser closes, not "until the service worker stops".
    expect(vi('errorStorageFull')).toContain('đóng trình duyệt');
    expect(vi('errorStorageFull')).toContain('Video đã lưu');

    // During translation the scan is saved: only the failing batch is lost, and Dịch tiếp goes on.
    expect(popupView(err('storage-full-translate'), TAB, 'scanned').error?.hint).toBe('hintContinue');
    expect(popupView(err('storage-full-translate'), TAB, 'translated').error?.hint).toBe('hintRetranslate');
    expect(vi('errorStorageFullTranslate')).toContain('Video đã lưu');
    expect(vi('errorStorageFullTranslate')).not.toMatch(/quét vừa xong|giữ tạm/);
  });

  it('falls through to the default view when ready but the episode was deleted', () => {
    const v = popupView(state('ready'), TAB, 'none');
    expect(v.message).toBeUndefined();
    expect(v.button).toEqual({ label: 'actionScanAndTranslate', enabled: true, action: 'start' });
    expect(popupView(state('ready', { overlayPending: true }), TAB, 'none').message).toBeUndefined();
  });

  it('says a run on another tab is the one Stop stops', () => {
    const other = { id: 8, url: 'https://www.youtube.com/watch?v=abc' };
    const scan = popupView(state('scanning'), other, 'translated');
    expect(scan.button.action).toBe('stop');
    expect(scan.message?.key).toBe('phaseOtherTabScanning');
    expect(scan.redo).toEqual([]);
    expect(popupView(state('translating'), other).message?.key).toBe('phaseOtherTabTranslating');
    // On the run's own tab: the usual progress text.
    expect(popupView(state('scanning'), TAB).message?.key).toBe('phaseScanning');
    expect(vi('phaseOtherTabScanning')).toBe('Đang quét một video ở thẻ khác. Bấm Dừng sẽ dừng lượt đó.');
  });
});

describe('episodeLabel', () => {
  it('reads as the page address without scheme or www, falling back to the key', () => {
    expect(episodeLabel({ key: 'youtube:abc', url: 'https://www.youtube.com/watch?v=abc' })).toBe(
      'youtube.com/watch?v=abc',
    );
    expect(episodeLabel({ key: KEY, url: TAB.url })).toBe('douyin.com/video/7412345678901234567');
    expect(episodeLabel({ key: 'k', url: 'https://example.com/phim/t%E1%BA%ADp-1' })).toBe('example.com/phim/tập-1');
    expect(episodeLabel({ key: 'k', url: 'not a url' })).toBe('k');
    expect(episodeLabel({ key: 'k', url: 'javascript:alert(1)' })).toBe('k');
  });

  it('has Vietnamese text for the delete confirmation and the settings note', () => {
    expect(vi('episodeDeleteLabel')).toBe('Xoá $1');
    expect(vi('episodeDeleteAsk')).toBeTruthy();
    expect(vi('settingsSavedNote')).toBe('Thay đổi được lưu ngay và áp dụng từ lượt quét hoặc dịch sau.');
    expect(vi('actionRetranslateHint')).toMatch(/lượt gọi API/);
  });
});

describe('messages.json', () => {
  it('calls the extension "tiện ích" and a saved item "video" in what users read', () => {
    for (const [key, { message }] of Object.entries(messages)) {
      if (key === 'extName' || key === 'popupTitle') continue;
      expect(message, key).not.toMatch(/\bextension\b|\bpopup\b|\bTool\b|\btool\b/);
    }
    for (const k of ['episodesTitle', 'rescanEditedWarning', 'controlHint']) expect(vi(k), k).not.toMatch(/[Tt]ập/);
    expect(vi('errorScan')).toContain('bấm Chép');
  });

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

describe('partial scan notice', () => {
  it('says the scan did not cover the whole video, on the scanned video only', () => {
    const v = popupView(state('ready', { progress: 1, partialScan: true }), TAB, 'translated');
    expect(v.notice).toBe('noticePartialScan');
    expect(vi('noticePartialScan')).toBeTruthy();
    expect(vi('noticePartialScan')).not.toMatch(/—/);
    expect(popupView(state('ready', { progress: 1 }), TAB, 'translated').notice).toBeUndefined();
    // Another video in the tab: nothing to say about this one.
    const other = { id: TAB.id, url: 'https://www.douyin.com/video/7412345678901234999' };
    expect(popupView(state('ready', { progress: 1, partialScan: true }), other, 'none').notice).toBeUndefined();
  });
});
