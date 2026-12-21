// @vitest-environment happy-dom
// (Paths are relative to the repo root: happy-dom gives import.meta.url no file: scheme.)
// The "Nhập phụ đề" page mounted in happy-dom, and the shared import steps of lib/subtitle-import.ts. Without
// chrome.i18n, t() returns the message key, so assertions compare against keys; the Vietnamese text itself is checked
// from messages.json.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountImport, type ImportPageDeps } from '../../entrypoints/import/app';
import { createStore, MemoryStorage } from '../../lib/store';
import { workerWriter } from '../support/episode-writer';
import { IMPORT_PROVIDER, MAX_IMPORT_BYTES } from '../../lib/subtitle-file';
import {
  IMPORT_PATH,
  importPageUrl,
  importQuery,
  importReplaceQuestion,
  parseImportTarget,
  readSubtitleFile,
  saveImported,
} from '../../lib/subtitle-import';
import type { Episode } from '../../lib/types';

const messages = JSON.parse(readFileSync(resolve('public/_locales/vi/messages.json'), 'utf8')) as Record<
  string,
  { message: string }
>;

const TAB = { tabId: 7, url: 'https://www.douyin.com/video/7412345678901234567', title: 'Phim hay / tập 1 - 抖音' };
const KEY = 'douyin:7412345678901234567';
const SRT = '1\n00:00:05,000 --> 00:00:06,500\nMột\n\n2\n00:00:07,000 --> 00:00:08,000\nHai\n';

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

describe('shared import steps', () => {
  it('round-trips the target through the page query, the URL staying inside the extension', () => {
    const url = importPageUrl(TAB);
    expect(url.startsWith(IMPORT_PATH + '?')).toBe(true);
    expect(parseImportTarget(importQuery(TAB))).toEqual({ ...TAB, key: KEY });
    expect(parseImportTarget(importQuery({ url: TAB.url }))).toEqual({ url: TAB.url, key: KEY });
  });

  it('has no target without a usable video URL, and ignores a bad tab id', () => {
    expect(parseImportTarget('')).toBeUndefined();
    expect(parseImportTarget('?url=not-a-url')).toBeUndefined();
    expect(parseImportTarget(`?tab=x&url=${encodeURIComponent(TAB.url)}`)).toEqual({ url: TAB.url, key: KEY });
  });

  it('reads a file, or says why it cannot be imported', async () => {
    const file = (text: string, size = text.length) => ({ size, text: async () => text });
    const ok = await readSubtitleFile(file(SRT));
    expect(ok.ok && ok.parsed.cues.map((c) => c.text)).toEqual(['Một', 'Hai']);
    expect(await readSubtitleFile(file('just text'))).toEqual({ ok: false, reason: 'subtitleImportEmpty' });
    expect(await readSubtitleFile(file(SRT, MAX_IMPORT_BYTES + 1))).toEqual({
      ok: false,
      reason: 'subtitleImportTooBig',
    });
    const broken = { size: 1, text: () => Promise.reject(new Error('gone')) };
    expect(await readSubtitleFile(broken)).toEqual({ ok: false, reason: 'subtitleImportFailed' });
  });

  it('asks before replacing saved lines, naming hand edits', () => {
    expect(importReplaceQuestion(undefined, 5)).toBeUndefined();
    expect(importReplaceQuestion(episode({ cues: [] }), 5)).toBeUndefined();
    expect(importReplaceQuestion(episode(), 5)).toEqual({ key: 'subtitleImportReplaceSaved', subs: ['2', '5'] });
    const edited = episode({ cues: [{ start: 1, end: 2, source: 'a', text: 'b', edited: true }] });
    expect(importReplaceQuestion(edited, 5)).toEqual({ key: 'subtitleImportReplaceEdited', subs: ['1', '1', '5'] });
  });

  it('saves the imported episode through the service worker, and reports a busy worker or a failed write', async () => {
    const store = createStore(new MemoryStorage());
    const parsed = { format: 'srt' as const, cues: [{ start: 1, end: 2, text: 'A' }] };
    expect(await saveImported(workerWriter(store), TAB.url, parsed, 5)).toBe('ok');
    expect((await store.getEpisode(KEY))?.translation?.provider).toBe(IMPORT_PROVIDER);
    const busy = workerWriter(store, () => ({ phase: 'scanning', progress: 0 }));
    expect(await saveImported(busy, TAB.url, parsed, 6)).toBe('busy');
    expect((await store.getEpisode(KEY))?.scannedAt).toBe(5);
    const failing = { ...store, updateEpisode: () => Promise.reject(new Error('quota')) };
    expect(await saveImported(workerWriter(failing), TAB.url, parsed, 5)).toBe('failed');
    expect(await saveImported(() => Promise.reject(new Error('no worker')), TAB.url, parsed, 5)).toBe('failed');
    expect(await saveImported(async () => undefined, TAB.url, parsed, 5)).toBe('failed');
  });
});

// ---------- Mounted page ----------

