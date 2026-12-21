// @vitest-environment happy-dom
// (Paths are relative to the repo root: happy-dom gives import.meta.url no file: scheme.)
// The popup mounted in happy-dom with fake browser APIs. Without chrome.i18n, t() returns the message key, so
// assertions compare against keys (their Vietnamese text is checked in popup-view.test.ts).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createAutoshow } from '../../lib/autoshow';
import { createEditSaver } from '../../lib/cue-edit';
import type { JobRequest } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import type { DubOptions, DubSetReply } from '../../lib/overlay-protocol';
import { createStore, MemoryStorage, type Store } from '../../lib/store';
import { dubWriter, workerWriter } from '../support/episode-writer';
import type { Episode, JobPhase, JobState } from '../../lib/types';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

const SECRET = 'AIzaSy-popup-secret-0123456789';
const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567' };

type Harness = {
  deps: PopupDeps;
  /** The service worker's store over the same storage: the only writer of episodes. */
  worker: Store;
  storage: MemoryStorage;
  sent: JobRequest[];
  emit: (s: JobState) => void;
  root: HTMLElement;
  permissions: FakePermissions;
  scripting: FakeScripting;
};

function harness(initial: JobState = { phase: 'idle', progress: 0 }, storage = new MemoryStorage()): Harness {
  const sent: JobRequest[] = [];
  let listener: ((s: JobState) => void) | undefined;
  const permissions = new FakePermissions();
  const scripting = new FakeScripting();
  const worker = createStore(storage);
  let jobState = initial;
  const deps: PopupDeps = {
    store: worker,
    writeEpisode: workerWriter(worker, () => jobState),
    writeDub: dubWriter(worker),
    activeTab: async () => TAB,
    sendJob: async (req): Promise<Reply<JobState>> => {
      sent.push(req);
      if (req.type === 'job-start') return { ok: true, data: { phase: 'scanning', tabId: req.tabId, progress: 0 } };
      if (req.type === 'job-stop') return { ok: true, data: { phase: 'idle', progress: 0 } };
      return { ok: true, data: initial };
    },
    onJobState: (cb) => void (listener = cb),
    pickRegion: vi.fn(async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' })),
    requestOrigin: vi.fn(async () => true),
    readDiag: async () => 'stop=end rate=7.9x waits=0 holes=0',
    copyText: vi.fn(async () => {}),
    openBench: vi.fn(),
    testKey: vi.fn(testKey),
    shortcut: async (command) => (command === 'toggle-dub' ? 'Alt+Shift+D' : 'Alt+Shift+R'),
    setDub: vi.fn(async (_tabId: number, patch: Partial<DubOptions>): Promise<DubSetReply> =>
      patch.on === false
        ? { on: false, result: 'off' }
        : { on: true, result: 'on', voice: 'Linh (vi-VN)', activation: true },
    ),
    autoshow: createAutoshow({ permissions, scripting, storage }),
  };
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app')!;
  const emit = (s: JobState) => {
    jobState = s;
    listener?.(s);
  };
  return { deps, worker, storage, sent, emit, root, permissions, scripting };
}

async function mount(h: Harness): Promise<void> {
  await mountPopup(h.root, h.deps);
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
/** Clicks a saved video's delete button, then confirms in the row (`key`: the first row when undefined). */
const deleteEpisode = (key?: string) => {
  const sel = key ? `[data-key="${key}"]` : '';
  $<HTMLButtonElement>(`#episodes .delete${sel}`).click();
  $<HTMLButtonElement>(`#episodes .delete-confirm${sel}`).click();
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('popup main button', () => {
  const cases: Array<[JobPhase, string, boolean]> = [
    ['idle', 'actionScanAndTranslate', true],
    ['scanning', 'actionStop', true],
    ['translating', 'actionStop', true],
    ['ready', 'actionScanAndTranslate', true],
    ['error', 'actionScanAndTranslate', true],
  ];
  for (const [phase, label, enabled] of cases)
    it(`${phase}: ${label}, ${enabled ? 'enabled' : 'disabled'}`, async () => {
      const h = harness({
        phase,
        tabId: TAB.id,
        progress: 0.5,
        error: phase === 'error' ? { code: 'quota', message: 'HTTP 429' } : undefined,
      });
      await mount(h);
      const btn = $<HTMLButtonElement>('#main');
      expect(btn.textContent).toBe(label);
      expect(btn.disabled).toBe(!enabled);
      const busy = phase === 'scanning' || phase === 'translating';
      expect($<HTMLProgressElement>('#progress').hidden).toBe(!busy);
      expect($('#error').hidden).toBe(phase !== 'error');
    });

  it('starts on the active tab and follows job-state broadcasts', async () => {
    const h = harness();
    await mount(h);
    $<HTMLButtonElement>('#main').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url });
    expect($('#main').textContent).toBe('actionStop');

    h.emit({ phase: 'translating', tabId: TAB.id, progress: 0.3 });
    expect($('#message').textContent).toContain('phaseTranslating');
    expect($<HTMLProgressElement>('#progress').value).toBeCloseTo(0.3);

    $<HTMLButtonElement>('#main').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-stop' });
    expect($('#main').textContent).toBe('actionScanAndTranslate');
  });

  it('shows each error code as its message', async () => {
    const h = harness();
    await mount(h);
    h.emit({ phase: 'error', tabId: TAB.id, progress: 0, error: { code: 'network', message: 'Network error' } });
    // Nothing is saved for the video: the main button scans and translates, and the error says to press it.
    expect($('#error-text').textContent).toBe('errorNetwork hintScanAndTranslate');
    expect($('#error-action').hidden).toBe(true);
    // The developer message stays out of the main area; it is shown only under Diagnostics.
    expect($('#error').textContent).not.toContain('Network error');
    expect($('#message').textContent).not.toContain('Network error');
    expect($('#diag-text').textContent).toContain('Job error (network): Network error');
  });

  it('no-region leads straight to picking a region', async () => {
    const h = harness({ phase: 'error', tabId: TAB.id, progress: 0, error: { code: 'no-region', message: '' } });
    await mount(h);
    const action = $<HTMLButtonElement>('#error-action');
    expect(action.hidden).toBe(false);
    expect(action.textContent).toBe('actionPickRegion');
    action.click();
    await flush();
    expect(h.deps.pickRegion).toHaveBeenCalledWith(TAB.id);
  });

  it('no-key opens the settings', async () => {
    const h = harness({ phase: 'error', tabId: TAB.id, progress: 0, error: { code: 'no-key', message: '' } });
    await mount(h);
    expect($('#error-text').textContent).toBe('errorNoKey');
    expect($<HTMLDetailsElement>('#settings').open).toBe(false);
    $<HTMLButtonElement>('#error-action').click();
    expect($<HTMLDetailsElement>('#settings').open).toBe(true);
  });
});

describe('popup error whose cause was fixed', () => {
  const err = (code: string): JobState => ({
    phase: 'error',
    tabId: TAB.id,
    progress: 0,
    error: { code, message: '' },
  });

  it('no-region: hidden when a region is saved on open, or once one is picked', async () => {
    const saved = harness(err('no-region'));
    await saved.worker.putRegion(TAB.url, { x: 0, y: 0.8, w: 1, h: 0.1 });
    await mount(saved);
    expect($('#error').hidden).toBe(true);
    expect($('#main').textContent).toBe('actionScanAndTranslate');

    const h = harness(err('no-region'));
    await mount(h);
    expect($('#error').hidden).toBe(false);
    $<HTMLButtonElement>('#error-action').click();
    await vi.waitFor(() => expect($('#region-status').textContent).toBe('regionSaved'));
    expect($('#error').hidden).toBe(true);
  });

  it('no-key: hidden once a key is saved', async () => {
    const h = harness(err('no-key'));
    await mount(h);
    expect($('#error').hidden).toBe(false);
    $<HTMLInputElement>('#key').value = SECRET;
    $<HTMLButtonElement>('#key-save').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keySaved'));
    expect($('#error').hidden).toBe(true);
  });

  it('bad-key: kept for the key saved before the run, hidden once another key is saved', async () => {
    const h = harness(err('bad-key'));
    await h.worker.putKey('gemini', SECRET);
    await mount(h);
    expect($('#error-text').textContent).toBe('errorBadKey');
    $<HTMLInputElement>('#key').value = SECRET + 'x';
    $<HTMLButtonElement>('#key-save').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keySaved'));
    expect($('#error').hidden).toBe(true);
    // A new run that fails on this key shows the error again.
    h.emit({ phase: 'translating', tabId: TAB.id, progress: 0.1 });
    h.emit(err('bad-key'));
    expect($('#error').hidden).toBe(false);
  });

  it('a run on another tab says Stop stops that run', async () => {
    const h = harness({ phase: 'scanning', tabId: TAB.id + 1, progress: 0.2 });
    await mount(h);
    expect($('#main').textContent).toBe('actionStop');
    expect($('#message').textContent).toContain('phaseOtherTabScanning');
  });
});

describe('popup cost hints and settings note', () => {
  it('shows what each redo button costs as visible text, only for the buttons shown', async () => {
    const h = harness();
    await mount(h);
    expect($('#redo-hints').hidden).toBe(true);
    await h.worker.putEpisode({
      key: 'douyin:7412345678901234567',
      url: TAB.url,
      site: 'https://www.douyin.com',
      scannedAt: 1,
      videoSeconds: 60,
      scanRate: 8,
      holes: [],
      cues: [{ start: 0, end: 1, source: '好', text: 'Được' }],
      translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    });
    h.emit({ phase: 'idle', progress: 0 });
    await flush();
    await flush();
    expect($('#redo-hints').hidden).toBe(false);
    expect($('#retranslate-hint').hidden).toBe(false);
    expect($('#retranslate-hint').textContent).toBe('actionRetranslateHint');
    expect($('#rescan-hint').textContent).toBe('actionRescanHint');
  });

  it('names its controls for screen readers', async () => {
    const h = harness();
    await h.worker.putEpisode({
      key: 'youtube:abc',
      url: 'https://www.youtube.com/watch?v=abc',
      site: 'https://www.youtube.com',
      scannedAt: 1,
      videoSeconds: 60,
      scanRate: 8,
      holes: [],
      cues: [{ start: 0, end: 1, source: '好', text: 'Được' }],
    });
    await mount(h);
    expect($('#message').getAttribute('aria-live')).toBe('polite');
    expect($('#progress').getAttribute('aria-label')).toBe('progressLabel');
    expect($('#glossary-text').getAttribute('aria-label')).toBe('glossaryTextLabel');
    expect($('#episodes .delete').getAttribute('aria-label')).toBe('episodeDeleteLabel');
    // The model select and the free model field each take the caption, and no <label> holds both.
    expect($('#model-select').getAttribute('aria-labelledby')).toBe('model-label');
    expect($('#model-input').getAttribute('aria-labelledby')).toBe('model-label');
    expect($('#model-select').closest('label')).toBeNull();
  });

  it('says once that settings save themselves', async () => {
    const h = harness();
    await mount(h);
    expect($('#settings > #settings-note').textContent).toBe('settingsSavedNote');
  });
});

describe('popup with a saved episode', () => {
  const saved = (complete: boolean): Episode => ({
    key: 'douyin:7412345678901234567',
    url: TAB.url,
    site: 'https://www.douyin.com',
    scannedAt: 1,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [{ start: 0, end: 1, source: '好', text: 'Được' }],
    translation: { provider: 'gemini', model: 'm', at: 1, complete },
  });

  it('shows the saved translation again from the main button', async () => {
    const h = harness({ phase: 'ready', tabId: TAB.id, episodeKey: 'douyin:7412345678901234567', progress: 1 });
    await h.worker.putEpisode(saved(true));
    await mount(h);
    expect($('#main').textContent).toBe('actionShowTranslation');
    expect($<HTMLButtonElement>('#main').disabled).toBe(false);
    $<HTMLButtonElement>('#main').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url });
  });

  it('ready but incomplete: Continue translating, with the count of lines left instead of "ready"', async () => {
    const h = harness({ phase: 'ready', tabId: TAB.id, episodeKey: 'douyin:7412345678901234567', progress: 1 });
    const ep = saved(false);
    ep.cues = [...ep.cues, { start: 1, end: 2, source: '走' }, { start: 2, end: 3, source: '来' }];
    await h.worker.putEpisode(ep);
    await mount(h);
    expect($('#main').textContent).toBe('actionContinueTranslation');
    expect($('#message').textContent).toBe('phaseReadyIncomplete');
    // Auto-show is still offered: the translated lines do show.
    expect($('#autoshow-on').hidden).toBe(false);
  });

  it('sends retranslate and rescan with their mode', async () => {
    const h = harness();
    await h.worker.putEpisode(saved(false));
    await mount(h);
    expect($('#main').textContent).toBe('actionContinueTranslation');
    expect($('#redo').hidden).toBe(false);
    $<HTMLButtonElement>('#retranslate').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url, mode: 'retranslate' });
    h.emit({ phase: 'idle', progress: 0 });
    $<HTMLButtonElement>('#rescan').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url, mode: 'rescan' });
  });

  it('asks before a rescan drops lines the user edited', async () => {
    const h = harness();
    const ep = saved(true);
    ep.cues = [...ep.cues, { start: 2, end: 3, source: '走', text: 'Đi thôi', edited: true }];
    await h.worker.putEpisode(ep);
    await mount(h);
    const before = h.sent.length;
    $<HTMLButtonElement>('#rescan').click();
    await flush();
    expect(h.sent.length).toBe(before);
    expect($('#rescan-ask').hidden).toBe(false);
    expect($('#rescan-warning').textContent).toBe('rescanEditedWarning');
    $<HTMLButtonElement>('#rescan-cancel').click();
    await flush();
    expect($('#rescan-ask').hidden).toBe(true);
    expect(h.sent.length).toBe(before);
    $<HTMLButtonElement>('#rescan').click();
    $<HTMLButtonElement>('#rescan-confirm').click();
    await flush();
    expect($('#rescan-ask').hidden).toBe(true);
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url, mode: 'rescan' });
  });

  it('goes back to Scan and translate when the tab episode, saved under its legacy key, is deleted', async () => {
    const h = harness();
    const url = 'https://tv.example.com/play?vid=1';
    h.deps.activeTab = async () => ({ id: TAB.id, url });
    // Saved under the old rule's key (no query), scanned on this very URL.
    await h.storage.set({
      'episode:https://tv.example.com/play': { ...saved(true), key: 'https://tv.example.com/play', url },
    });
    await mount(h);
    expect($('#main').textContent).toBe('actionShowTranslation');
    deleteEpisode();
    await flush();
    await flush();
    expect($('#main').textContent).toBe('actionScanAndTranslate');
  });

  it('goes back to Scan and translate when the saved episode is deleted', async () => {
    const h = harness();
    await h.worker.putEpisode(saved(true));
    await mount(h);
    expect($('#main').textContent).toBe('actionShowTranslation');
    deleteEpisode();
    await flush();
    await flush();
    expect($('#main').textContent).toBe('actionScanAndTranslate');
    expect($('#redo').hidden).toBe(true);
  });

  it('does not delete the episode a run is translating, and says to stop the run first', async () => {
    const running: JobState = { phase: 'translating', tabId: TAB.id, episodeKey: saved(true).key, progress: 0.4 };
    const h = harness(running);
    await h.worker.putEpisode(saved(true));
    await h.worker.putEpisode({ ...saved(true), key: 'youtube:abc', url: 'https://www.youtube.com/watch?v=abc' });
    await mount(h);
    const del = (key: string) => deleteEpisode(key);
    del(saved(true).key);
    await flush();
    await flush();
    expect($('#episodes-status').textContent).toBe('episodeDeleteBusy');
    expect(await h.worker.getEpisode(saved(true).key)).toBeDefined();
    // Another episode goes while the run works.
    del('youtube:abc');
    await flush();
    await flush();
    expect(await h.worker.getEpisode('youtube:abc')).toBeUndefined();
    expect($('#episodes-status').textContent).toBe('');
    // Once the run is over, the delete goes through.
    h.emit({ phase: 'ready', tabId: TAB.id, episodeKey: saved(true).key, progress: 1 });
    del(saved(true).key);
    await flush();
    await flush();
    expect(await h.worker.getEpisode(saved(true).key)).toBeUndefined();
  });

  it('says the delete failed when the service worker does not answer', async () => {
    const h = harness();
    await h.worker.putEpisode(saved(true));
    h.deps.writeEpisode = async () => undefined;
    await mount(h);
    deleteEpisode();
    await flush();
    expect($('#episodes-status').textContent).toBe('episodeDeleteFailed');
    expect(await h.worker.getEpisode(saved(true).key)).toBeDefined();
  });

  it('hides the redo buttons when nothing is saved, and while a run is active', async () => {
    const h = harness();
    await mount(h);
    expect($('#redo').hidden).toBe(true);
    await h.worker.putEpisode(saved(true));
    h.emit({ phase: 'scanning', tabId: TAB.id, progress: 0.1 });
    expect($('#redo').hidden).toBe(true);
    h.emit({ phase: 'ready', tabId: TAB.id, episodeKey: 'douyin:7412345678901234567', progress: 1 });
    await flush();
    await flush();
    expect($('#redo').hidden).toBe(false);
    expect($('#main').textContent).toBe('actionShowTranslation');
  });
});

