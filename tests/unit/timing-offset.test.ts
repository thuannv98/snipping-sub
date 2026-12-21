// @vitest-environment happy-dom
// Per-episode timing offset (lib/timing-offset.ts): the lookup the overlay and the dubbing make, the stored field, the
// service worker's handler, the export, and the popup buttons. Without chrome.i18n, t() returns the message key.

import { describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import { createAutoshow } from '../../lib/autoshow';
import { createEditSaver } from '../../lib/cue-edit';
import { cuesAt, prepareCues } from '../../lib/cue-lookup';
import type { JobRequest } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { createStore, episodeKey, MemoryStorage } from '../../lib/store';
import { exportableCount, serializeCues, timedCues } from '../../lib/subtitle-file';
import {
  changeEpisodeOffset,
  episodeOffsetMs,
  formatOffset,
  isEpisodeOffsetMsg,
  leadWithOffset,
  MAX_OFFSET_MS,
  nextOffsetMs,
  sanitizeOffsetMs,
  setEpisodeOffset,
  type EpisodeOffsetReply,
  type OffsetChange,
} from '../../lib/timing-offset';
import type { Cue, Episode, JobState } from '../../lib/types';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

const cue = (start: number, end: number, text = `${start}`): Cue => ({ start, end, source: text, text });

/** What the overlay draws at video time `t`: `cuesAt(cues, currentTime + lead)`, the lead folding in the offset. */
function shownAt(cues: readonly Cue[], t: number, offsetMs: number, cueLeadSeconds = 0): string[] {
  const prepared = prepareCues(cues);
  return cuesAt(prepared, t + leadWithOffset(cueLeadSeconds, { offsetMs })).map((i) => prepared[i]!.text!);
}

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567', title: 'Phim' };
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
    cues: [cue(1, 2, 'A'), cue(3, 4, 'B')],
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    ...extra,
  };
}

describe('offset values', () => {
  it('reads an absent or unusable offset as 0 and keeps whole milliseconds within the limit', () => {
    expect(episodeOffsetMs(undefined)).toBe(0);
    expect(episodeOffsetMs({})).toBe(0);
    expect(sanitizeOffsetMs(Number.NaN)).toBe(0);
    expect(sanitizeOffsetMs('500')).toBe(0);
    expect(sanitizeOffsetMs(Infinity)).toBe(0);
    expect(Object.is(sanitizeOffsetMs(-0.2), 0)).toBe(true);
    expect(sanitizeOffsetMs(299.6)).toBe(300);
    expect(sanitizeOffsetMs(1e9)).toBe(MAX_OFFSET_MS);
    expect(sanitizeOffsetMs(-1e9)).toBe(-MAX_OFFSET_MS);
  });

  it('steps and resets, clamped at the limit', () => {
    expect(nextOffsetMs(0, { deltaMs: 100 })).toBe(100);
    expect(nextOffsetMs(100, { deltaMs: -500 })).toBe(-400);
    expect(nextOffsetMs(-400, { reset: true })).toBe(0);
    expect(nextOffsetMs(MAX_OFFSET_MS - 100, { deltaMs: 500 })).toBe(MAX_OFFSET_MS);
    // Repeated 0.1 s steps never drift into fractions.
    let v = 0;
    for (let i = 0; i < 7; i++) v = nextOffsetMs(v, { deltaMs: 100 });
    expect(v).toBe(700);
  });

  it('formats for the popup with a decimal comma and a sign', () => {
    expect(formatOffset(0)).toBe('0 s');
    expect(formatOffset(300)).toBe('+0,3 s');
    expect(formatOffset(-1500)).toBe('-1,5 s');
    expect(formatOffset(250)).toBe('+0,25 s');
  });

  it('accepts only well-formed popup messages', () => {
    expect(isEpisodeOffsetMsg({ to: 'bg', type: 'episode-offset', tabId: 1, deltaMs: 100 })).toBe(true);
    expect(isEpisodeOffsetMsg({ to: 'bg', type: 'episode-offset', tabId: 1, reset: true })).toBe(true);
    expect(isEpisodeOffsetMsg({ to: 'bg', type: 'episode-offset', tabId: 1 })).toBe(false);
    expect(isEpisodeOffsetMsg({ to: 'bg', type: 'episode-offset', tabId: 1, deltaMs: Number.NaN })).toBe(false);
    expect(isEpisodeOffsetMsg({ to: 'bg', type: 'episode-offset', deltaMs: 100 })).toBe(false);
  });
});

