// @vitest-environment happy-dom
// Subtitle file export and import in the popup: the view model, then the popup mounted in happy-dom with fake
// browser APIs. Without chrome.i18n, t() returns the message key, so assertions compare against keys. The import
// itself happens on its own page (tests/unit/import-page.test.ts); the popup only opens it.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createAutoshow } from '../../lib/autoshow';
import type { JobRequest } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { contentLabel, popupView, subtitleView } from '../../lib/popup-view';
import { createStore, MemoryStorage, type Store } from '../../lib/store';
import { dubWriter, workerWriter } from '../support/episode-writer';
import { IMPORT_PROVIDER, SUBTITLE_CONTENTS } from '../../lib/subtitle-file';
import { importReplaceQuestion, type ImportTarget } from '../../lib/subtitle-import';
import type { Episode, JobState } from '../../lib/types';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

// happy-dom gives import.meta.url no file: scheme, so the path is relative to the repo root.
const messages = JSON.parse(readFileSync(resolve('public/_locales/vi/messages.json'), 'utf8')) as Record<
  string,
  { message: string }
>;

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567', title: 'Phim hay / tập 1 - 抖音' };
const KEY = 'douyin:7412345678901234567';

function episode(extra: Partial<Episode> = {}): Episode {
  return {
    key: KEY,
    url: TAB.url,
    site: 'https://www.douyin.com',
    scannedAt: 1,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [
      { start: 1, end: 2, source: '你好', text: 'Xin chào' },
      { start: 3, end: 4, source: '再见' },
    ],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: false },
    ...extra,
  };
}

describe('subtitle view model', () => {
  it('offers translation, source and both when the episode has the two', () => {
    expect(subtitleView(episode(), true, false)).toEqual({
      exportContents: ['translation', 'source', 'both'],
      defaultContent: 'translation',
      canImport: true,
    });
  });

  it('offers the source only before translating, and nothing without cues', () => {
    const scanned = episode({ cues: [{ start: 1, end: 2, source: '你好' }], translation: undefined });
    expect(subtitleView(scanned, true, false).exportContents).toEqual(['source']);
    expect(subtitleView(scanned, true, false).defaultContent).toBe('source');
    expect(subtitleView(undefined, true, false)).toEqual({ exportContents: [], canImport: true });
  });

  it('offers the translation only for an imported episode, which has no source', () => {
    const imported = episode({ cues: [{ start: 1, end: 2, source: '', text: 'A' }] });
    expect(subtitleView(imported, true, false).exportContents).toEqual(['translation']);
  });

  it('does not import without a video URL or while a run is active', () => {
    expect(subtitleView(undefined, false, false).canImport).toBe(false);
    expect(subtitleView(undefined, true, true).canImport).toBe(false);
  });

  it('asks before replacing saved lines, naming hand edits', () => {
    expect(importReplaceQuestion(undefined, 5)).toBeUndefined();
    expect(importReplaceQuestion(episode({ cues: [] }), 5)).toBeUndefined();
    expect(importReplaceQuestion(episode(), 5)).toEqual({ key: 'subtitleImportReplaceSaved', subs: ['2', '5'] });
    const edited = episode({ cues: [{ start: 1, end: 2, source: 'a', text: 'b', edited: true }] });
    expect(importReplaceQuestion(edited, 5)).toEqual({ key: 'subtitleImportReplaceEdited', subs: ['1', '1', '5'] });
  });

  it('hides Retranslate for an imported episode: there is no source to translate', () => {
    const tab = { id: 7, url: TAB.url };
    expect(popupView(undefined, tab, 'translated').redo).toEqual(['retranslate', 'rescan']);
    expect(popupView(undefined, tab, 'translated', true).redo).toEqual(['rescan']);
    expect(popupView(undefined, undefined, 'translated', true).redo).toEqual([]);
  });

  it('has Vietnamese text for every subtitle message', () => {
    const keys = Object.keys(messages).filter((k) => k.startsWith('subtitle'));
    expect(keys.length).toBeGreaterThan(10);
    for (const c of SUBTITLE_CONTENTS) expect(messages[contentLabel(c)]?.message).toBeTruthy();
    expect(messages.subtitleExport?.message).toBe('Xuất phụ đề');
    expect(messages.subtitleImport?.message).toBe('Nhập phụ đề');
    expect(messages.subtitleImportReplaceEdited?.message).toContain('$3');
  });
});

// ---------- Mounted popup ----------

type Harness = {
  deps: PopupDeps;
  worker: Store;
  storage: MemoryStorage;
  root: HTMLElement;
  saved: Array<[string, Blob]>;
  opened: ImportTarget[];
};