describe('popup API key', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];

  beforeEach(() => {
    // A provider that echoes the key back in its error body, the worst case.
    fetchMock = vi.fn(async () => new Response(`{"error":"invalid key ${SECRET}"}`, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const)
      consoleSpies.push(vi.spyOn(console, m).mockImplementation(() => {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const s of consoleSpies.splice(0)) s.mockRestore();
  });

  function expectNoSecret(h: Harness): void {
    expect(document.documentElement.outerHTML).not.toContain(SECRET);
    for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(SECRET);
    expect(JSON.stringify(h.sent)).not.toContain(SECRET);
    for (const s of consoleSpies) expect(JSON.stringify(s.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify((h.deps.copyText as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(SECRET);
  }

  it('never shows the key again after saving, testing or reopening', async () => {
    const h = harness();
    await mount(h);
    const key = $<HTMLInputElement>('#key');
    expect(key.type).toBe('password');
    expect(key.placeholder).toBe('keyPlaceholderEmpty');

    key.value = SECRET;
    $<HTMLButtonElement>('#key-save').click();
    expect(key.value).toBe('');
    await flush();
    expect(await h.deps.store.getKey('gemini')).toBe(SECRET);
    expect($('#key-status').textContent).toBe('keySaved');
    expect(key.placeholder).toBe('keyPlaceholderSaved');
    expectNoSecret(h);

    // Test the key: one call, the key only in the request header, the echoed body never surfaces.
    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestBadKey'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain(SECRET);
    expect(String(init.body)).not.toContain(SECRET);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(SECRET);
    expectNoSecret(h);

    // Copy the diagnostics, then reopen the popup on the same storage.
    $<HTMLButtonElement>('#diag-copy').click();
    await flush();
    const again = harness({ phase: 'idle', progress: 0 }, h.storage);
    await mount(again);
    expect($<HTMLInputElement>('#key').value).toBe('');
    expectNoSecret(again);
    expectNoSecret(h);
  });

  it('saves a key typed then tested, and reports ok', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n', {
          status: 200,
        }),
    );
    const h = harness();
    await mount(h);
    $<HTMLInputElement>('#key').value = SECRET;
    $<HTMLButtonElement>('#key-test').click();
    expect($<HTMLInputElement>('#key').value).toBe('');
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestOk'));
    expect(await h.deps.store.getKey('gemini')).toBe(SECRET);
    expectNoSecret(h);
  });

  it('reports quota and network outcomes', async () => {
    const h = harness();
    await h.deps.store.putKey('gemini', SECRET);
    await mount(h);
    fetchMock.mockImplementation(async () => new Response('slow down', { status: 429 }));
    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestQuota'));
    fetchMock.mockImplementation(async () => {
      throw new TypeError(`Failed to fetch ${SECRET}`);
    });
    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestNetwork'));
    expectNoSecret(h);
  });

  it('asks for a key when testing without one', async () => {
    const h = harness();
    await mount(h);
    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestNoKey'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears the key', async () => {
    const h = harness();
    await h.deps.store.putKey('gemini', SECRET);
    await mount(h);
    expect($('#key-clear').hidden).toBe(false);
    $<HTMLButtonElement>('#key-clear').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyCleared'));
    expect(await h.deps.store.getKey('gemini')).toBe(undefined);
    expect($('#key-clear').hidden).toBe(true);
  });
});

describe('popup settings', () => {
  it('lists preset models for the provider, with no prices', async () => {
    const h = harness();
    await mount(h);
    const models = [...$<HTMLSelectElement>('#model-select').options].map((o) => o.value);
    expect(models).toContain('gemini-3.1-flash-lite');
    expect(models.every((m) => m.startsWith('gemini'))).toBe(true);
    expect(document.body.textContent).not.toMatch(/USD|\$\s?\d|price/i);
    expect($('#model-input').hidden).toBe(true);
    expect($('#base-url-row').hidden).toBe(true);
  });

  it('switches provider and drops a stale base URL', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'openai-compatible', model: 'my-model', baseUrl: 'https://x.test/v1' });
    await mount(h);
    expect($<HTMLInputElement>('#model-input').value).toBe('my-model');
    expect($<HTMLInputElement>('#base-url').value).toBe('https://x.test/v1');

    const sel = $<HTMLSelectElement>('#provider');
    sel.value = 'anthropic';
    sel.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect((await h.deps.store.getSettings()).provider).toBe('anthropic'));
    const s = await h.deps.store.getSettings();
    expect(s.model).toBe('claude-haiku-5-5');
    expect(s.baseUrl).toBe(undefined);
    expect($('#model-select').hidden).toBe(false);
  });

  it('asks for host access when saving a custom base URL', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'openai-compatible' });
    await mount(h);
    const url = $<HTMLInputElement>('#base-url');
    url.value = 'http://insecure.test/v1';
    $<HTMLButtonElement>('#base-url-save').click();
    await vi.waitFor(() => expect($('#base-url-status').textContent).toBe('baseUrlInvalid'));
    expect(h.deps.requestOrigin).not.toHaveBeenCalled();

    url.value = 'https://llm.example.com/v1/';
    $<HTMLButtonElement>('#base-url-save').click();
    await vi.waitFor(() => expect($('#base-url-status').textContent).toBe('baseUrlSaved'));
    expect(h.deps.requestOrigin).toHaveBeenCalledWith('https://llm.example.com/*');
    expect((await h.deps.store.getSettings()).baseUrl).toBe('https://llm.example.com/v1');

    (h.deps.requestOrigin as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
    $<HTMLButtonElement>('#base-url-save').click();
    await vi.waitFor(() => expect($('#base-url-status').textContent).toBe('baseUrlDenied'));
  });

  it('saves the scan rate', async () => {
    const h = harness();
    await mount(h);
    const sel = $<HTMLSelectElement>('#scan-rate');
    expect(sel.value).toBe('8');
    expect([...sel.options].map((o) => o.value)).toEqual(['4', '8']);
    sel.value = '4';
    sel.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect((await h.deps.store.getSettings()).scanRate).toBe(4));
  });

  it('saves the advanced batch size, empty meaning the default', async () => {
    const h = harness();
    await h.deps.store.putBatchSize(60);
    await mount(h);
    const input = $<HTMLInputElement>('#batch-size');
    expect(input.value).toBe('60');
    input.value = '5';
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getBatchSize()).toBe(10));
    await vi.waitFor(() => expect(input.value).toBe('10'));
    input.value = '';
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getBatchSize()).toBeUndefined());
  });

  it('turns the character table (B-05) on and off, off by default', async () => {
    const h = harness();
    await mount(h);
    const box = $<HTMLInputElement>('#cast');
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getCastEnabled()).toBe(true));
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getCastEnabled()).toBe(false));
  });

  it('chooses what OCR reads with, automatic by default; CPU only is stored for the next scan', async () => {
    const h = harness();
    await mount(h);
    const sel = $<HTMLSelectElement>('#ocr-backend');
    expect(sel.value).toBe('auto');
    expect($('#ocr-gpu-box').hidden).toBe(true);
    sel.value = 'wasm';
    sel.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getOcrBackend()).toBe('wasm'));
    sel.value = 'auto';
    sel.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect(await h.deps.store.getOcrBackend()).toBe('auto'));
  });

  it('says WebGPU is skipped after it failed on this machine, and lets the user try it again', async () => {
    const storage = new MemoryStorage();
    await storage.set({ 'ocr.gpuFailure': { during: 'scan', reason: 'device lost', version: '0.5.0', at: 1 } });
    const h = harness(undefined, storage);
    await mount(h);
    expect($('#ocr-gpu-box').hidden).toBe(false);
    expect($('#ocr-gpu-status').textContent).toBe('settingsOcrGpuSkipped');
    $<HTMLButtonElement>('#ocr-gpu-retry').click();
    await vi.waitFor(async () => expect(await h.deps.store.getGpuFailure()).toBeUndefined());
    await vi.waitFor(() => expect($('#ocr-gpu-box').hidden).toBe(true));
  });

  it('re-picks the region and shows the shortcut', async () => {
    const h = harness();
    await mount(h);
    expect($('#shortcut').textContent).toBe('regionShortcut');
    $<HTMLButtonElement>('#repick').click();
    await vi.waitFor(() => expect($('#region-status').textContent).toBe('regionSaved'));
    expect(h.deps.pickRegion).toHaveBeenCalledWith(TAB.id);
    (h.deps.pickRegion as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    $<HTMLButtonElement>('#repick').click();
    await vi.waitFor(() => expect($('#region-status').textContent).toBe('regionUnavailable'));
  });

  it('lists saved episodes and deletes one', async () => {
    const h = harness();
    const ep = (key: string, scannedAt: number): Episode => ({
      key,
      url: `https://www.douyin.com/video/${key}`,
      site: 'https://www.douyin.com',
      scannedAt,
      videoSeconds: 60,
      scanRate: 8,
      holes: [],
      cues: [{ start: 1, end: 2, source: '你好', text: 'Xin chào' }],
      translation: { provider: 'gemini', model: 'm', at: scannedAt, complete: true },
    });
    await h.worker.putEpisode(ep('a', 1));
    await h.worker.putEpisode(ep('b', 2));
    await mount(h);
    const keys = () => [...document.querySelectorAll('#episodes .ep-key')].map((e) => e.textContent);
    // The page address, readable, rather than the raw key.
    expect(keys()).toEqual(['douyin.com/video/b', 'douyin.com/video/a']);
    expect($('#episodes .delete[data-key="b"]').getAttribute('aria-label')).toBe('episodeDeleteLabel');
    // Nothing is deleted on the first click: the row asks, and "keep" puts it back.
    $<HTMLButtonElement>('#episodes .delete[data-key="b"]').click();
    await flush();
    const row = $('#episodes .delete[data-key="b"]').closest('li')!;
    expect(row.querySelector<HTMLElement>('.delete-ask')!.hidden).toBe(false);
    expect(await h.deps.store.getEpisode('b')).toBeDefined();
    row.querySelector<HTMLButtonElement>('.delete-cancel')!.click();
    await flush();
    expect(row.querySelector<HTMLElement>('.delete-ask')!.hidden).toBe(true);
    expect(await h.deps.store.getEpisode('b')).toBeDefined();
    deleteEpisode('b');
    await vi.waitFor(() => expect(keys()).toEqual(['douyin.com/video/a']));
    expect(await h.deps.store.getEpisode('b')).toBe(undefined);
  });
});