function harness(search = importQuery(TAB)) {
  const storage = new MemoryStorage();
  let busy = false;
  const focusTab = vi.fn();
  const worker = createStore(storage);
  const deps: ImportPageDeps = {
    store: worker,
    // The worker checks the job itself: a run active there refuses the write.
    writeEpisode: workerWriter(worker, () =>
      busy ? { phase: 'translating', progress: 0 } : { phase: 'idle', progress: 0 },
    ),
    search,
    busy: async () => busy,
    focusTab,
    now: () => 1000,
  };
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  return { deps, worker, focusTab, root, setBusy: (b: boolean) => void (busy = b) };
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Picks `text` as the file of the hidden input, as the file dialog would. */
async function pickFile(text: string, name = 'tap1.srt', size?: number): Promise<void> {
  const input = $<HTMLInputElement>('#import-file');
  const file = new File([text], name, { type: 'text/plain' });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
  await flush();
}

afterEach(() => document.body.replaceChildren());

describe('import page', () => {
  it('names the target video and stores the file when nothing is saved, then offers to go back', async () => {
    const h = harness();
    mountImport(h.root, h.deps);
    expect($('#import-target').textContent).toBe('importPageTarget');
    expect($('#import-back').hidden).toBe(true);
    await pickFile(SRT);
    const ep = await h.deps.store.getEpisode(KEY);
    expect(ep?.cues).toEqual([
      { start: 5, end: 6.5, source: '', text: 'Một' },
      { start: 7, end: 8, source: '', text: 'Hai' },
    ]);
    expect(ep?.translation).toMatchObject({ provider: IMPORT_PROVIDER, model: 'srt', complete: true, at: 1000 });
    expect($('#import-status').textContent).toBe('importPageDone');
    expect($('#import-back').hidden).toBe(false);
    $<HTMLButtonElement>('#import-back').click();
    expect(h.focusTab).toHaveBeenCalledWith(TAB.tabId);
  });

  it('asks before replacing a saved episode; cancel keeps it', async () => {
    const h = harness();
    const before = episode({
      cues: [{ start: 1, end: 2, source: '你好', text: 'Sửa tay', edited: true }],
      translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    });
    await h.worker.putEpisode(before);
    mountImport(h.root, h.deps);
    await pickFile(SRT);
    expect($('#import-ask').hidden).toBe(false);
    expect($('#import-warning').textContent).toBe('subtitleImportReplaceEdited');
    expect(await h.deps.store.getEpisode(KEY)).toEqual(before);
    $<HTMLButtonElement>('#import-cancel').click();
    await flush();
    expect($('#import-ask').hidden).toBe(true);
    expect(await h.deps.store.getEpisode(KEY)).toEqual(before);
  });

  it('replaces a saved episode once confirmed', async () => {
    const h = harness();
    await h.worker.putEpisode(episode());
    mountImport(h.root, h.deps);
    await pickFile(SRT.replace(/\n/g, '\r\n'), 'tap1.vtt');
    expect($('#import-warning').textContent).toBe('subtitleImportReplaceSaved');
    $<HTMLButtonElement>('#import-confirm').click();
    await flush();
    expect($('#import-ask').hidden).toBe(true);
    const ep = await h.deps.store.getEpisode(KEY);
    expect(ep?.cues.map((c) => c.text)).toEqual(['Một', 'Hai']);
    expect(ep?.translation?.provider).toBe(IMPORT_PROVIDER);
  });

  it('rejects a file with no cues or one too big, saving nothing', async () => {
    const h = harness();
    mountImport(h.root, h.deps);
    await pickFile('just some text');
    expect($('#import-status').textContent).toBe('subtitleImportEmpty');
    await pickFile(SRT, 'big.srt', MAX_IMPORT_BYTES + 1);
    expect($('#import-status').textContent).toBe('subtitleImportTooBig');
    expect(await h.deps.store.getEpisode(KEY)).toBeUndefined();
  });

  it('imports nothing while a run is active, even one that starts while the question is open', async () => {
    const h = harness();
    h.setBusy(true);
    mountImport(h.root, h.deps);
    await pickFile(SRT);
    expect($('#import-status').textContent).toBe('importPageBusy');
    expect(await h.deps.store.getEpisode(KEY)).toBeUndefined();

    h.setBusy(false);
    const before = episode();
    await h.worker.putEpisode(before);
    await pickFile(SRT);
    expect($('#import-ask').hidden).toBe(false);
    h.setBusy(true);
    $<HTMLButtonElement>('#import-confirm').click();
    await flush();
    expect($('#import-status').textContent).toBe('importPageBusy');
    expect(await h.deps.store.getEpisode(KEY)).toEqual(before);
  });

  it('says how to get here when opened without a video', () => {
    const h = harness('');
    mountImport(h.root, h.deps);
    expect($('#import-no-target').textContent).toBe('importPageNoTarget');
    expect(document.querySelector('#import-pick')).toBeNull();
  });

  it('has no back button without a tab id', async () => {
    const h = harness(importQuery({ url: TAB.url }));
    mountImport(h.root, h.deps);
    await pickFile(SRT);
    expect($('#import-status').textContent).toBe('importPageDone');
    expect($('#import-back').hidden).toBe(true);
  });

  it('has Vietnamese text for every import page message', () => {
    const keys = Object.keys(messages).filter((k) => k.startsWith('importPage'));
    expect(keys.length).toBeGreaterThanOrEqual(7);
    for (const k of keys) expect(messages[k]?.message).toBeTruthy();
    expect(messages.importPageTitle?.message).toBe('Nhập phụ đề');
    expect(messages.importPageDone?.message).toContain('Hiện bản dịch');
  });
});

describe('import page files', () => {
  it('loads nothing from outside the extension', () => {
    const html = readFileSync(resolve('entrypoints/import/index.html'), 'utf8');
    expect(html).not.toMatch(/(src|href)=["']https?:/);
    expect(html).toContain('./main.ts');
  });
});
