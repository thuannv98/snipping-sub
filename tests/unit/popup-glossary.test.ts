// @vitest-environment happy-dom
// The popup's glossary section ("Bảng thuật ngữ"): the view model, then the popup mounted in happy-dom with fake
// browser APIs. Without chrome.i18n, t() returns the message key, so assertions compare against keys.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createAutoshow } from '../../lib/autoshow';
import {
  GLOSSARY_ISSUES_SHOWN,
  glossaryCheckView,
  glossaryEditorView,
  glossarySite,
  issueMessage,
} from '../../lib/glossary-view';
import type { JobRequest } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { createStore, MAX_GLOSSARY_SITES, MemoryStorage } from '../../lib/store';
import { dubWriter, workerWriter } from '../support/episode-writer';
import { IMPORT_PROVIDER } from '../../lib/subtitle-file';
import type { Episode, JobState } from '../../lib/types';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

const messages = JSON.parse(readFileSync(resolve('public/_locales/vi/messages.json'), 'utf8')) as Record<
  string,
  { message: string }
>;

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567', title: 'Phim' };
const KEY = 'douyin:7412345678901234567';
const SITE = 'https://www.douyin.com';

function episode(extra: Partial<Episode> = {}): Episode {
  return {
    key: KEY,
    url: TAB.url,
    site: SITE,
    scannedAt: 1,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [
      { start: 1, end: 2, source: '去云梦', text: 'Đi Vân Mông' },
      { start: 3, end: 4, source: '云梦好', text: 'Vân Mộng đẹp' },
      { start: 5, end: 6, source: '云梦', text: 'tự sửa', edited: true },
      { start: 7, end: 8, source: '江澄', text: 'Anh ấy' },
      { start: 9, end: 10, source: '你好', text: 'Chào' },
    ],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    ...extra,
  };
}

const ENTRIES = [
  { source: '云梦', target: 'Vân Mộng' },
  { source: '江澄', target: 'Giang Trừng' },
];

describe('glossary editor view', () => {
  it('counts the entries and tells saved from unsaved', () => {
    expect(glossaryEditorView('', '')).toMatchObject({ status: { key: 'glossaryEmpty' }, canSave: false });
    expect(glossaryEditorView('', '甲 = A')).toMatchObject({ status: { key: 'glossaryUnsavedEmpty' }, canSave: true });
    expect(glossaryEditorView('甲 = A\n乙 = B', '')).toMatchObject({
      status: { key: 'glossaryUnsaved', subs: ['2'] },
      canSave: true,
    });
    expect(glossaryEditorView('甲 = A\n', '甲 = A')).toMatchObject({
      status: { key: 'glossaryCount', subs: ['1'] },
      canSave: false,
      issues: [],
    });
  });

  it('lists the problems by line and blocks saving on an error, not on a warning', () => {
    const v = glossaryEditorView('甲 A\n乙 = \n甲 = B', '');
    expect(v.canSave).toBe(false);
    expect(v.status).toEqual({ key: 'glossaryHasErrors', subs: ['2'] });
    expect(v.issues).toEqual([
      { key: 'glossaryIssueNoSeparator', subs: ['1'] },
      { key: 'glossaryIssueEmptyTarget', subs: ['2'] },
    ]);
    const dup = glossaryEditorView('甲 = A\n甲 = B', '');
    expect(dup.canSave).toBe(true);
    expect(dup.issues).toEqual([{ key: 'glossaryIssueDuplicate', subs: ['2'] }]);
    expect(dup.entries).toEqual([{ source: '甲', target: 'B' }]);
  });

  it('shows a few problems and counts the rest', () => {
    const text = Array.from({ length: GLOSSARY_ISSUES_SHOWN + 3 }, () => 'bad').join('\n');
    const v = glossaryEditorView(text, '');
    expect(v.issues).toHaveLength(GLOSSARY_ISSUES_SHOWN + 1);
    expect(v.issues.at(-1)).toEqual({ key: 'glossaryIssuesMore', subs: ['3'] });
  });

  it('names the limit in length and size messages', () => {
    expect(issueMessage({ line: 4, kind: 'long-source', severity: 'error' })).toEqual({
      key: 'glossaryIssueLongSource',
      subs: ['4', '32'],
    });
    expect(issueMessage({ line: 0, kind: 'too-many', severity: 'error' })).toEqual({
      key: 'glossaryIssueTooMany',
      subs: ['300'],
    });
  });

  it('offers a site glossary on web pages only', () => {
    expect(glossarySite(TAB.url)).toBe(SITE);
    expect(glossarySite('http://localhost:8080/a')).toBe('http://localhost:8080');
    expect(glossarySite('chrome://extensions')).toBeUndefined();
    expect(glossarySite(undefined)).toBeUndefined();
  });
});