describe('popup diagnostics', () => {
  it('shows the latest scan line, copies it and opens the bench', async () => {
    const h = harness();
    await mount(h);
    expect($<HTMLDetailsElement>('#diag').open).toBe(false);
    expect($('#diag-text').textContent).toBe('stop=end rate=7.9x waits=0 holes=0');
    $<HTMLButtonElement>('#diag-copy').click();
    await vi.waitFor(() => expect($('#diag-status').textContent).toBe('diagCopied'));
    expect(h.deps.copyText).toHaveBeenCalledWith('stop=end rate=7.9x waits=0 holes=0');
    $<HTMLButtonElement>('#open-bench').click();
    expect(h.deps.openBench).toHaveBeenCalled();
  });

  it('shows the job error code and message above the stored lines, and copies them (the overlay fix)', async () => {
    const h = harness({
      phase: 'error',
      tabId: TAB.id,
      progress: 0,
      error: { code: 'overlay', message: 'Overlay script could not be injected: Frame was removed' },
    });
    await mount(h);
    expect($('#diag-text').textContent).toBe(
      'Job error (overlay): Overlay script could not be injected: Frame was removed\n' +
        'stop=end rate=7.9x waits=0 holes=0',
    );
    $<HTMLButtonElement>('#diag-copy').click();
    await vi.waitFor(() => expect(h.deps.copyText).toHaveBeenCalled());
    expect(h.deps.copyText).toHaveBeenCalledWith(expect.stringMatching(/^Job error \(overlay\): Overlay script/));
    // The error goes away from Diagnostics once the job leaves it.
    h.emit({ phase: 'ready', tabId: TAB.id, progress: 1 });
    expect($('#diag-text').textContent).toBe('stop=end rate=7.9x waits=0 holes=0');
  });

  it('shows the job error even with no stored line', async () => {
    const h = harness({ phase: 'error', progress: 0, error: { code: 'internal', message: '' } });
    h.deps.readDiag = async () => undefined;
    await mount(h);
    expect($('#diag-text').textContent).toBe('Job error (internal)');
    expect($<HTMLButtonElement>('#diag-copy').disabled).toBe(false);
  });

  it('says when there is no scan yet', async () => {
    const h = harness();
    h.deps.readDiag = async () => undefined;
    await mount(h);
    expect($('#diag-text').textContent).toBe('diagEmpty');
    expect($<HTMLButtonElement>('#diag-copy').disabled).toBe(true);
  });

  it('saves the image OCR read last (C-02)', async () => {
    const h = harness();
    const image = { dataUrl: 'data:image/jpeg;base64,AAAA', width: 1280, height: 180, at: 1 };
    const save = vi.fn();
    h.deps.cropImage = { read: async () => image, save };
    await mount(h);
    expect($<HTMLButtonElement>('#diag-save-crop').hidden).toBe(false);
    $<HTMLButtonElement>('#diag-save-crop').click();
    await vi.waitFor(() => expect($('#diag-status').textContent).toBe('diagCropSaved'));
    expect(save).toHaveBeenCalledWith(image);
  });

  it('says when there is no crop image to save', async () => {
    const h = harness();
    const save = vi.fn();
    h.deps.cropImage = { read: async () => undefined, save };
    await mount(h);
    $<HTMLButtonElement>('#diag-save-crop').click();
    await vi.waitFor(() => expect($('#diag-status').textContent).toBe('diagCropNone'));
    expect(save).not.toHaveBeenCalled();
  });

  it('has no crop button without the dependency', async () => {
    await mount(harness());
    expect($<HTMLButtonElement>('#diag-save-crop').hidden).toBe(true);
  });
});

