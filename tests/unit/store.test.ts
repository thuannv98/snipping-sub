import { describe, expect, it } from 'vitest';
import {
  BATCH_SIZE_MAX,
  BATCH_SIZE_MIN,
  createStore,
  DEFAULT_SETTINGS,
  episodeKey,
  legacyEpisodeKey,
  MAX_EPISODES,
  MemoryStorage,
  type StorageArea,
} from '../../lib/store';
import { PRESETS } from '../../lib/llm';
import { rateFor } from '../../lib/dub-voice';
import type { Episode } from '../../lib/types';

const SECRET = 'AIzaSy-test-secret-0123456789';

function episode(key: string, scannedAt: number): Episode {
  return {
    key,
    url: `https://www.douyin.com/video/${key}`,
    site: 'https://www.douyin.com',
    scannedAt,
    videoSeconds: 180,
    scanRate: 8,
    holes: [],
    cues: [{ start: 1, end: 2.5, source: '没事吧' }],
  };
}

describe('episodeKey', () => {
  it('takes the Douyin video id from /video/<id>', () => {
    expect(episodeKey('https://www.douyin.com/video/7412345678901234567')).toBe('douyin:7412345678901234567');
  });

  it('takes the Douyin video id from modal_id', () => {
    expect(episodeKey('https://www.douyin.com/user/MS4wLjABAAAA?modal_id=7412345678901234567')).toBe(
      'douyin:7412345678901234567',
    );
    expect(episodeKey('https://www.douyin.com/jingxuan?modal_id=7412345678901234567')).toBe(
      'douyin:7412345678901234567',
    );
  });

  it('gives the same key for the same Douyin video with different tracking params', () => {
    const a = episodeKey('https://www.douyin.com/video/7412345678901234567?previous_page=app_code_link&share_id=1');
    const b = episodeKey('https://www.douyin.com/video/7412345678901234567?from=web_search#comments');
    const c = episodeKey('https://www.douyin.com/?modal_id=7412345678901234567&vid=99');
    expect(a).toBe('douyin:7412345678901234567');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('takes the YouTube id from watch?v=', () => {
    expect(episodeKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube:dQw4w9WgXcQ');
    expect(episodeKey('https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ&t=42s')).toBe('youtube:dQw4w9WgXcQ');
  });

  it('takes the YouTube id from youtu.be/<id>', () => {
    expect(episodeKey('https://youtu.be/dQw4w9WgXcQ?si=abcdef&t=10')).toBe('youtube:dQw4w9WgXcQ');
  });

  it('gives the same key for youtube.com and youtu.be links to one video', () => {
    expect(episodeKey('https://youtu.be/dQw4w9WgXcQ')).toBe(episodeKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
    expect(episodeKey('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('youtube:dQw4w9WgXcQ');
  });

  it('uses origin + path for an unknown site, dropping noise parameters and the hash', () => {
    expect(episodeKey('https://video.example.com/watch/ep-12?utm_source=x&utm_medium=y#t=30')).toBe(
      'https://video.example.com/watch/ep-12',
    );
    expect(episodeKey('https://video.example.com/watch/ep-12?ref=feed')).toBe(
      episodeKey('https://video.example.com/watch/ep-12'),
    );
  });

  it('falls back to origin + path on Douyin and YouTube pages without a video id', () => {
    expect(episodeKey('https://www.douyin.com/jingxuan?from=x')).toBe('https://www.douyin.com/jingxuan');
    expect(episodeKey('https://www.youtube.com/feed/subscriptions')).toBe('https://www.youtube.com/feed/subscriptions');
  });

  it('keeps the query on an unknown site, so two videos on one page path are two episodes', () => {
    const one = episodeKey('https://tv.example.com/play?vid=1');
    const two = episodeKey('https://tv.example.com/play?vid=2');
    expect(one).toBe('https://tv.example.com/play?vid=1');
    expect(two).not.toBe(one);
  });

  it('sorts the parameters, so their order does not matter', () => {
    const a = episodeKey('https://tv.example.com/play?vid=1&ep=3');
    expect(a).toBe('https://tv.example.com/play?ep=3&vid=1');
    expect(episodeKey('https://tv.example.com/play?ep=3&vid=1')).toBe(a);
    // Repeated names sort by value too.
    expect(episodeKey('https://x.example/p?a=2&a=1')).toBe(episodeKey('https://x.example/p?a=1&a=2'));
  });

  it('drops tracking, share, session and start-time parameters, whatever their case', () => {
    const plain = episodeKey('https://tv.example.com/play?vid=1');
    const noisy = [
      '?vid=1&utm_source=a&UTM_Campaign=b&fbclid=c&gclid=d&msclkid=e',
      '?spm_id_from=333.1&vd_source=x&share_source=copy&share_session_id=s&from=search&vid=1',
      '?vid=1&t=42&start=10&time_continue=5&si=abc&feature=share&igshid=z',
      '?sessionid=1&vid=1&ref=feed&_ga=1.2&spm=a.b',
    ];
    for (const q of noisy) expect(episodeKey('https://tv.example.com/play' + q)).toBe(plain);
    // Only noise: the key is origin + path, as before.
    expect(episodeKey('https://tv.example.com/play?utm_source=a&t=3')).toBe('https://tv.example.com/play');
  });

  it('keeps the query on Douyin pages without a video id, and the id rules ignore it', () => {
    expect(episodeKey('https://www.douyin.com/search/abc?type=video&from=x')).toBe(
      'https://www.douyin.com/search/abc?type=video',
    );
    expect(episodeKey('https://www.douyin.com/video/7412345678901234567?vid=2')).toBe('douyin:7412345678901234567');
    expect(episodeKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&index=2')).toBe('youtube:dQw4w9WgXcQ');
  });

  it('names the old rule key only for keys the old rule made differently', () => {
    expect(legacyEpisodeKey('https://tv.example.com/play?vid=1')).toBe('https://tv.example.com/play');
    expect(legacyEpisodeKey('https://tv.example.com/play')).toBeUndefined();
    expect(legacyEpisodeKey('douyin:7412345678901234567')).toBeUndefined();
    expect(legacyEpisodeKey('youtube:dQw4w9WgXcQ')).toBeUndefined();
  });

  it('does not treat look-alike hosts as Douyin', () => {
    expect(episodeKey('https://notdouyin.com/video/123')).toBe('https://notdouyin.com/video/123');
  });

  it('throws on a string that is not a URL', () => {
    expect(() => episodeKey('not a url')).toThrow(TypeError);
  });
});

describe('episodes', () => {
  it('saves, reads, lists newest first and deletes', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode('a', 1000));
    await store.putEpisode(episode('b', 3000));
    await store.putEpisode(episode('c', 2000));

    expect((await store.getEpisode('b'))?.cues[0]?.source).toBe('没事吧');
    expect(await store.getEpisode('missing')).toBeUndefined();
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['b', 'c', 'a']);

    await store.deleteEpisode('c');
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['b', 'a']);
  });

  it('overwrites an episode saved again under the same key', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode('a', 1000));
    await store.putEpisode({ ...episode('a', 1000), cues: [] });
    expect(await store.listEpisodes()).toHaveLength(1);
    expect((await store.getEpisode('a'))?.cues).toEqual([]);
  });

  it(`keeps at most MAX_EPISODES (${MAX_EPISODES}), evicting the oldest by scannedAt`, async () => {
    const store = createStore(new MemoryStorage());
    // Saved in shuffled order so eviction cannot rely on insertion order.
    const times = Array.from({ length: MAX_EPISODES }, (_, i) => (i * 37) % MAX_EPISODES);
    for (const t of times) await store.putEpisode(episode(`ep${t}`, 10_000 + t));
    expect(await store.listEpisodes()).toHaveLength(MAX_EPISODES);

    await store.putEpisode(episode('new1', 20_000));
    await store.putEpisode(episode('new2', 20_001));

    const keys = (await store.listEpisodes()).map((e) => e.key);
    expect(keys).toHaveLength(MAX_EPISODES);
    expect(keys.slice(0, 2)).toEqual(['new2', 'new1']);
    expect(keys).not.toContain('ep0');
    expect(keys).not.toContain('ep1');
    expect(keys).toContain('ep2');
    expect(await store.getEpisode('ep0')).toBeUndefined();
  });

  it('never evicts the episode just saved, even if it is the oldest', async () => {
    const store = createStore(new MemoryStorage(), 2);
    await store.putEpisode(episode('a', 2000));
    await store.putEpisode(episode('b', 3000));
    await store.putEpisode(episode('old', 1000));
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['b', 'old']);
  });

  it('stores one storage item per episode', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    await store.putEpisode(episode('a', 1));
    await store.putEpisode(episode('b', 2));
    expect([...mem.data.keys()].sort()).toEqual(['episode:a', 'episode:b']);
  });
});