describe('lookup with an offset', () => {
  const cues = [cue(1, 2, 'A'), cue(3, 4, 'B')];

  it('with no offset, shows each cue over [start, end)', () => {
    expect(shownAt(cues, 1, 0)).toEqual(['A']);
    expect(shownAt(cues, 2, 0)).toEqual([]);
  });

  it('a positive offset shows every cue later, start inclusive and end exclusive', () => {
    expect(shownAt(cues, 1, 500)).toEqual([]);
    expect(shownAt(cues, 1.25, 500)).toEqual([]);
    expect(shownAt(cues, 1.5, 500)).toEqual(['A']);
    expect(shownAt(cues, 2.25, 500)).toEqual(['A']);
    expect(shownAt(cues, 2.5, 500)).toEqual([]);
    expect(shownAt(cues, 3.5, 500)).toEqual(['B']);
    expect(shownAt(cues, 4.5, 500)).toEqual([]);
  });

  it('a negative offset shows every cue earlier', () => {
    expect(shownAt(cues, 0.5, -500)).toEqual(['A']);
    expect(shownAt(cues, 1.5, -500)).toEqual([]);
    expect(shownAt(cues, 2.5, -500)).toEqual(['B']);
    expect(shownAt(cues, 3.5, -500)).toEqual([]);
  });

  it('adds to the overlay lead (Settings.cueLeadSeconds)', () => {
    // Lead 0.25 s and offset +0.75 s: the cue at 1 s shows at 1.5 s.
    expect(shownAt(cues, 1.25, 750, 0.25)).toEqual([]);
    expect(shownAt(cues, 1.5, 750, 0.25)).toEqual(['A']);
    expect(leadWithOffset(0.2, undefined)).toBe(0.2);
  });

  it('keeps overlapping cues stacked, shifted together', () => {
    const overlap = [cue(1, 5, 'sign'), cue(2, 3, 'line')];
    expect(shownAt(overlap, 2.5, 0)).toEqual(['sign', 'line']);
    expect(shownAt(overlap, 3.5, 1000)).toEqual(['sign', 'line']);
    expect(shownAt(overlap, 4, 1000)).toEqual(['sign']);
    expect(shownAt(overlap, 1.5, -1000)).toEqual(['sign', 'line']);
    expect(shownAt(overlap, 0.5, -1000)).toEqual(['sign']);
  });

  it('a cue pushed before the video start shows from 0 if it still ends after it, never otherwise', () => {
    const early = [cue(0.5, 2, 'A'), cue(3, 4, 'B')];
    expect(shownAt(early, 0, -1000)).toEqual(['A']);
    expect(shownAt(early, 1, -1000)).toEqual([]);
    expect(shownAt([cue(0.5, 1, 'gone')], 0, -1000)).toEqual([]);
  });
});

describe('stored offset', () => {
  it('writes through updateEpisode, removes the field at 0 and needs no migration', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode());
    expect(episodeOffsetMs(await store.getEpisode(KEY))).toBe(0);
    expect(await setEpisodeOffset(store, KEY, { deltaMs: 500 })).toBe(500);
    expect(await setEpisodeOffset(store, KEY, { deltaMs: -100 })).toBe(400);
    const stored = (await store.getEpisode(KEY))!;
    expect(stored.offsetMs).toBe(400);
    // Cue times are untouched.
    expect(stored.cues.map((c) => [c.start, c.end])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(await setEpisodeOffset(store, KEY, { reset: true })).toBe(0);
    expect('offsetMs' in (await store.getEpisode(KEY))!).toBe(false);
  });

  it('does nothing without an episode', async () => {
    const store = createStore(new MemoryStorage());
    expect(await setEpisodeOffset(store, KEY, { deltaMs: 100 })).toBeUndefined();
    expect(await store.getEpisode(KEY)).toBeUndefined();
  });

  it('merges with a hand edit made at the same time, both kept', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode());
    const saveEdit = createEditSaver(store);
    await Promise.all([
      setEpisodeOffset(store, KEY, { deltaMs: 100 }),
      saveEdit(KEY, { start: 1, end: 2, source: 'A', text: 'sửa' }),
      setEpisodeOffset(store, KEY, { deltaMs: 100 }),
    ]);
    const stored = (await store.getEpisode(KEY))!;
    expect(stored.offsetMs).toBe(200);
    expect(stored.cues[0]).toMatchObject({ text: 'sửa', edited: true });
  });
});