describe('popup leftovers from the measurement UI', () => {
  it('has no region percent inputs and no Translator test buttons', async () => {
    const h = harness();
    await mount(h);
    // Number fields: the advanced batch size (B-03), the control scan length (B-01, Diagnostics) and the dubbing
    // volume factor and base speed (B-11).
    expect([...document.querySelectorAll('input[type="number"]')].map((e) => e.id).sort()).toEqual([
      'batch-size',
      'control-seconds',
      'dub-duck',
      'dub-rate',
    ]);
    for (const id of ['x', 'y', 'w', 'h', 'scanSeconds', 'scanToBench', 'bench'])
      expect(document.getElementById(id)).toBe(null);
    const sources = ['app.ts', 'main.ts', 'index.html'].map((f) =>
      readFileSync(resolve('entrypoints/popup', f), 'utf8'),
    );
    for (const src of sources) {
      expect(src).not.toMatch(/Translator/);
      expect(src).not.toMatch(/'bench'\)|bench:/);
      // No Vietnamese literals in code: every user string goes through t().
      expect(src).not.toMatch(/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i);
    }
  });
});

describe('popup auto-show (B-07)', () => {
  const ORIGIN = 'https://www.douyin.com';
  const translated: Episode = {
    key: 'douyin:7412345678901234567',
    url: TAB.url,
    site: ORIGIN,
    scannedAt: 1,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [{ start: 0, end: 1, source: '好', text: 'Được' }],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
  };

  it('is not offered before the episode is translated', async () => {
    const h = harness();
    await mount(h);
    expect($('#autoshow-on').hidden).toBe(true);
    expect($('#autoshow-sites').textContent).toBe('autoshowSitesEmpty');
  });

  it('offered when ready; the click asks for this origin only and registers the overlay once', async () => {
    const h = harness();
    await h.worker.putEpisode(translated);
    await mount(h);
    const btn = $<HTMLButtonElement>('#autoshow-on');
    expect(btn.hidden).toBe(false);
    btn.click();
    // The request goes out inside the click, before anything is awaited.
    expect(h.permissions.requests).toEqual([[`${ORIGIN}/*`]]);
    await flush();
    await flush();
    expect([...h.scripting.scripts.keys()]).toEqual([`autoshow:${ORIGIN}`]);
    expect($('#autoshow-status').textContent).toBe('autoshowOn');
    expect(btn.hidden).toBe(true);
    expect($('#autoshow-sites').textContent).toContain('www.douyin.com');
  });

  it('denied: nothing registered, the offer stays', async () => {
    const h = harness();
    h.permissions.answer = 'deny';
    await h.worker.putEpisode(translated);
    await mount(h);
    $<HTMLButtonElement>('#autoshow-on').click();
    await flush();
    await flush();
    expect(h.scripting.scripts.size).toBe(0);
    expect($('#autoshow-status').textContent).toBe('autoshowDenied');
    expect($('#autoshow-on').hidden).toBe(false);
  });

  it('settings list a granted site; removing it drops the registration and the permission', async () => {
    const h = harness();
    await h.worker.putEpisode(translated);
    await h.deps.autoshow.grant(ORIGIN);
    await mount(h);
    expect($('#autoshow-on').hidden).toBe(true);
    $<HTMLButtonElement>('#autoshow-sites .delete').click();
    await flush();
    await flush();
    expect(h.scripting.scripts.size).toBe(0);
    expect(h.permissions.granted.size).toBe(0);
    expect($('#autoshow-sites').textContent).toBe('autoshowSitesEmpty');
    expect($('#autoshow-on').hidden).toBe(false);
  });

  it('not offered on a page that is not https', async () => {
    const h = harness();
    h.deps.activeTab = async () => ({ id: 7, url: 'http://127.0.0.1:8080/v' });
    await mount(h);
    h.emit({ phase: 'ready', tabId: 7, progress: 1 });
    expect($('#autoshow-on').hidden).toBe(true);
  });
});

