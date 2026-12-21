// storage.local is capped at 10 MB (no `unlimitedStorage`). An episode write that hits the cap evicts the least
// recently written other episodes until it fits, else fails with StorageFullError; the job turns that into
// `storage-full` and keeps a finished scan (session storage, else memory) for the next start.

import { describe, expect, it } from 'vitest';
import { applyEpisodeWrite } from '../../lib/episode-write';
import { createJob, type JobDeps } from '../../lib/job';
import type { JobStatus } from '../../lib/job-protocol';
import {
  createStore,
  isQuotaError,
  itemBytes,
  MemoryStorage,
  QUOTA_RETRIES,
  StorageFullError,
  type StoreOptions,
} from '../../lib/store';
import type { Cue, Episode } from '../../lib/types';

/** A MemoryStorage that refuses a set taking the total (key + JSON value, UTF-8) past `quota`, as Chrome does. */
class QuotaStorage extends MemoryStorage {
  sets = 0;
  constructor(public quota: number) {
    super();
  }
  used(): number {
    let n = 0;
    for (const [k, v] of this.data) n += new TextEncoder().encode(k + v).length;
    return n;
  }
  override async set(items: Record<string, unknown>): Promise<void> {
    this.sets++;
    let after = this.used();
    for (const [k, v] of Object.entries(items)) {
      const old = this.data.get(k);
      if (old !== undefined) after -= new TextEncoder().encode(k + old).length;
      after += itemBytes(k, v);
    }
    if (after > this.quota) throw new Error('Resource::kQuotaBytes quota exceeded (QUOTA_BYTES)');
    return super.set(items);
  }
}

function cues(n: number, text = '字'.repeat(20)): Cue[] {
  return Array.from({ length: n }, (_, i) => ({ start: i, end: i + 0.9, source: text }));
}

function ep(key: string, at: number, n = 20): Episode {
  return {
    key,
    url: `https://example.com/v/${key}`,
    site: 'https://example.com',
    scannedAt: at,
    videoSeconds: 60,
    scanRate: 8,
    holes: [],
    cues: cues(n),
  };
}

function bytesOf(e: Episode): number {
  return itemBytes('episode:' + e.key, e);
}

function storeOn(mem: QuotaStorage, opts: StoreOptions = {}) {
  return createStore(mem, opts);
}

describe('isQuotaError', () => {
  it('knows the Chrome quota messages and nothing else', () => {
    expect(isQuotaError(new Error('QUOTA_BYTES quota exceeded'))).toBe(true);
    expect(isQuotaError(new Error('Resource::kQuotaBytesPerItem quota exceeded'))).toBe(true);
    expect(isQuotaError(new Error('Extension context invalidated.'))).toBe(false);
  });
});

