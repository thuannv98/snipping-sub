// @vitest-environment happy-dom
// The saved video list names each video by its page title (Episode.title), with the readable address under it; the
// row's delete button is named after the title. t() is mocked to show its substitutions, so the label is checked.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/i18n', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/i18n')>();
  return { ...real, t: (key: string, ...subs: string[]) => (subs.length ? `${key}(${subs.join('|')})` : key) };
});

import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createAutoshow } from '../../lib/autoshow';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { createStore, MemoryStorage } from '../../lib/store';
import type { Episode, JobState } from '../../lib/types';
import { dubWriter, workerWriter } from '../support/episode-writer';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

function ep(id: string, title?: string): Episode {
  return {
    key: `douyin:${id}`,
    url: `https://www.douyin.com/video/${id}`,
    site: 'https://www.douyin.com',
    ...(title ? { title } : {}),
    scannedAt: Number(id),
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: [{ start: 1, end: 2, source: '你好', text: 'Xin chào' }],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
  };
}

describe('saved video list', () => {
  it('shows the title with the address under it, and names the delete button after it', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    await store.putEpisode(ep('1'));
    await store.putEpisode(ep('2', 'Tiên Nghịch tập 5'));
    const idle: JobState = { phase: 'idle', progress: 0 };
    const permissions = new FakePermissions();
    const deps: PopupDeps = {
      store,
      writeEpisode: workerWriter(store),
      writeDub: dubWriter(store),
      activeTab: async () => ({ id: 7, url: 'https://www.douyin.com/video/9' }),
      sendJob: async (): Promise<Reply<JobState>> => ({ ok: true, data: idle }),
      onJobState: () => {},
      pickRegion: vi.fn(async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' })),
      requestOrigin: vi.fn(async () => true),
      readDiag: async () => '',
      copyText: vi.fn(async () => {}),
      openBench: vi.fn(),
      testKey: vi.fn(testKey),
      shortcut: async () => '',
      setDub: vi.fn(async () => ({ on: false, result: 'off' as const })),
      autoshow: createAutoshow({ permissions, scripting: new FakeScripting(), storage }),
    };
    document.body.innerHTML = '<div id="app"></div>';
    await mountPopup(document.getElementById('app')!, deps);
    await new Promise((r) => setTimeout(r, 0));

    const titled = document.querySelector('#episodes .delete[data-key="douyin:2"]')!.closest('li')!;
    expect(titled.querySelector('.ep-key')!.textContent).toBe('Tiên Nghịch tập 5');
    expect(titled.querySelector('.ep-address')!.textContent).toBe('douyin.com/video/2');
    expect(titled.querySelector('.delete')!.getAttribute('aria-label')).toBe('episodeDeleteLabel(Tiên Nghịch tập 5)');

    // Saved before titles were kept: the address, alone, as before.
    const plain = document.querySelector('#episodes .delete[data-key="douyin:1"]')!.closest('li')!;
    expect(plain.querySelector('.ep-key')!.textContent).toBe('douyin.com/video/1');
    expect(plain.querySelector('.ep-address')).toBeNull();
    expect(plain.querySelector('.delete')!.getAttribute('aria-label')).toBe('episodeDeleteLabel(douyin.com/video/1)');
  });
});