describe('popup dubbing toggle (B-11)', () => {
  it('starts off, shows the shortcut, and turns on for the active tab', async () => {
    const h = harness();
    await mount(h);
    const box = $<HTMLInputElement>('#dub');
    expect(box.checked).toBe(false);
    expect($('#dub-shortcut').textContent).toBe('dubShortcut');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(h.deps.setDub).toHaveBeenCalledWith(TAB.id, { on: true });
    expect($('#dub-status').textContent).toBe('dubOn');
    expect(box.checked).toBe(true);
  });

  it('says how to install a voice when there is none, and unticks the box', async () => {
    const h = harness();
    h.deps.setDub = vi.fn(async () => ({ on: false, result: 'no-voice' as const }));
    await mount(h);
    const box = $<HTMLInputElement>('#dub');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect($('#dub-status').textContent).toBe('dubNoVoice');
    expect(box.checked).toBe(false);
  });

  it('warns that a click on the page may be needed, and when there is no translation on it yet', async () => {
    const h = harness();
    h.deps.setDub = vi.fn(async () => ({ on: true, result: 'no-overlay' as const, activation: false }));
    await mount(h);
    const box = $<HTMLInputElement>('#dub');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect($('#dub-status').textContent).toBe('dubNoOverlay dubNeedsClick');
  });

  it('shows the stored choice and stores the duck factor, clamped; applies it at once when dubbing is on', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubOptions({ on: true, duck: 0.4 });
    const h = harness(undefined, storage);
    await mount(h);
    expect($<HTMLInputElement>('#dub').checked).toBe(true);
    const duck = $<HTMLInputElement>('#dub-duck');
    expect(duck.value).toBe('0.4');
    duck.value = '3';
    duck.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect(duck.value).toBe('1');
    expect(await h.deps.store.getDubOptions()).toEqual({ on: true, duck: 1, rate: 1.65 });
    expect(h.deps.setDub).toHaveBeenCalledWith(TAB.id, { duck: 1 });
  });

  it('shows and stores the base speed, clamped; applies it at once when dubbing is on', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubOptions({ on: true, rate: 1.4 });
    const h = harness(undefined, storage);
    await mount(h);
    const rate = $<HTMLInputElement>('#dub-rate');
    expect(rate.value).toBe('1.4');
    expect([rate.min, rate.max, rate.step]).toEqual(['0.8', '2', '0.05']);
    rate.value = '2.6';
    rate.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect(rate.value).toBe('2');
    expect((await h.deps.store.getDubOptions()).rate).toBe(2);
    expect(h.deps.setDub).toHaveBeenCalledWith(TAB.id, { rate: 2 });
  });

  it('stores the base speed without touching the tab when dubbing is off', async () => {
    const h = harness();
    await mount(h);
    const rate = $<HTMLInputElement>('#dub-rate');
    expect(rate.value).toBe('1.65');
    rate.value = '1.35';
    rate.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect((await h.deps.store.getDubOptions()).rate).toBe(1.35);
    expect(h.deps.setDub).not.toHaveBeenCalled();
  });
});