/** MemoryStorage that counts full reads (`get(null)`). */
class CountingStorage extends MemoryStorage {
  fullReads = 0;
  override async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (keys === null) this.fullReads++;
    return super.get(keys);
  }
}

function webEpisode(url: string, key: string, scannedAt = 1000): Episode {
  return { ...episode(key, scannedAt), url, site: new URL(url).origin };
}

describe('episodes saved under the old origin + path key', () => {
  const PAGE = 'https://tv.example.com/play';
  const VID1 = `${PAGE}?vid=1`;
  const VID2 = `${PAGE}?vid=2`;

  it('are found again from the video they were scanned on, under the new key', async () => {
    const mem = new MemoryStorage();
    // What an earlier version saved: the key without the query, the full URL in `url`.
    await mem.set({ [`episode:${PAGE}`]: webEpisode(`${VID1}&utm_source=x`, PAGE) });
    const store = createStore(mem);
    const ep = await store.getEpisode(episodeKey(VID1));
    expect(ep?.key).toBe(episodeKey(VID1));
    expect(ep?.cues[0]?.source).toBe('没事吧');
  });

  it('are never shown on another video of the same page path', async () => {
    const mem = new MemoryStorage();
    await mem.set({ [`episode:${PAGE}`]: webEpisode(VID1, PAGE) });
    expect(await createStore(mem).getEpisode(episodeKey(VID2))).toBeUndefined();
  });

  it('are not shown on any video when the URL they were scanned on does not say which (ambiguous)', async () => {
    const mem = new MemoryStorage();
    await mem.set({ [`episode:${PAGE}`]: webEpisode(`${PAGE}?utm_source=x`, PAGE) });
    const store = createStore(mem);
    expect(await store.getEpisode(episodeKey(VID1))).toBeUndefined();
    // Still there for the bare page, and in the list, where the user can delete it.
    expect((await store.getEpisode(PAGE))?.key).toBe(PAGE);
    expect(await store.listEpisodes()).toHaveLength(1);
  });

  it('move to the new key on their first write, leaving no copy behind', async () => {
    const mem = new MemoryStorage();
    await mem.set({ [`episode:${PAGE}`]: webEpisode(VID1, PAGE) });
    const store = createStore(mem);
    const key = episodeKey(VID1);
    await store.updateEpisode(
      key,
      (e) => e && { ...e, cues: [{ ...e.cues[0]!, text: 'Không sao chứ', edited: true }] },
    );
    expect([...mem.data.keys()]).toEqual([`episode:${key}`]);
    expect((await store.getEpisode(key))?.cues[0]?.text).toBe('Không sao chứ');
  });

  it('prefer an episode already saved under the new key', async () => {
    const mem = new MemoryStorage();
    const key = episodeKey(VID1);
    await mem.set({ [`episode:${PAGE}`]: webEpisode(VID1, PAGE, 1000) });
    await mem.set({ [`episode:${key}`]: webEpisode(VID1, key, 2000) });
    expect((await createStore(mem).getEpisode(key))?.scannedAt).toBe(2000);
  });
});