function harness(initial: JobState = { phase: 'idle', progress: 0 }): Harness {
  const storage = new MemoryStorage();
  const permissions = new FakePermissions();
  const scripting = new FakeScripting();
  const saved: Array<[string, Blob]> = [];
  const opened: ImportTarget[] = [];
  const worker = createStore(storage);
  const deps: PopupDeps = {
    store: worker,
    writeEpisode: workerWriter(worker, () => initial),
    writeDub: dubWriter(worker),
    activeTab: async () => TAB,
    sendJob: async (req: JobRequest): Promise<Reply<JobState>> => ({
      ok: true,
      data: req.type === 'job-get' ? initial : initial,
    }),
    onJobState: () => {},
    pickRegion: vi.fn(async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' })),
    requestOrigin: vi.fn(async () => true),
    readDiag: async () => undefined,
    copyText: vi.fn(async () => {}),
    openBench: vi.fn(),
    testKey: vi.fn(testKey),
    shortcut: async () => undefined,
    setDub: vi.fn(async () => ({ on: false, result: 'off' as const })),
    autoshow: createAutoshow({ permissions, scripting, storage }),
    saveFile: (name, blob) => void saved.push([name, blob]),
    openImport: (target) => void opened.push(target),
  };
  document.body.innerHTML = '<div id="app"></div>';
  return { deps, worker, storage, root: document.getElementById('app')!, saved, opened };
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
describe('popup subtitle export', () => {
  it('says there is nothing to export when nothing is saved', async () => {
    const h = harness();
    await mountPopup(h.root, h.deps);
    expect($('#subtitle-export-box').hidden).toBe(true);
    expect($('#subtitle-export-none').hidden).toBe(false);
  });

  it('exports the translation as SRT by default, named after the page', async () => {
    const h = harness();
    await h.worker.putEpisode(episode());
    await mountPopup(h.root, h.deps);
    expect($('#subtitle-export-box').hidden).toBe(false);
    const options = [...$<HTMLSelectElement>('#subtitle-content').options].map((o) => o.value);
    expect(options).toEqual(['translation', 'source', 'both']);
    $<HTMLButtonElement>('#subtitle-export').click();
    expect(h.saved).toHaveLength(1);
    const [name, blob] = h.saved[0]!;
    expect(name).toMatch(/^Phim hay tập 1 - 抖音 \d{4}-\d\d-\d\d\.vi\.srt$/);
    expect(blob.type).toContain('application/x-subrip');
    expect(await blob.text()).toBe('1\n00:00:01,000 --> 00:00:02,000\nXin chào\n');
    expect($('#subtitle-status').textContent).toBe('subtitleExported');
  });

  it('exports both as VTT', async () => {
    const h = harness();
    await h.worker.putEpisode(episode());
    await mountPopup(h.root, h.deps);
    $<HTMLSelectElement>('#subtitle-format').value = 'vtt';
    $<HTMLSelectElement>('#subtitle-content').value = 'both';
    $<HTMLButtonElement>('#subtitle-export').click();
    const [name, blob] = h.saved[0]!;
    expect(name).toMatch(/\.bilingual\.vtt$/);
    expect(await blob.text()).toBe(
      'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nXin chào\n你好\n\n00:00:03.000 --> 00:00:04.000\n再见\n',
    );
  });
});

describe('popup subtitle import', () => {
  it('opens the import page for the tab, importing nothing itself', async () => {
    const h = harness();
    await mountPopup(h.root, h.deps);
    expect($('#subtitle-import-box').hidden).toBe(false);
    // No file input in the popup: the file dialog may close it and kill the import.
    expect(document.querySelector('input[type=file]')).toBeNull();
    $<HTMLButtonElement>('#subtitle-import').click();
    expect(h.opened).toEqual([{ tabId: TAB.id, url: TAB.url, title: TAB.title }]);
    expect(await h.deps.store.getEpisode(KEY)).toBeUndefined();
  });

  it('shows an imported episode as one, with Rescan only', async () => {
    const h = harness();
    await h.worker.putEpisode(
      episode({
        cues: [{ start: 5, end: 6.5, source: '', text: 'Một' }],
        translation: { provider: IMPORT_PROVIDER, model: 'srt', at: 1, complete: true },
      }),
    );
    await mountPopup(h.root, h.deps);
    expect($('#main').textContent).toBe('actionShowTranslation');
    expect($('#retranslate').hidden).toBe(true);
    expect($('#rescan').hidden).toBe(false);
  });

  it('is disabled while a run is active and without a usable tab, and hidden without a way to open the page', async () => {
    const busy = harness({ phase: 'scanning', tabId: TAB.id, progress: 0.2 });
    await mountPopup(busy.root, busy.deps);
    expect($<HTMLButtonElement>('#subtitle-import').disabled).toBe(true);
    const none = harness();
    none.deps.activeTab = async () => undefined;
    await mountPopup(none.root, none.deps);
    expect($<HTMLButtonElement>('#subtitle-import').disabled).toBe(true);
    $<HTMLButtonElement>('#subtitle-import').click();
    expect(none.opened).toEqual([]);
    const without = harness();
    delete without.deps.openImport;
    await mountPopup(without.root, without.deps);
    expect($('#subtitle-import-box').hidden).toBe(true);
  });
});