describe('popup welcome page button (C-08)', () => {
  it('opens the welcome page from the settings', async () => {
    const h = harness();
    const openWelcome = vi.fn();
    h.deps.openWelcome = openWelcome;
    await mount(h);
    expect($('#open-welcome').hidden).toBe(false);
    $<HTMLButtonElement>('#open-welcome').click();
    expect(openWelcome).toHaveBeenCalledTimes(1);
  });

  it('hides the button when there is no way to open the page', async () => {
    const h = harness();
    await mount(h);
    expect($('#open-welcome').hidden).toBe(true);
  });
});

describe('popup dubbing voice (C-06)', () => {
  const LINH = { name: 'Linh', lang: 'vi-VN', voiceURI: 'Linh' };
  const AN = { name: 'Microsoft An - Vietnamese (Vietnam)', lang: 'vi-VN', voiceURI: 'An' };
  const HOAIMY = { name: 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)', lang: 'vi-VN', voiceURI: 'HM' };
  const NAMMINH = { name: 'Microsoft NamMinh Online (Natural) - Vietnamese (Vietnam)', lang: 'vi-VN', voiceURI: 'NM' };
  const SAMANTHA = { name: 'Samantha', lang: 'en-US', voiceURI: 'Samantha' };

  /** A fake speechSynthesis for the popup: the voice list can load late, like Chrome's. */
  function fakeSpeech(voices: PopupSpeechVoice[]) {
    const listeners: Array<() => void> = [];
    const speech = {
      voices,
      spoken: [] as Array<{ text: string; voice?: string; rate: number }>,
      getVoices: () => speech.voices,
      onVoicesChanged: (cb: () => void) => void listeners.push(cb),
      speak: (text: string, voice: PopupSpeechVoice | undefined, rate: number) =>
        void speech.spoken.push({ text, voice: voice?.name, rate }),
      load(next: PopupSpeechVoice[]) {
        speech.voices = next;
        for (const cb of listeners) cb();
      },
    };
    return speech;
  }
  type PopupSpeechVoice = { name: string; lang: string; voiceURI?: string; localService?: boolean };

  const optionLabels = () => [...$<HTMLSelectElement>('#dub-voice').options].map((o) => [o.value, o.textContent]);
  const choose = async (value: string) => {
    const sel = $<HTMLSelectElement>('#dub-voice');
    sel.value = value;
    sel.dispatchEvent(new Event('change'));
    await flush();
    await flush();
  };

  it('lists the Vietnamese voices with the default first; the choice survives reopening the popup', async () => {
    const storage = new MemoryStorage();
    const h = harness(undefined, storage);
    h.deps.speech = fakeSpeech([SAMANTHA, AN, HOAIMY, NAMMINH]);
    await mount(h);
    expect(optionLabels()).toEqual([
      ['', 'settingsDubVoiceDefault'],
      [AN.name, `${AN.name} (vi-VN)`],
      [HOAIMY.name, `${HOAIMY.name} (vi-VN)`],
      [NAMMINH.name, `${NAMMINH.name} (vi-VN)`],
    ]);
    expect($<HTMLSelectElement>('#dub-voice').value).toBe('');
    await choose(NAMMINH.name);
    expect((await h.deps.store.getDubOptions()).voice).toBe(NAMMINH.name);
    expect(h.deps.setDub).not.toHaveBeenCalled(); // dubbing is off: stored only

    const again = harness(undefined, storage);
    again.deps.speech = fakeSpeech([SAMANTHA, AN, HOAIMY, NAMMINH]);
    await mount(again);
    expect($<HTMLSelectElement>('#dub-voice').value).toBe(NAMMINH.name);
    // Back to the default clears the choice.
    await choose('');
    expect(await again.deps.store.getDubOptions()).not.toHaveProperty('voice');
  });

  it('labels each voice as on-device or online, the default included', async () => {
    const h = harness();
    h.deps.speech = fakeSpeech([{ ...AN, localService: true }, { ...HOAIMY, localService: false }, LINH]);
    await mount(h);
    expect(optionLabels()).toEqual([
      ['', 'settingsDubVoiceDefault'],
      [AN.name, `${AN.name} (vi-VN) · settingsDubVoiceLocal`],
      [HOAIMY.name, `${HOAIMY.name} (vi-VN) · settingsDubVoiceOnline`],
      [LINH.name, `${LINH.name} (vi-VN)`],
    ]);
  });

  it('fills the list when the voices load late', async () => {
    const h = harness();
    const speech = fakeSpeech([]);
    h.deps.speech = speech;
    await mount(h);
    expect($('#dub-voice-status').textContent).toBe('settingsDubVoiceNone');
    expect($<HTMLButtonElement>('#dub-voice-test').disabled).toBe(true);
    speech.load([SAMANTHA, LINH]);
    expect(optionLabels().map(([v]) => v)).toEqual(['', 'Linh']);
    expect($('#dub-voice-status').textContent).toBe('');
    expect($<HTMLButtonElement>('#dub-voice-test').disabled).toBe(false);
  });

  it('keeps a speed per voice: the field shows and stores the speed of the selected voice', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubOptions({ rate: 1.4 }); // set before C-06
    const h = harness(undefined, storage);
    h.deps.speech = fakeSpeech([AN, HOAIMY]);
    await mount(h);
    const rate = $<HTMLInputElement>('#dub-rate');
    expect(rate.value).toBe('1.4'); // the default voice (HoaiMy) has no speed of its own yet
    rate.value = '1.1';
    rate.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect(await h.deps.store.getDubOptions()).toMatchObject({ rate: 1.4, rates: { [HOAIMY.name]: 1.1 } });
    await choose(AN.name);
    expect(rate.value).toBe('1.4');
    await choose('');
    expect(rate.value).toBe('1.1');
  });

  it('applies a new voice or speed at once where dubbing runs', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubOptions({ on: true });
    const h = harness(undefined, storage);
    h.deps.speech = fakeSpeech([AN, HOAIMY]);
    await mount(h);
    await choose(AN.name);
    // Stored by the popup; the empty patch has the worker send the stored options on.
    expect(h.deps.setDub).toHaveBeenLastCalledWith(TAB.id, {});
    const rate = $<HTMLInputElement>('#dub-rate');
    rate.value = '1.5';
    rate.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect(h.deps.setDub).toHaveBeenLastCalledWith(TAB.id, {});
    expect((await h.deps.store.getDubOptions()).rates).toEqual({ [AN.name]: 1.5 });
  });

  it('says when the chosen voice is missing and which one reads instead, keeping the choice', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubOptions({ voice: HOAIMY.name });
    const h = harness(undefined, storage);
    h.deps.speech = fakeSpeech([SAMANTHA, LINH]);
    await mount(h);
    expect(optionLabels()).toEqual([
      ['', 'settingsDubVoiceDefault'],
      ['Linh', 'Linh (vi-VN)'],
      [HOAIMY.name, 'settingsDubVoiceMissingOption'],
    ]);
    expect($<HTMLSelectElement>('#dub-voice').value).toBe(HOAIMY.name);
    expect($('#dub-voice-status').textContent).toBe('settingsDubVoiceMissing');
    expect((await h.deps.store.getDubOptions()).voice).toBe(HOAIMY.name);
  });

  it('reads the sample sentence with the selected voice at its speed', async () => {
    const storage = new MemoryStorage();
    await createStore(storage).putDubRate(1.3, NAMMINH.name);
    const h = harness(undefined, storage);
    const speech = fakeSpeech([AN, HOAIMY, NAMMINH]);
    h.deps.speech = speech;
    await mount(h);
    $<HTMLButtonElement>('#dub-voice-test').click();
    await choose(NAMMINH.name);
    $<HTMLButtonElement>('#dub-voice-test').click();
    expect(speech.spoken).toEqual([
      { text: 'dubVoiceSample', voice: HOAIMY.name, rate: 1.65 },
      { text: 'dubVoiceSample', voice: NAMMINH.name, rate: 1.3 },
    ]);
  });

  it('shows no voice list without speechSynthesis', async () => {
    const h = harness();
    await mount(h);
    expect($('#dub-voice-box').hidden).toBe(true);
  });
});