describe('episode writes at the storage quota', () => {
  it('evicts the least recently written other episodes until the new one fits', async () => {
    const size = bytesOf(ep('a', 1));
    const mem = new QuotaStorage(size * 3 + 50);
    const evicted: string[][] = [];
    const store = storeOn(mem, { onQuotaEvict: (k) => evicted.push(k) });
    await store.putEpisode(ep('a', 1));
    await store.putEpisode(ep('b', 3));
    await store.putEpisode(ep('c', 2));
    await store.putEpisode(ep('d', 4));
    const keys = (await store.listEpisodes()).map((e) => e.key).sort();
    expect(keys).toEqual(['b', 'c', 'd']);
    expect(evicted).toEqual([['a']]);
    // And again: c is now the least recently written.
    await store.putEpisode(ep('e', 5));
    expect((await store.listEpisodes()).map((e) => e.key).sort()).toEqual(['b', 'd', 'e']);
  });

  it('frees at least as many bytes as the new item in one round', async () => {
    const small = bytesOf(ep('a', 1, 5));
    const mem = new QuotaStorage(small * 6);
    const store = storeOn(mem);
    for (let i = 0; i < 6; i++) await store.putEpisode(ep(`s${i}`, i, 5));
    const before = mem.sets;
    await store.putEpisode(ep('big', 10, 15)); // about three small ones
    expect(mem.sets - before).toBe(2); // one refusal, one success after a single round
    expect(await store.getEpisode('big')).toBeDefined();
    expect(await store.getEpisode('s0')).toBeUndefined();
  });

  it('never evicts the episode a running job uses, nor the one being written', async () => {
    const size = bytesOf(ep('a', 1));
    const mem = new QuotaStorage(size * 2 + 50);
    const store = storeOn(mem, { inUse: () => ['a'] });
    await store.putEpisode(ep('a', 1));
    await store.putEpisode(ep('b', 2));
    await store.putEpisode(ep('c', 3));
    expect((await store.listEpisodes()).map((e) => e.key).sort()).toEqual(['a', 'c']);
  });

  it('throws StorageFullError when nothing else may go, and keeps what was stored', async () => {
    const mem = new QuotaStorage(bytesOf(ep('a', 1)) + 50);
    const store = storeOn(mem, { inUse: async () => ['a'] });
    await store.putEpisode(ep('a', 1));
    const err = await store.putEpisode(ep('b', 2, 40)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageFullError);
    expect((await store.listEpisodes()).map((e) => e.key)).toEqual(['a']);
  });

  it('gives up after QUOTA_RETRIES rounds when the room never comes', async () => {
    const mem = new QuotaStorage(10_000_000);
    const store = storeOn(mem);
    for (let i = 0; i < 20; i++) await store.putEpisode(ep(`k${i}`, i, 1));
    mem.quota = 0; // nothing fits, whatever is evicted
    const before = mem.sets;
    const err = await store.putEpisode(ep('n', 99, 1)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageFullError);
    expect(mem.sets - before).toBe(QUOTA_RETRIES + 1);
    expect((err as StorageFullError).evicted).toBeGreaterThan(0);
  });

  it('lets other errors through untouched', async () => {
    const mem = new MemoryStorage();
    mem.set = async () => {
      throw new Error('Extension context invalidated.');
    };
    await expect(createStore(mem).putEpisode(ep('a', 1))).rejects.toThrow('Extension context invalidated.');
  });

  it('replies `full` to a page import that does not fit', async () => {
    const mem = new QuotaStorage(100);
    const store = storeOn(mem);
    const reply = await applyEpisodeWrite(
      { store, jobState: async () => ({ phase: 'idle', progress: 0 }) },
      {
        to: 'bg',
        type: 'episode-import',
        url: 'https://example.com/v/1',
        parsed: { format: 'srt', cues: [{ start: 0, end: 1, text: 'xin chào'.repeat(50) }] },
        at: 1,
      },
    );
    expect(reply).toEqual({ ok: false, reason: 'full' });
  });
});