describe('service worker handler', () => {
  function deps(url: string | undefined = TAB.url) {
    const refresh = vi.fn(async () => {});
    return { store: createStore(new MemoryStorage()), tabUrl: async () => url, keyOf: episodeKey, refresh };
  }

  it('stores the change for the tab episode and refreshes the overlay there', async () => {
    const d = deps();
    await d.store.putEpisode(episode());
    const reply = await changeEpisodeOffset({ to: 'bg', type: 'episode-offset', tabId: 7, deltaMs: -500 }, d);
    expect(reply).toEqual({ result: 'ok', offsetMs: -500 });
    expect(d.refresh).toHaveBeenCalledWith(7, TAB.url);
  });

  it('says why nothing was changed', async () => {
    const d = deps();
    const msg = { to: 'bg', type: 'episode-offset', tabId: 7, reset: true } as const;
    expect(await changeEpisodeOffset(msg, d)).toEqual({ result: 'no-episode' });
    expect(await changeEpisodeOffset(msg, deps(''))).toEqual({ result: 'unavailable' });
    expect(await changeEpisodeOffset(msg, deps('not a url'))).toEqual({ result: 'no-episode' });
    expect(d.refresh).not.toHaveBeenCalled();
  });
});

describe('export with an offset', () => {
  const cues = [cue(1, 2, 'A'), cue(3, 4, 'B')];

  it('adds the offset to every time', () => {
    expect(serializeCues(cues, { format: 'srt', content: 'translation', offsetMs: 1500 })).toBe(
      '1\n00:00:02,500 --> 00:00:03,500\nA\n\n2\n00:00:04,500 --> 00:00:05,500\nB\n',
    );
    expect(serializeCues(cues, { format: 'vtt', content: 'translation', offsetMs: -500 })).toBe(
      'WEBVTT\n\n00:00:00.500 --> 00:00:01.500\nA\n\n00:00:02.500 --> 00:00:03.500\nB\n',
    );
  });

  it('clamps a start pushed below 0 and leaves out a cue that would end by 0', () => {
    const out = timedCues([cue(0.5, 1, 'gone'), cue(1, 2.5, 'A'), cue(3, 4, 'B')], 'translation', 'srt', -1200);
    expect(out).toEqual([
      { startMs: 0, endMs: 1300, body: 'A' },
      { startMs: 1800, endMs: 2800, body: 'B' },
    ]);
    expect(exportableCount([cue(0.5, 1, 'gone'), cue(1, 2.5, 'A')], 'translation', -1200)).toBe(1);
    expect(exportableCount([cue(0.5, 1, 'kept')], 'translation', 1200)).toBe(1);
  });

  it('is the same as without an offset when it is 0 or absent', () => {
    const plain = serializeCues(cues, { format: 'srt', content: 'translation' });
    expect(serializeCues(cues, { format: 'srt', content: 'translation', offsetMs: 0 })).toBe(plain);
  });
});

// ---------- Mounted popup ----------

