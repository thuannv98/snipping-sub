// @vitest-environment happy-dom
// The control scan tools in the popup's Diagnostics section (B-01). Without chrome.i18n, t() returns the key.

import { describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createControlStore, type ControlScan } from '../../lib/control-scan';
import type { JobRequest } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { createStore, MemoryStorage } from '../../lib/store';
import { dubWriter, workerWriter } from '../support/episode-writer';
import type { Episode, JobState } from '../../lib/types';
import { createAutoshow } from '../../lib/autoshow';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567' };
const KEY = 'douyin:7412345678901234567';

const EPISODE: Episode = {
  key: KEY,
  url: TAB.url,
  site: 'https://www.douyin.com',
  scannedAt: 1,
  videoSeconds: 60,
  scanRate: 8,
  holes: [],
  cues: [{ start: 10, end: 11, source: '你说什么', text: 'Gì cơ' }],
  translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
};

const CONTROL: ControlScan = {
  key: KEY,
  url: TAB.url,
  scannedAt: 2,
  videoStart: 0,
  videoEnd: 60,
  scanRate: 1,
  snapMs: 100,
  cues: [
    { start: 10, end: 11, source: '你说什么' },
    { start: 25.3, end: 25.8, source: '好' },
  ],
};

async function mount(opts: { initial?: JobState; control?: boolean; withEpisode?: boolean } = {}) {
  const area = new MemoryStorage();
  const store = createStore(area);
  const controlScans = createControlStore(area);
  if (opts.withEpisode !== false) await store.putEpisode(EPISODE);
  if (opts.control) await controlScans.put(CONTROL);
  const sent: JobRequest[] = [];
  let listener: ((s: JobState) => void) | undefined;
  const copyText = vi.fn(async () => {});
  const deps: PopupDeps = {
    store,
    writeEpisode: workerWriter(store),
    writeDub: dubWriter(store),
    activeTab: async () => TAB,
    sendJob: async (req): Promise<Reply<JobState>> => {
      sent.push(req);
      if (req.type === 'job-start') return { ok: true, data: { phase: 'scanning', tabId: req.tabId, progress: 0 } };
      return { ok: true, data: opts.initial ?? { phase: 'idle', progress: 0 } };
    },
    onJobState: (cb) => void (listener = cb),
    pickRegion: async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' }),
    requestOrigin: async () => true,
    readDiag: async () => 'scan line\ntranslate line\nTiming (run, ready): total from click to ready 40.0 s.',
    copyText,
    openBench: () => {},
    testKey,
    shortcut: async () => undefined,
    setDub: async () => ({ on: false, result: 'off' }),
    controlScans,
    autoshow: createAutoshow({ permissions: new FakePermissions(), scripting: new FakeScripting(), storage: area }),
  };
  document.body.innerHTML = '<div id="app"></div>';
  await mountPopup(document.getElementById('app')!, deps);
  return { sent, emit: (s: JobState) => listener?.(s), controlScans, copyText };
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('popup control scan', () => {
  it('shows the timing line with the other diagnostic lines', async () => {
    await mount();
    expect($('#diag-text').textContent).toContain('Timing (run, ready)');
  });

  it('starts a control scan from the click with the typed length', async () => {
    const h = await mount();
    expect($('#control-status').textContent).toBe('controlNone');
    expect($<HTMLButtonElement>('#control-compare').disabled).toBe(true);
    $<HTMLInputElement>('#control-seconds').value = '180';
    $<HTMLButtonElement>('#control-start').click();
    expect(h.sent.at(-1)).toEqual({
      to: 'bg',
      type: 'job-start',
      tabId: TAB.id,
      url: TAB.url,
      mode: 'control',
      controlSeconds: 180,
    });
    await flush();
    // The run is under way: Stop on the main button, no second control scan.
    expect($('#main').textContent).toBe('actionStop');
    expect($<HTMLButtonElement>('#control-start').disabled).toBe(true);
  });

  it('shows the saved control scan once the run ends, and compares it with the episode', async () => {
    const h = await mount();
    await h.controlScans.put(CONTROL);
    h.emit({ phase: 'idle', tabId: TAB.id, episodeKey: KEY, progress: 0 });
    await flush();
    await flush();
    expect($('#control-status').textContent).toBe('controlSaved');
    expect($<HTMLButtonElement>('#control-compare').disabled).toBe(false);

    $<HTMLButtonElement>('#control-compare').click();
    await flush();
    await flush();
    const out = $('#control-result');
    expect(out.hidden).toBe(false);
    // Keys stand in for the Vietnamese text; the missed line keeps its time. The episode's lines stop at 0:11, well
    // before the end of the control span, hence the coverage warning.
    expect(out.textContent!.split('\n')).toEqual(['controlSummary', 'controlMissed', '  0:25.3 好', 'controlPartial']);
    $<HTMLButtonElement>('#control-copy').click();
    await flush();
    expect(h.copyText).toHaveBeenCalledWith(out.textContent);
  });

  it('says when there is no normal scan to compare with', async () => {
    await mount({ control: true, withEpisode: false });
    $<HTMLButtonElement>('#control-compare').click();
    await flush();
    await flush();
    expect($('#control-result').textContent).toBe('controlNoEpisode');
  });
});