describe('job at the storage quota', () => {
  const URL = 'https://example.com/play?vid=1';

  /** A fake chrome.storage.session slot for the kept scan; `failSave` makes writes fail (session quota). */
  function heldSlot() {
    const slot = { value: undefined as Episode | undefined, failSave: false, saves: 0, clears: 0 };
    const deps = {
      load: async () => slot.value,
      save: async (e: Episode) => {
        slot.saves++;
        if (slot.failSave) throw new Error('Session storage quota bytes exceeded.');
        slot.value = structuredClone(e);
      },
      clear: async () => {
        slot.clears++;
        slot.value = undefined;
      },
    };
    return { slot, deps };
  }

  async function setup(quota: number, held = heldSlot(), beforeTranslate = () => {}) {
    const mem = new QuotaStorage(quota);
    const store = createStore(mem);
    await store.putRegion(URL, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await store.putKey('gemini', 'sk-test');
    const states: JobStatus[] = [];
    let scans = 0;
    const deps: JobDeps = {
      store,
      session: { load: async () => undefined, save: async () => {} },
      broadcast: (s) => void states.push(s),
      scan: async () => {
        scans++;
        return { cues: cues(30), videoSeconds: 60, scanRate: 8, holes: [] };
      },
      cleanupScan: async () => {},
      translate: async (cs, _s, o) => {
        beforeTranslate();
        const out = cs.map((c) => ({ ...c, text: 'v' }));
        o.onProgress?.(1, 1, out);
        return { cues: out, errors: [], diag: '', calls: 1 };
      },
      showOverlay: async () => {},
      unsavedScan: held.deps,
      now: () => 1_000,
    };
    return {
      mem,
      store,
      states,
      held: held.slot,
      job: createJob(deps),
      /** A new job on the same storage, like a service worker Chrome stopped while idle and woke again. */
      restart: () => createJob(deps),
      scans: () => scans,
    };
  }

  it('fails `storage-full`, keeps the scan in memory, and saves it on the next start without rescanning', async () => {
    const t = await setup(10_000_000);
    const base = t.mem.used();
    t.mem.quota = base + 200; // room for settings, not for the episode
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    const failed = await t.job.get();
    expect(failed.phase).toBe('error');
    expect(failed.error?.code).toBe('storage-full');
    expect(await t.store.listEpisodes()).toEqual([]);

    t.mem.quota = 10_000_000; // the user deleted old episodes
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    expect((await t.job.get()).phase).toBe('ready');
    expect(t.scans()).toBe(1);
    const saved = await t.store.listEpisodes();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.cues.every((c) => c.text === 'v')).toBe(true);
  });

  it('a rescan drops the kept scan', async () => {
    const t = await setup(10_000_000);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    t.mem.quota = 10_000_000;
    await t.job.start({ tabId: 1, url: URL, mode: 'rescan' });
    await t.job.settled();
    expect(t.scans()).toBe(2);
  });

  it('keeps the scan in session storage, so a worker stopped while idle still saves it without rescanning', async () => {
    const t = await setup(10_000_000);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    expect((await t.job.get()).error?.code).toBe('storage-full');
    expect(t.held.value?.cues).toHaveLength(30);

    t.mem.quota = 10_000_000;
    const woken = t.restart();
    await woken.start({ tabId: 1, url: URL });
    await woken.settled();
    expect((await woken.get()).phase).toBe('ready');
    expect(t.scans()).toBe(1);
    expect(await t.store.listEpisodes()).toHaveLength(1);
    // Deleted once saved.
    expect(t.held.value).toBeUndefined();
  });

  it('resume restores the kept scan too', async () => {
    const t = await setup(10_000_000);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    t.mem.quota = 10_000_000;
    const woken = t.restart();
    await woken.resume();
    await woken.start({ tabId: 1, url: URL });
    await woken.settled();
    expect(t.scans()).toBe(1);
    expect(t.held.value).toBeUndefined();
  });

  it('a rescan deletes the kept scan from session storage', async () => {
    const t = await setup(10_000_000);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    t.mem.quota = 10_000_000;
    const woken = t.restart();
    await woken.start({ tabId: 1, url: URL, mode: 'rescan' });
    await woken.settled();
    expect(t.scans()).toBe(2);
    expect(t.held.value).toBeUndefined();
  });

  it('a newer saved episode for the video deletes the kept scan', async () => {
    const t = await setup(10_000_000);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    t.mem.quota = 10_000_000;
    const kept = t.held.value!;
    await t.store.updateEpisode(kept.key, () => ({ ...kept, scannedAt: kept.scannedAt + 1, cues: cues(5) }));
    const woken = t.restart();
    await woken.start({ tabId: 1, url: URL });
    await woken.settled();
    expect(t.held.value).toBeUndefined();
    expect((await t.store.listEpisodes())[0]!.cues).toHaveLength(5);
  });

  it('falls back to memory when session storage refuses the scan', async () => {
    const held = heldSlot();
    held.slot.failSave = true;
    const t = await setup(10_000_000, held);
    t.mem.quota = t.mem.used() + 200;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    const failed = await t.job.get();
    expect(failed.error?.code).toBe('storage-full');
    expect(failed.error?.message).toContain('memory');
    expect(t.held.value).toBeUndefined();
    t.mem.quota = 10_000_000;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    expect((await t.job.get()).phase).toBe('ready');
    expect(t.scans()).toBe(1);
  });

  it('storage full while translating is its own error: the scan is saved, only the batch is lost', async () => {
    // The scan is saved, then storage fills before its translated lines are written.
    const fill = { mem: undefined as QuotaStorage | undefined };
    const t = await setup(10_000_000, heldSlot(), () => (fill.mem!.quota = fill.mem!.used()));
    fill.mem = t.mem;
    await t.job.start({ tabId: 1, url: URL });
    await t.job.settled();
    const failed = await t.job.get();
    expect(failed.error?.code).toBe('storage-full-translate');
    expect(await t.store.listEpisodes()).toHaveLength(1);
    expect(t.held.value).toBeUndefined();
  });
});