function harness(setOffset?: PopupDeps['setOffset']) {
  const storage = new MemoryStorage();
  // The service worker's store: the popup only reads through it, writes go through messages.
  const worker = createStore(storage);
  const saved: Array<[string, Blob]> = [];
  const idle: JobState = { phase: 'idle', progress: 0 };
  const deps: PopupDeps = {
    store: worker,
    writeEpisode: vi.fn(async () => ({ ok: true as const })),
    writeDub: vi.fn(async () => ({ ok: false as const })),
    activeTab: async () => TAB,
    sendJob: async (_req: JobRequest): Promise<Reply<JobState>> => ({ ok: true, data: idle }),
    onJobState: () => {},
    pickRegion: vi.fn(async () => ({ ok: true as const, region: { x: 0, y: 0.8, w: 1, h: 0.1 }, origin: 'x' })),
    requestOrigin: vi.fn(async () => true),
    readDiag: async () => undefined,
    copyText: vi.fn(async () => {}),
    openBench: vi.fn(),
    testKey: vi.fn(testKey),
    shortcut: async () => undefined,
    setDub: vi.fn(async () => ({ on: false, result: 'off' as const })),
    autoshow: createAutoshow({ permissions: new FakePermissions(), scripting: new FakeScripting(), storage }),
    saveFile: (name, blob) => void saved.push([name, blob]),
  };
  if (setOffset) deps.setOffset = setOffset;
  document.body.innerHTML = '<div id="app"></div>';
  return { deps, worker, root: document.getElementById('app')!, saved };
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('popup offset buttons', () => {
  /** A setOffset that does what the service worker does, on the popup's own store. */
  function realSetOffset(h: { worker: ReturnType<typeof createStore> }) {
    return vi.fn(async (_tabId: number, change: OffsetChange): Promise<EpisodeOffsetReply> => {
      const offsetMs = await setEpisodeOffset(h.worker, KEY, change);
      return offsetMs === undefined ? { result: 'no-episode' } : { result: 'ok', offsetMs };
    });
  }

  it('is hidden without a translated episode or without the service worker hook', async () => {
    const h = harness(vi.fn());
    await mountPopup(h.root, h.deps);
    expect($('#offset-box').hidden).toBe(true);
    const h2 = harness();
    await h2.worker.putEpisode(episode());
    await mountPopup(h2.root, h2.deps);
    expect($('#offset-box').hidden).toBe(true);
  });

  it('steps earlier and later, shows the value, resets, and exports with it', async () => {
    const h = harness();
    const setOffset = realSetOffset(h);
    h.deps.setOffset = setOffset;
    await h.worker.putEpisode(episode({ offsetMs: 100 }));
    await mountPopup(h.root, h.deps);
    expect($('#offset-box').hidden).toBe(false);
    expect($('#offset-value').textContent).toBe('+0,1 s (offsetLaterState)');
    const steps = [...document.querySelectorAll<HTMLButtonElement>('.offset-step')];
    expect(steps.map((b) => b.dataset.delta)).toEqual(['-500', '-100', '100', '500']);
    expect(steps.map((b) => b.textContent)).toEqual(['0,5 s', '0,1 s', '0,1 s', '0,5 s']);
    steps[3]!.click();
    steps[3]!.click();
    steps[1]!.click();
    await vi.waitFor(() => expect($('#offset-value').textContent).toBe('+1,0 s (offsetLaterState)'));
    expect(setOffset).toHaveBeenCalledTimes(3);
    expect(setOffset).toHaveBeenNthCalledWith(1, TAB.id, { deltaMs: 500 });
    expect((await h.deps.store.getEpisode(KEY))!.offsetMs).toBe(1000);

    $<HTMLButtonElement>('#subtitle-export').click();
    expect(await h.saved[0]![1].text()).toBe(
      '1\n00:00:02,000 --> 00:00:03,000\nA\n\n2\n00:00:04,000 --> 00:00:05,000\nB\n',
    );

    $<HTMLButtonElement>('#offset-reset').click();
    await vi.waitFor(() => expect($('#offset-value').textContent).toBe('0 s'));
    expect($<HTMLButtonElement>('#offset-reset').disabled).toBe(true);
    steps[0]!.click();
    await vi.waitFor(() => expect($('#offset-value').textContent).toBe('-0,5 s (offsetEarlierState)'));
  });

  it('says so when the change was not saved', async () => {
    const h = harness(vi.fn(async () => ({ result: 'unavailable' as const })));
    await h.worker.putEpisode(episode());
    await mountPopup(h.root, h.deps);
    document.querySelector<HTMLButtonElement>('.offset-step')!.click();
    await settle();
    await vi.waitFor(() => expect($('#offset-status').textContent).toBe('offsetFailed'));
    expect($('#offset-value').textContent).toBe('0 s');
  });
});