describe('updateEpisode', () => {
  it('writes, leaves alone (undefined) or deletes (null), and returns what is stored', async () => {
    const store = createStore(new MemoryStorage());
    expect(await store.updateEpisode('a', () => episode('a', 1))).toMatchObject({ key: 'a', scannedAt: 1 });
    expect(await store.updateEpisode('a', () => undefined)).toMatchObject({ key: 'a' });
    expect(await store.updateEpisode('a', () => null)).toBeUndefined();
    expect(await store.getEpisode('a')).toBeUndefined();
  });

  it('runs changes one after another, each on what the one before stored', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode({ ...episode('a', 1), cues: [] });
    const add = (n: number) =>
      store.updateEpisode('a', (e) => e && { ...e, cues: [...e.cues, { start: n, end: n + 1, source: String(n) }] });
    await Promise.all([add(1), add(2), add(3), store.putEpisode(episode('b', 2)), add(4)]);
    expect((await store.getEpisode('a'))!.cues.map((c) => c.source)).toEqual(['1', '2', '3', '4']);
  });

  it('reads again inside the queue, so a write made through another store (the popup) is seen', async () => {
    const mem = new MemoryStorage();
    const worker = createStore(mem);
    const popup = createStore(mem);
    await worker.putEpisode(episode('a', 1));
    await popup.putEpisode({ ...episode('a', 5), cues: [] });
    const seen = await worker.updateEpisode('a', (e) => e);
    expect(seen?.scannedAt).toBe(5);
  });
});