describe('popup caption style button (C-11)', () => {
  it('is hidden without the dependency', async () => {
    const h = harness();
    await mount(h);
    expect($('#caption-style-box').hidden).toBe(true);
  });

  it('turns the style mode on for the active tab and says what happened', async () => {
    const h = harness();
    const captionStyle = vi.fn(async () => ({ result: 'on' as const }));
    h.deps.captionStyle = captionStyle;
    await mount(h);
    expect($('#caption-style-box').hidden).toBe(false);
    expect($('#caption-style-shortcut').textContent).toBe('captionStyleShortcut');
    $<HTMLButtonElement>('#caption-style').click();
    await flush();
    expect(captionStyle).toHaveBeenCalledWith(TAB.id);
    expect($('#caption-style-status').textContent).toBe('captionStyleOn');
    captionStyle.mockResolvedValueOnce({ result: 'no-video' } as never);
    $<HTMLButtonElement>('#caption-style').click();
    await flush();
    expect($('#caption-style-status').textContent).toBe('captionStyleNoVideo');
  });
});

describe('popup: a key only goes to the server it was saved for (rule 1)', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const GROQ_KEY = 'gsk-popup-groq-secret-0123456789';
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{"error":"nope"}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const choose = async (h: Harness, provider: string) => {
    const sel = $<HTMLSelectElement>('#provider');
    sel.value = provider;
    sel.dispatchEvent(new Event('change'));
    await vi.waitFor(async () => expect((await h.deps.store.getSettings()).provider).toBe(provider));
    await flush();
  };

  it('keeps the base URL and model through a round trip to Gemini, and tests the key against Groq', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'openai-compatible', model: 'llama-3.3-70b', baseUrl: GROQ });
    await h.deps.store.putKey('openai-compatible', GROQ_KEY);
    await mount(h);

    await choose(h, 'gemini');
    expect($('#base-url-row').hidden).toBe(true);
    await choose(h, 'openai-compatible');
    expect($<HTMLInputElement>('#base-url').value).toBe(GROQ);
    expect($<HTMLInputElement>('#model-input').value).toBe('llama-3.3-70b');
    expect($<HTMLInputElement>('#key').placeholder).toBe('keyPlaceholderSaved');

    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyTestBadKey'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^https:\/\/api\.groq\.com\//);
  });

  it('refuses to test a key saved for another server, and says so', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.deps.store.putKey('openai-compatible', GROQ_KEY);
    await h.deps.store.putSettings({ baseUrl: undefined });
    await mount(h);
    expect($<HTMLInputElement>('#key').placeholder).toBe('keyPlaceholderOtherServer');
    expect($('#key-status').textContent).toBe('keyOtherServerHosts');
    expect($('#key-clear').hidden).toBe(false);

    $<HTMLButtonElement>('#key-test').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyOtherServer'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.deps.testKey).not.toHaveBeenCalled();
    expect(document.documentElement.outerHTML).not.toContain(GROQ_KEY);
  });

  it('warns once a new base URL leaves the saved key behind, and a key typed then is bound to the new one', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.deps.store.putKey('openai-compatible', GROQ_KEY);
    await mount(h);
    $<HTMLInputElement>('#base-url').value = 'https://llm.example.com/v1';
    $<HTMLButtonElement>('#base-url-save').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keyOtherServerHosts'));
    expect(h.deps.requestOrigin).toHaveBeenCalledWith('https://llm.example.com/*');
    expect(await h.deps.store.getKey('openai-compatible')).toBe(undefined);

    $<HTMLInputElement>('#key').value = 'sk-new';
    $<HTMLButtonElement>('#key-save').click();
    await vi.waitFor(() => expect($('#key-status').textContent).toBe('keySaved'));
    expect(await h.deps.store.keyState('openai-compatible')).toMatchObject({
      status: 'ok',
      savedFor: 'https://llm.example.com',
    });
    expect($<HTMLInputElement>('#key').placeholder).toBe('keyPlaceholderSaved');
  });

  it('a run that got no key because of the server mismatch says so instead of "no key"', async () => {
    const h = harness({ phase: 'error', tabId: TAB.id, progress: 0, error: { code: 'no-key', message: '' } });
    await h.deps.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.deps.store.putKey('openai-compatible', GROQ_KEY);
    await h.deps.store.putSettings({ baseUrl: 'https://elsewhere.example/v1' });
    await mount(h);
    expect($('#error-text').textContent).toBe('errorKeyOtherServer');
    expect($('#error-action').textContent).toBe('actionOpenSettings');
  });
});