describe('glossary check view', () => {
  it('counts the lines missing a rendering, leaving out hand edits, with examples', () => {
    expect(glossaryCheckView(episode(), ENTRIES)).toEqual({
      key: 'glossaryCheckMisses',
      subs: ['2', '#1 云梦 → Vân Mộng; #4 江澄 → Giang Trừng'],
    });
  });

  it('says when every line uses the renderings', () => {
    const ok = episode({ cues: [{ start: 1, end: 2, source: '去云梦', text: 'Đi vân mộng' }] });
    expect(glossaryCheckView(ok, ENTRIES)).toEqual({ key: 'glossaryCheckOk', subs: ['1'] });
  });

  it('says why it cannot check', () => {
    expect(glossaryCheckView(undefined, ENTRIES).key).toBe('glossaryCheckNoEpisode');
    expect(glossaryCheckView(episode({ cues: [{ start: 1, end: 2, source: '云梦' }] }), ENTRIES).key).toBe(
      'glossaryCheckNoEpisode',
    );
    const imported = episode({
      cues: [{ start: 1, end: 2, source: '', text: 'A' }],
      translation: { provider: IMPORT_PROVIDER, model: 'srt', at: 1, complete: true },
    });
    expect(glossaryCheckView(imported, ENTRIES).key).toBe('glossaryCheckImported');
    expect(glossaryCheckView(episode(), []).key).toBe('glossaryCheckEmpty');
  });

  it('has Vietnamese text for every glossary message', () => {
    const keys = Object.keys(messages).filter((k) => k.startsWith('glossary'));
    expect(keys.length).toBeGreaterThan(25);
    for (const k of keys) expect(messages[k]!.message).toBeTruthy();
    expect(messages.glossaryTitle?.message).toBe('Bảng thuật ngữ');
    expect(messages.glossaryCheckMisses?.message).toContain('$2');
  });
});

// ---------- Mounted popup ----------