describe('episode pruning', () => {
  it('reads the whole storage only when a write creates an episode, not on every save', async () => {
    const mem = new CountingStorage();
    const store = createStore(mem);
    await store.putEpisode(episode('a', 1));
    expect(mem.fullReads).toBe(1);
    for (let i = 0; i < 5; i++) await store.updateEpisode('a', (e) => e && { ...e, videoSeconds: i });
    await store.putEpisode(episode('a', 1));
    expect(mem.fullReads).toBe(1);
    await store.putEpisode(episode('b', 2));
    expect(mem.fullReads).toBe(2);
  });

  it('counts imported episodes and episodes with a retranslation draft like any other', async () => {
    const store = createStore(new MemoryStorage(), 3);
    await store.putEpisode({
      ...episode('draft', 1),
      retranslation: { cues: [{ start: 1, end: 2.5, source: '没事吧', text: 'x' }] },
    });
    await store.putEpisode({
      ...episode('imported', 2),
      translation: { provider: 'import', model: '', at: 2, complete: true },
    });
    await store.putEpisode(episode('c', 3));
    await store.putEpisode(episode('d', 4));
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['d', 'c', 'imported']);
  });

  it('evicts the least recently written: an old episode being translated now stays', async () => {
    const store = createStore(new MemoryStorage(), 2);
    await store.putEpisode(episode('old', 1));
    await store.putEpisode(episode('mid', 2));
    // A translation batch saved now for the episode scanned first.
    await store.updateEpisode(
      'old',
      (e) => e && { ...e, translation: { provider: 'gemini', model: 'm', at: 9, complete: false } },
    );
    await store.putEpisode(episode('new', 3));
    expect((await store.listEpisodes()).map((e) => e.key).sort()).toEqual(['new', 'old']);
  });

  it('does not evict when an episode only moves from its old key', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem, 2);
    await store.putEpisode(episode('a', 1));
    await mem.set({
      'episode:https://tv.example.com/play': webEpisode(
        'https://tv.example.com/play?vid=1',
        'https://tv.example.com/play',
        2,
      ),
    });
    await store.updateEpisode(episodeKey('https://tv.example.com/play?vid=1'), (e) => e);
    expect((await store.listEpisodes()).map((e) => e.key).sort()).toEqual(['a', 'https://tv.example.com/play?vid=1']);
  });
});

describe('regions', () => {
  it('stores one region per origin, looked up from any page URL on that origin', async () => {
    const store = createStore(new MemoryStorage());
    const region = { x: 0.1, y: 0.8, w: 0.8, h: 0.1 };
    await store.putRegion('https://www.douyin.com/video/123?x=1', region);
    expect(await store.getRegion('https://www.douyin.com/jingxuan?modal_id=456')).toEqual(region);
    expect(await store.getRegion('https://www.douyin.com')).toEqual(region);
    expect(await store.getRegion('https://www.youtube.com/watch?v=abc')).toBeUndefined();
  });

  it('rejects a region outside the video box', async () => {
    const store = createStore(new MemoryStorage());
    await expect(store.putRegion('https://a.example', { x: 0.5, y: 0.5, w: 0.6, h: 0.1 })).rejects.toThrow(RangeError);
    await expect(store.putRegion('https://a.example', { x: 0, y: 0, w: 0, h: 0.1 })).rejects.toThrow(RangeError);
  });
});