describe('popup follow-ups: unfinished retranslation, imported rescan, empty translation', () => {
  const KEY = 'douyin:7412345678901234567';
  const live: Episode = {
    key: KEY,
    url: TAB.url,
    site: 'https://www.douyin.com',
    scannedAt: 1,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [
      { start: 0, end: 1, source: '好', text: 'Được' },
      { start: 1, end: 2, source: '走', text: 'Đi' },
      { start: 2, end: 3, source: '来', text: 'Lại đây' },
    ],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
  };
  const withDraft: Episode = {
    ...live,
    retranslation: {
      cues: [
        { start: 0, end: 1, source: '好', text: 'Ừ' },
        { start: 1, end: 2, source: '走' },
        { start: 2, end: 3, source: '来' },
      ],
    },
  };

  it('offers the old translation without a run, and explains the draft', async () => {
    const h = harness();
    const showSaved = vi.fn(async () => 'shown' as const);
    h.deps.showSaved = showSaved;
    await h.worker.putEpisode(withDraft);
    await mount(h);
    expect($('#main').textContent).toBe('actionContinueTranslation');
    expect($('#draft').hidden).toBe(false);
    expect($('#draft-text').textContent).toBe('draftPending');
    expect($('#draft-show-old').hidden).toBe(false);
    const before = h.sent.length;
    $<HTMLButtonElement>('#draft-show-old').click();
    await flush();
    expect(showSaved).toHaveBeenCalledWith(TAB.id);
    // No job-start: nothing is translated, no API call.
    expect(h.sent.slice(before).some((r) => r.type === 'job-start')).toBe(false);
    expect($('#draft-status').textContent).toBe('draftShowOldShown');
    // The draft is untouched.
    expect((await h.deps.store.getEpisode(KEY))?.retranslation).toEqual(withDraft.retranslation);
  });

  it('says when the old translation could not reach the page, found no video, or nothing saved', async () => {
    const said = [
      ['unavailable', 'draftShowOldFailed'],
      ['no-video', 'draftShowOldNoVideo'],
      ['no-episode', 'draftShowOldNoEpisode'],
    ] as const;
    for (const [result, key] of said) {
      const h = harness();
      h.deps.showSaved = vi.fn(async () => result);
      await h.worker.putEpisode(withDraft);
      await mount(h);
      $<HTMLButtonElement>('#draft-show-old').click();
      await flush();
      expect($('#draft-status').textContent).toBe(key);
    }
  });

  it('shows the draft box only once the job state is known', async () => {
    const h = harness();
    let answer: (r: Reply<JobState>) => void = () => {};
    const send = h.deps.sendJob;
    h.deps.sendJob = (req) => (req.type === 'job-get' ? new Promise((r) => (answer = r)) : send(req));
    await h.worker.putEpisode(withDraft);
    const mounted = mount(h);
    await flush();
    await flush();
    // The reply is still out: a run may be writing the draft.
    expect($('#draft').hidden).toBe(true);
    answer({ ok: true, data: { phase: 'translating', tabId: TAB.id, episodeKey: KEY, progress: 0.3 } });
    await mounted;
    expect($('#draft').hidden).toBe(true);
    h.emit({ phase: 'idle', progress: 0 });
    expect($('#draft').hidden).toBe(false);
  });

  it('a discard keeps a line edited on the overlay after the popup opened', async () => {
    const h = harness();
    await h.worker.putEpisode(withDraft);
    await mount(h);
    // The service worker saves an overlay edit while the popup is open.
    await createEditSaver(h.worker)(KEY, { start: 1, end: 2, source: '走', text: 'Đi thôi', index: 1 });
    $<HTMLButtonElement>('#draft-discard').click();
    $<HTMLButtonElement>('#draft-discard-confirm').click();
    await flush();
    await flush();
    const after = await h.deps.store.getEpisode(KEY);
    expect(after?.retranslation).toBeUndefined();
    expect(after?.cues[1]).toEqual({ start: 1, end: 2, source: '走', text: 'Đi thôi', edited: true });
    expect($('#draft-status').textContent).toBe('draftDiscarded');
  });

  it('has no show button without the dependency, and no draft box without a draft', async () => {
    const h = harness();
    await h.worker.putEpisode(withDraft);
    await mount(h);
    expect($('#draft').hidden).toBe(false);
    expect($('#draft-show-old').hidden).toBe(true);
    const plain = harness();
    await plain.worker.putEpisode(live);
    await mount(plain);
    expect($('#draft').hidden).toBe(true);
  });

  it('discards the draft after an inline confirmation, keeping the old translation', async () => {
    const h = harness();
    await h.worker.putEpisode(withDraft);
    await mount(h);
    $<HTMLButtonElement>('#draft-discard').click();
    expect($('#draft-discard-ask').hidden).toBe(false);
    expect($('#draft-discard-warning').textContent).toBe('draftDiscardWarning');
    $<HTMLButtonElement>('#draft-discard-cancel').click();
    expect($('#draft-discard-ask').hidden).toBe(true);
    expect((await h.deps.store.getEpisode(KEY))?.retranslation).toBeDefined();

    $<HTMLButtonElement>('#draft-discard').click();
    $<HTMLButtonElement>('#draft-discard-confirm').click();
    await flush();
    await flush();
    expect(await h.deps.store.getEpisode(KEY)).toEqual(live);
    expect($('#draft-status').textContent).toBe('draftDiscarded');
    expect($('#draft').hidden).toBe(true);
    expect($('#main').textContent).toBe('actionShowTranslation');
  });

  it('hides the draft box while a run is active', async () => {
    const h = harness({ phase: 'translating', tabId: TAB.id, episodeKey: KEY, progress: 0.3 });
    await h.worker.putEpisode(withDraft);
    await mount(h);
    expect($('#draft').hidden).toBe(true);
  });

  it('asks before a rescan replaces an imported episode, even without edits', async () => {
    const h = harness();
    await h.worker.putEpisode({
      ...live,
      cues: live.cues.map((c) => ({ ...c, source: '' })),
      translation: { provider: 'import', model: 'srt', at: 1, complete: true },
    });
    await mount(h);
    const before = h.sent.length;
    $<HTMLButtonElement>('#rescan').click();
    await flush();
    expect(h.sent.length).toBe(before);
    expect($('#rescan-ask').hidden).toBe(false);
    expect($('#rescan-warning').textContent).toBe('rescanImportedWarning');
    $<HTMLButtonElement>('#rescan-confirm').click();
    await flush();
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url, mode: 'rescan' });
  });

  it('rescans a scanned episode without edits at once', async () => {
    const h = harness();
    await h.worker.putEpisode(live);
    await mount(h);
    $<HTMLButtonElement>('#rescan').click();
    await flush();
    expect($('#rescan-ask').hidden).toBe(true);
    expect(h.sent.at(-1)).toEqual({ to: 'bg', type: 'job-start', tabId: TAB.id, url: TAB.url, mode: 'rescan' });
  });

  it('says a translation with no text has nothing to show, instead of offering Show translation', async () => {
    const h = harness();
    await h.worker.putEpisode({ ...live, cues: live.cues.map((c) => ({ ...c, text: '' })) });
    await mount(h);
    expect($('#main').textContent).toBe('actionNothingToShow');
    expect($<HTMLButtonElement>('#main').disabled).toBe(true);
    expect($('#message').textContent).toBe('savedNoTranslatedText');
    expect($('#autoshow-on').hidden).toBe(true);
    expect($('#redo').hidden).toBe(false);
  });
});