function harness(tab: { id: number; url: string; title?: string } | null = TAB) {
  const storage = new MemoryStorage();
  const permissions = new FakePermissions();
  const scripting = new FakeScripting();
  const sendJob = vi.fn(async (_req: JobRequest): Promise<Reply<JobState>> => ({
    ok: true,
    data: { phase: 'idle', progress: 0 },
  }));
  const testKeyFn = vi.fn(testKey);
  const worker = createStore(storage);
  const deps: PopupDeps = {
    store: worker,
    writeEpisode: workerWriter(worker),
    writeDub: dubWriter(worker),
    activeTab: async () => tab ?? undefined,
    sendJob,
    onJobState: () => {},
    pickRegion: vi.fn(async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' })),
    requestOrigin: vi.fn(async () => true),
    readDiag: async () => undefined,
    copyText: vi.fn(async () => {}),
    openBench: vi.fn(),
    testKey: testKeyFn,
    shortcut: async () => undefined,
    setDub: vi.fn(async () => ({ on: false, result: 'off' as const })),
    autoshow: createAutoshow({ permissions, scripting, storage }),
  };
  document.body.innerHTML = '<div id="app"></div>';
  return { deps, worker, storage, root: document.getElementById('app')!, sendJob, testKeyFn };
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const flush = () => new Promise((r) => setTimeout(r, 0));

function type(text: string): void {
  const box = $<HTMLTextAreaElement>('#glossary-text');
  box.value = text;
  box.dispatchEvent(new Event('input'));
}

describe('popup glossary section', () => {
  it('edits the site glossary by default and saves it', async () => {
    const h = harness();
    await mountPopup(h.root, h.deps);
    const scope = $<HTMLSelectElement>('#glossary-scope');
    expect([...scope.options].map((o) => o.value)).toEqual(['site', 'shared']);
    expect(scope.value).toBe('site');
    expect($('#glossary-status').textContent).toBe('glossaryEmpty');
    expect($<HTMLButtonElement>('#glossary-save').disabled).toBe(true);

    type('云梦 = Vân Mộng\n江澄 → Giang Trừng # nam phụ');
    expect($('#glossary-status').textContent).toBe('glossaryUnsaved');
    $<HTMLButtonElement>('#glossary-save').click();
    await flush();
    expect($('#glossary-status').textContent).toBe('glossarySaved');
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('云梦 = Vân Mộng\n江澄 = Giang Trừng # nam phụ');
    expect(await h.deps.store.getGlossary(SITE)).toEqual([
      { source: '云梦', target: 'Vân Mộng' },
      { source: '江澄', target: 'Giang Trừng', note: 'nam phụ' },
    ]);
    expect(await h.deps.store.getGlossary(null)).toEqual([]);
    // Saving never calls the provider or starts a run.
    expect(h.testKeyFn).not.toHaveBeenCalled();
    expect(h.sendJob.mock.calls.map(([r]) => r.type)).toEqual(['job-get']);
  });

  it('switches to the shared glossary and shows what is stored there', async () => {
    const h = harness();
    await h.deps.store.putGlossary(null, [{ source: '师父', target: 'sư phụ' }]);
    await mountPopup(h.root, h.deps);
    const scope = $<HTMLSelectElement>('#glossary-scope');
    scope.value = 'shared';
    scope.dispatchEvent(new Event('change'));
    await flush();
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('师父 = sư phụ');
    expect($('#glossary-status').textContent).toBe('glossaryCount');
    type('');
    $<HTMLButtonElement>('#glossary-save').click();
    await flush();
    expect($('#glossary-status').textContent).toBe('glossaryCleared');
    expect(await h.deps.store.getGlossary(null)).toEqual([]);
  });

  it('keeps unsaved text of each scope when switching between them', async () => {
    const h = harness();
    await h.deps.store.putGlossary(null, [{ source: '师父', target: 'sư phụ' }]);
    await mountPopup(h.root, h.deps);
    const scope = $<HTMLSelectElement>('#glossary-scope');
    const pick = async (value: string) => {
      scope.value = value;
      scope.dispatchEvent(new Event('change'));
      await flush();
    };
    type('云梦 = Vân Mộng');
    await pick('shared');
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('师父 = sư phụ');
    type('师父 = thầy');
    await pick('site');
    // The site text typed before is back, still unsaved, and nothing was written.
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('云梦 = Vân Mộng');
    expect($('#glossary-status').textContent).toBe('glossaryUnsaved');
    expect(await h.deps.store.getGlossary(SITE)).toEqual([]);
    $<HTMLButtonElement>('#glossary-save').click();
    await flush();
    await pick('shared');
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('师父 = thầy');
    expect(await h.deps.store.getGlossary(null)).toEqual([{ source: '师父', target: 'sư phụ' }]);
    // A saved scope shows what is stored.
    await pick('site');
    expect($<HTMLTextAreaElement>('#glossary-text').value).toBe('云梦 = Vân Mộng');
    expect($('#glossary-status').textContent).toBe('glossaryCount');
  });

  it('lists errors and does not save', async () => {
    const h = harness();
    await mountPopup(h.root, h.deps);
    type('云梦 Vân Mộng');
    expect($('#glossary-status').textContent).toBe('glossaryHasErrors');
    expect([...$('#glossary-issues').children].map((li) => li.textContent)).toEqual(['glossaryIssueNoSeparator']);
    expect($<HTMLButtonElement>('#glossary-save').disabled).toBe(true);
    $<HTMLButtonElement>('#glossary-save').click();
    await flush();
    expect(await h.deps.store.getGlossary(SITE)).toEqual([]);
  });

  it('says when too many sites have a glossary', async () => {
    const h = harness();
    for (let k = 0; k < MAX_GLOSSARY_SITES; k++)
      await h.deps.store.putGlossary(`https://s${k}.example`, [{ source: '甲', target: 'Giáp' }]);
    await mountPopup(h.root, h.deps);
    type('云梦 = Vân Mộng');
    $<HTMLButtonElement>('#glossary-save').click();
    await flush();
    expect($('#glossary-status').textContent).toBe('glossaryTooManySites');
  });

  it('offers only the shared glossary without a web page', async () => {
    const h = harness(null);
    await mountPopup(h.root, h.deps);
    expect([...$<HTMLSelectElement>('#glossary-scope').options].map((o) => o.value)).toEqual(['shared']);
  });

  it('checks the saved translation against the merged glossary without a call or a write', async () => {
    const h = harness();
    const saved = episode();
    await h.worker.putEpisode(saved);
    await h.deps.store.putGlossary(null, [ENTRIES[1]!]);
    await h.deps.store.putGlossary(SITE, [ENTRIES[0]!]);
    await mountPopup(h.root, h.deps);
    $<HTMLButtonElement>('#glossary-check').click();
    await flush();
    expect($('#glossary-check-result').textContent).toBe('glossaryCheckMisses');
    expect(await h.deps.store.getEpisode(KEY)).toEqual(saved);
    expect(h.testKeyFn).not.toHaveBeenCalled();
    expect(h.sendJob.mock.calls.map(([r]) => r.type)).toEqual(['job-get']);
  });
});