describe('settings', () => {
  it('returns the defaults when nothing is stored', async () => {
    const store = createStore(new MemoryStorage());
    expect(await store.getSettings()).toEqual({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      scanRate: 8,
      sourceLang: 'zh-Hans',
      targetLang: 'vi',
      cueLeadSeconds: 0.2,
    });
    expect(await store.getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('merges a patch into the stored settings', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ scanRate: 4 });
    await store.putSettings({ provider: 'openai-compatible', model: 'gpt-x', baseUrl: 'https://llm.example/v1' });
    expect(await store.getSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      scanRate: 4,
      provider: 'openai-compatible',
      model: 'gpt-x',
      baseUrl: 'https://llm.example/v1',
    });
    await store.putSettings({ baseUrl: undefined });
    expect((await store.getSettings()).baseUrl).toBeUndefined();
  });

  it('ignores invalid and unknown stored fields', async () => {
    const mem = new MemoryStorage();
    await mem.set({ 'settings.v1': { scanRate: 16, provider: 'nope', model: '', cueLeadSeconds: 'x', extra: 1 } });
    expect(await createStore(mem).getSettings()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('default model change (C-07)', () => {
  // What M2 left in storage: putSettings always wrote the whole Settings, model included.
  const legacy = (over: Record<string, unknown> = {}) => ({
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    scanRate: 4,
    sourceLang: 'zh-Hans',
    targetLang: 'vi',
    cueLeadSeconds: 0.2,
    ...over,
  });

  it('moves a user who never picked a model to the new default and keeps their other settings', async () => {
    const mem = new MemoryStorage();
    await mem.set({ 'settings.v1': legacy() });
    const store = createStore(mem);
    expect(await store.getSettings()).toEqual({ ...DEFAULT_SETTINGS, scanRate: 4, model: 'gemini-3.5-flash-lite' });
    // The next unrelated save writes the new default down, still as "never chose".
    await store.putSettings({ cueLeadSeconds: 0.3 });
    expect(JSON.parse(mem.data.get('settings.v1')!).model).toBe('gemini-3.5-flash-lite');
    expect(await mem.get('settings.modelChosen')).toEqual({ 'settings.modelChosen': false });
  });

  it('keeps a model the user picked before the change', async () => {
    for (const model of ['claude-haiku-5-5', 'gemini-2.9-pro']) {
      const provider = model.startsWith('claude') ? 'anthropic' : 'gemini';
      const mem = new MemoryStorage();
      await mem.set({ 'settings.v1': legacy({ provider, model }) });
      expect((await createStore(mem).getSettings()).model).toBe(model);
    }
  });

  it('keeps the old default once the user picks it themselves', async () => {
    const mem = new MemoryStorage();
    await mem.set({ 'settings.v1': legacy() });
    const store = createStore(mem);
    await store.putSettings({ model: 'gemini-3.1-flash-lite' });
    await store.putSettings({ scanRate: 8 });
    expect((await store.getSettings()).model).toBe('gemini-3.1-flash-lite');
    expect((await createStore(mem).getSettings()).model).toBe('gemini-3.1-flash-lite');
  });

  it('does not count a provider switch as picking a model', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ model: 'claude-haiku-5-5', provider: 'anthropic' });
    // The popup sends the provider together with its first preset; an old build sent the old default here.
    await store.putSettings({ provider: 'gemini', model: 'gemini-3.1-flash-lite' });
    expect((await store.getSettings()).model).toBe('gemini-3.5-flash-lite');
  });

  it('starts a fresh install on the new default', async () => {
    expect(DEFAULT_SETTINGS.model).toBe('gemini-3.5-flash-lite');
    expect((await createStore(new MemoryStorage()).getSettings()).model).toBe('gemini-3.5-flash-lite');
    // Picking the Gemini provider in the popup takes its first preset: that must be the default.
    expect(PRESETS.find((p) => p.provider === 'gemini')?.model).toBe(DEFAULT_SETTINGS.model);
  });
});

describe('batch size (advanced)', () => {
  it('is undefined (the default) until set, then rounded and clamped, and removable', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    expect(await store.getBatchSize()).toBeUndefined();
    expect(await store.putBatchSize(60.4)).toBe(60);
    expect(await store.getBatchSize()).toBe(60);
    expect(await store.putBatchSize(1)).toBe(BATCH_SIZE_MIN);
    expect(await store.putBatchSize(5000)).toBe(BATCH_SIZE_MAX);
    expect(await store.putBatchSize(Number.NaN)).toBeUndefined();
    expect(await store.getBatchSize()).toBeUndefined();
    await store.putBatchSize(100);
    expect(await store.putBatchSize(undefined)).toBeUndefined();
    expect(await store.getBatchSize()).toBeUndefined();
  });

  it('stays out of Settings', async () => {
    const store = createStore(new MemoryStorage());
    await store.putBatchSize(60);
    expect(await store.getSettings()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('character table toggle (B-05, advanced)', () => {
  it('is off until turned on, stored apart from Settings', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    expect(await store.getCastEnabled()).toBe(false);
    await store.putCastEnabled(true);
    expect(await store.getCastEnabled()).toBe(true);
    expect(await mem.get('translate.cast')).toEqual({ 'translate.cast': true });
    expect(await store.getSettings()).toEqual(DEFAULT_SETTINGS);
    await store.putCastEnabled(false);
    expect(await store.getCastEnabled()).toBe(false);
    expect(await mem.get('translate.cast')).toEqual({});
  });
});

describe('OCR backend choice ("Đọc chữ bằng", advanced)', () => {
  it('is automatic until CPU only is chosen, stored apart from Settings', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    expect(await store.getOcrBackend()).toBe('auto');
    await store.putOcrBackend('wasm');
    expect(await store.getOcrBackend()).toBe('wasm');
    expect(await mem.get('ocr.backend')).toEqual({ 'ocr.backend': 'wasm' });
    expect(await store.getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('picking automatic again forgets the remembered WebGPU failure', async () => {
    const mem = new MemoryStorage();
    const failure = { during: 'scan', reason: 'device lost', version: '0.5.0', at: 1 };
    await mem.set({ 'ocr.backend': 'wasm', 'ocr.gpuFailure': failure });
    const store = createStore(mem);
    expect(await store.getGpuFailure()).toEqual(failure);
    await store.putOcrBackend('wasm');
    expect(await store.getGpuFailure()).toEqual(failure);
    await store.putOcrBackend('auto');
    expect(await store.getOcrBackend()).toBe('auto');
    expect(await store.getGpuFailure()).toBeUndefined();
    expect(await mem.get(['ocr.backend', 'ocr.gpuFailure'])).toEqual({});
  });
});

describe('dubbing options (B-11)', () => {
  it('defaults to off at 0.25 and base speed 1.65, merges patches and clamps the duck factor and speed', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    expect(await store.getDubOptions()).toEqual({ on: false, duck: 0.25, rate: 1.65 });
    expect(await store.putDubOptions({ on: true })).toEqual({ on: true, duck: 0.25, rate: 1.65 });
    expect(await store.putDubOptions({ duck: 1.7 })).toEqual({ on: true, duck: 1, rate: 1.65 });
    expect(await store.putDubOptions({ duck: -1 })).toEqual({ on: true, duck: 0, rate: 1.65 });
    expect(await store.putDubOptions({ rate: 1.45 })).toEqual({ on: true, duck: 0, rate: 1.45 });
    expect(await store.putDubOptions({ rate: 5 })).toEqual({ on: true, duck: 0, rate: 2 });
    expect(await store.putDubOptions({ rate: 0.1 })).toEqual({ on: true, duck: 0, rate: 0.8 });
    await storage.set({ 'dub.v1': { on: 'yes', duck: 'loud', rate: 'fast' } });
    expect(await store.getDubOptions()).toEqual({ on: false, duck: 0.25, rate: 1.65 });
  });

  it('reads options stored before the base speed existed with the default speed', async () => {
    const storage = new MemoryStorage();
    await storage.set({ 'dub.v1': { on: true, duck: 0.4 } });
    expect(await createStore(storage).getDubOptions()).toEqual({ on: true, duck: 0.4, rate: 1.65 });
  });
});

describe('dubbing voice (C-06)', () => {
  const HOAIMY = 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)';

  it('keeps the chosen voice and the per-voice speeds across a reload of the settings', async () => {
    const storage = new MemoryStorage();
    const before = createStore(storage);
    await before.putDubOptions({ on: true, voice: HOAIMY });
    await before.putDubRate(1.25, HOAIMY);
    await before.putDubRate(1.7, 'Linh');
    // A new store on the same storage: what the popup, the worker or a new session reads.
    const after = await createStore(storage).getDubOptions();
    expect(after).toEqual({ on: true, duck: 0.25, rate: 1.65, voice: HOAIMY, rates: { [HOAIMY]: 1.25, Linh: 1.7 } });
    expect(rateFor(after, HOAIMY)).toBe(1.25);
    expect(rateFor(after, 'Microsoft An - Vietnamese (Vietnam)')).toBe(1.65);
  });

  it('clears the choice, clamps per-voice speeds, and sets the fallback speed without a voice name', async () => {
    const store = createStore(new MemoryStorage());
    await store.putDubOptions({ voice: HOAIMY, voiceMissingTold: HOAIMY });
    expect(await store.putDubRate(9, HOAIMY)).toMatchObject({ rate: 1.65, rates: { [HOAIMY]: 2 } });
    expect(await store.putDubRate(1.1)).toMatchObject({ rate: 1.1, rates: { [HOAIMY]: 2 } });
    const cleared = await store.putDubOptions({ voice: undefined, voiceMissingTold: undefined });
    expect(cleared).toEqual({ on: false, duck: 0.25, rate: 1.1, rates: { [HOAIMY]: 2 } });
    expect(await store.putDubOptions({ voice: '' })).not.toHaveProperty('voice');
  });

  it('options stored before C-06 keep their speed for every voice (no migration needed)', async () => {
    const storage = new MemoryStorage();
    await storage.set({ 'dub.v1': { on: true, duck: 0.3, rate: 1.4 } });
    const opts = await createStore(storage).getDubOptions();
    expect(opts).toEqual({ on: true, duck: 0.3, rate: 1.4 });
    expect(rateFor(opts, 'Linh')).toBe(1.4);
    expect(rateFor(opts, HOAIMY)).toBe(1.4);
  });

  it('drops bad stored voice fields', async () => {
    const storage = new MemoryStorage();
    await storage.set({ 'dub.v1': { on: true, voice: 3, rates: { a: 'x' }, voiceMissingTold: '' } });
    expect(await createStore(storage).getDubOptions()).toEqual({ on: true, duck: 0.25, rate: 1.65 });
  });
});

describe('API keys', () => {
  it('stores keys per provider, trimmed, and removes a key set to empty', async () => {
    const store = createStore(new MemoryStorage());
    expect(await store.getKey('gemini')).toBeUndefined();
    await store.putKey('gemini', `  ${SECRET}\n`);
    await store.putKey('anthropic', 'sk-ant-other');
    expect(await store.getKey('gemini')).toBe(SECRET);
    expect(await store.getKey('anthropic')).toBe('sk-ant-other');
    await store.putKey('gemini', '');
    expect(await store.getKey('gemini')).toBeUndefined();
  });

  it('keeps keys out of getSettings and listEpisodes', async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    await store.putKey('gemini', SECRET);
    // A careless caller spreading a form object into settings must not get the key stored there.
    await store.putSettings({ model: 'gemini-3.5-flash-lite', apiKey: SECRET } as any);
    await store.putEpisode(episode('a', 1));
    await store.putRegion('https://www.douyin.com', { x: 0, y: 0.8, w: 1, h: 0.1 });

    const settings = await store.getSettings();
    const episodes = await store.listEpisodes();
    expect(settings.model).toBe('gemini-3.5-flash-lite');
    expect(JSON.stringify(settings)).not.toContain(SECRET);
    expect(JSON.stringify(episodes)).not.toContain(SECRET);
    expect(mem.data.get('settings.v1')).not.toContain(SECRET);

    // The key lives in exactly one storage item of its own.
    const holding = [...mem.data].filter(([, v]) => v.includes(SECRET)).map(([k]) => k);
    expect(holding).toEqual(['apiKey:gemini']);
  });

  it('does not leak the key in errors when storage fails', async () => {
    const leaky: StorageArea = {
      get: async () => ({}),
      remove: async () => {},
      set: async (items) => {
        throw new Error(`write failed for ${JSON.stringify(items)}`);
      },
    };
    const err = await createStore(leaky)
      .putKey('gemini', SECRET)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(SECRET);
  });

  it('rejects an unknown provider without echoing the key', async () => {
    const store = createStore(new MemoryStorage());
    const err = await store.putKey('openai' as any, SECRET).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Unknown provider/);
    expect((err as Error).message).not.toContain(SECRET);
  });
});

describe('API key bound to the server it was saved for (rule 1)', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const GROQ_KEY = 'gsk-groq-secret-0123456789';

  it('keeps plain OpenAI working with no base URL typed', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ provider: 'openai-compatible', model: 'gpt-x' });
    await store.putKey('openai-compatible', SECRET);
    expect(await store.getKey('openai-compatible')).toBe(SECRET);
    expect(await store.keyState('openai-compatible')).toEqual({
      status: 'ok',
      savedFor: 'https://api.openai.com',
      target: 'https://api.openai.com',
    });
  });

  it('refuses a key once the base URL points at another origin, and says which', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    await store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await store.putKey('openai-compatible', GROQ_KEY);
    expect(await store.getKey('openai-compatible')).toBe(GROQ_KEY);
    // Another path on the same origin is the same server.
    expect(await store.getKey('openai-compatible', 'https://api.groq.com/other/v1')).toBe(GROQ_KEY);

    await store.putSettings({ baseUrl: undefined });
    expect(await store.getKey('openai-compatible')).toBe(undefined);
    const state = await store.keyState('openai-compatible');
    expect(state).toEqual({
      status: 'other-server',
      savedFor: 'https://api.groq.com',
      target: 'https://api.openai.com',
    });
    expect(JSON.stringify(state)).not.toContain(GROQ_KEY);
    expect(await store.getKey('openai-compatible', 'https://evil.example/v1')).toBe(undefined);
    expect(await store.getKey('openai-compatible', 'not a url')).toBe(undefined);
  });

  it('switching to Gemini and back keeps the base URL and model, so the key still goes to Groq', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ provider: 'openai-compatible', model: 'llama-3.3-70b', baseUrl: GROQ });
    await store.putKey('openai-compatible', GROQ_KEY);

    const gemini = await store.switchProvider('gemini');
    expect(gemini).toMatchObject({ provider: 'gemini', model: PRESETS[0]!.model });
    expect(gemini.baseUrl).toBe(undefined);

    const back = await store.switchProvider('openai-compatible');
    expect(back).toMatchObject({ provider: 'openai-compatible', model: 'llama-3.3-70b', baseUrl: GROQ });
    expect(await store.getKey('openai-compatible')).toBe(GROQ_KEY);
    expect(await store.keyState('openai-compatible')).toMatchObject({ status: 'ok', target: 'https://api.groq.com' });
  });

  it('remembers a model the user chose per provider', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ model: 'gemini-3.1-flash-lite' }); // chosen by the user
    await store.switchProvider('anthropic');
    expect((await store.getSettings()).model).toBe('claude-haiku-5-5');
    const back = await store.switchProvider('gemini');
    // A chosen past default stays: it was the user's pick, not the old default.
    expect(back.model).toBe('gemini-3.1-flash-lite');
  });

  it('switching to the active provider changes nothing', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ provider: 'openai-compatible', model: 'm', baseUrl: GROQ });
    expect(await store.switchProvider('openai-compatible')).toMatchObject({ model: 'm', baseUrl: GROQ });
  });

  it('a key saved for another provider binds to where that provider would send it', async () => {
    const store = createStore(new MemoryStorage());
    await store.putSettings({ provider: 'openai-compatible', model: 'm', baseUrl: GROQ });
    await store.putKey('gemini', SECRET);
    expect(await store.keyState('gemini')).toMatchObject({
      status: 'ok',
      savedFor: 'https://generativelanguage.googleapis.com',
    });
    // An explicit base URL wins (the bench).
    await store.putKey('anthropic', 'sk-ant-x', 'https://proxy.example/v1');
    expect(await store.getKey('anthropic')).toBe(undefined);
    expect(await store.getKey('anthropic', 'https://proxy.example/v1')).toBe('sk-ant-x');
  });

  it('clearing a key removes its binding too', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    await store.putKey('gemini', SECRET);
    await store.putKey('gemini', '');
    expect([...storage.data.keys()].filter((k) => k.startsWith('apiKey'))).toEqual([]);
    expect(await store.keyState('gemini')).toMatchObject({ status: 'none' });
  });

  describe('migration of keys saved before the binding existed', () => {
    async function legacy(settings: Record<string, unknown>, keys: Record<string, string>): Promise<MemoryStorage> {
      const storage = new MemoryStorage();
      const items: Record<string, unknown> = { 'settings.v1': settings };
      for (const [p, k] of Object.entries(keys)) items[`apiKey:${p}`] = k;
      await storage.set(items);
      return storage;
    }

    it('binds an OpenAI-compatible key to the stored base URL', async () => {
      const storage = await legacy(
        { provider: 'openai-compatible', model: 'llama', baseUrl: GROQ },
        {
          'openai-compatible': GROQ_KEY,
        },
      );
      const store = createStore(storage);
      expect(await store.getKey('openai-compatible')).toBe(GROQ_KEY);
      expect(JSON.parse(storage.data.get('apiKeyOrigin:openai-compatible')!)).toBe('https://api.groq.com');
    });

    it('binds an OpenAI-compatible key to api.openai.com when no base URL is stored', async () => {
      const storage = await legacy(
        { provider: 'gemini', model: DEFAULT_SETTINGS.model },
        { 'openai-compatible': 'sk-o' },
      );
      const store = createStore(storage);
      await store.switchProvider('openai-compatible');
      expect(await store.getKey('openai-compatible')).toBe('sk-o');
      expect(JSON.parse(storage.data.get('apiKeyOrigin:openai-compatible')!)).toBe('https://api.openai.com');
    });

    it('binds Gemini and Anthropic keys to their own servers', async () => {
      const storage = await legacy({ provider: 'gemini' }, { gemini: SECRET, anthropic: 'sk-ant' });
      const store = createStore(storage);
      expect(await store.getKey('gemini')).toBe(SECRET);
      expect(await store.getKey('anthropic')).toBe('sk-ant');
    });

    it('binds before a settings change, so a new base URL never inherits the old key', async () => {
      const storage = await legacy(
        { provider: 'openai-compatible', model: 'llama', baseUrl: GROQ },
        {
          'openai-compatible': GROQ_KEY,
        },
      );
      const store = createStore(storage);
      // The first thing after the update is the user typing another server.
      await store.putSettings({ baseUrl: 'https://other.example/v1' });
      expect(await store.getKey('openai-compatible')).toBe(undefined);
      expect(await store.keyState('openai-compatible')).toMatchObject({
        status: 'other-server',
        savedFor: 'https://api.groq.com',
      });
    });

    it('refuses a key whose stored base URL does not parse', async () => {
      const storage = await legacy(
        { provider: 'openai-compatible', model: 'm', baseUrl: 'nonsense' },
        {
          'openai-compatible': 'sk-x',
        },
      );
      expect(await createStore(storage).getKey('openai-compatible')).toBe(undefined);
    });
  });
});
