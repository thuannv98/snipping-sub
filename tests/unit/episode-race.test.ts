// Writes to one episode from several writers while a translation run saves its batches: a hand edit (service worker,
// lib/cue-edit.ts), and a subtitle file import or a delete asked by the popup or the import page. Those pages once wrote
// through a store of their own (a queue of their own); now they send the write to the service worker
// (lib/episode-write.ts), which applies it in its queue.
import { describe, expect, it } from 'vitest';
import { createEditSaver } from '../../lib/cue-edit';
import { applyEpisodeWrite, type EpisodeWriteMsg } from '../../lib/episode-write';
import type { JobStatus } from '../../lib/job-protocol';
import { createJob, type JobDeps } from '../../lib/job';
import type { OverlayCuesMsg } from '../../lib/overlay-protocol';
import { createStore, episodeKey, MemoryStorage, type Store } from '../../lib/store';
import type { TranslateOptions, TranslateResult } from '../../lib/translate';
import type { Cue, Episode, RegionFrac, Settings } from '../../lib/types';

const URL_A = 'https://tv.example.com/play?vid=1';
const TAB = 3;
const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
const SCANNED: Cue[] = [
  { start: 1, end: 2, source: '你好' },
  { start: 3, end: 4, source: '再见' },
  { start: 5, end: 6, source: '拦住她' },
];

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ok(); i++) await tick();
  if (!ok()) throw new Error('condition never met');
}

/**
 * MemoryStorage whose next read of one item can be held: the read answers with what was stored when it was made, then
 * waits for `release`. That opens the window between a writer's read and its write, where another writer can slip in.
 */
class InterleavingStorage extends MemoryStorage {
  private hold: { item: string; reached: () => void; gate: Promise<void> } | null = null;

  /** The next `get` that includes `item` stops after reading; `reached` resolves then. */
  holdNextRead(item: string): { reached: Promise<void>; release: () => void } {
    const reached = deferred();
    const gate = deferred();
    this.hold = { item, reached: reached.resolve, gate: gate.promise };
    return { reached: reached.promise, release: gate.resolve };
  }

  override async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    const out = await super.get(keys);
    const h = this.hold;
    const wanted = keys === null ? [] : typeof keys === 'string' ? [keys] : keys;
    if (h && wanted.includes(h.item)) {
      this.hold = null;
      h.reached();
      await h.gate;
    }
    return out;
  }
}

type TranslateImpl = (cues: readonly Cue[], s: Settings, o: TranslateOptions) => Promise<TranslateResult>;

async function setup(translate: TranslateImpl, maxEpisodes?: number) {
  const mem = new InterleavingStorage();
  const worker = createStore(mem, maxEpisodes);
  // A page's own store over the same storage: what the popup and the import page wrote through before the fix.
  const popup = createStore(mem, maxEpisodes);
  const key = episodeKey(URL_A);
  await worker.putRegion(URL_A, REGION);
  await worker.putKey('gemini', 'sk-test');
  const scanned: Episode = {
    key,
    url: URL_A,
    site: 'https://tv.example.com',
    scannedAt: 500,
    videoSeconds: 10,
    scanRate: 8,
    holes: [],
    cues: SCANNED.map((c) => ({ ...c })),
  };
  await worker.putEpisode(scanned);
  const overlays: OverlayCuesMsg[] = [];
  const deps: JobDeps = {
    store: worker,
    session: { load: async () => undefined, save: async () => {} },
    broadcast: () => {},
    scan: async () => {
      throw new Error('no scan expected');
    },
    cleanupScan: async () => {},
    translate,
    showOverlay: async (_tab, msg) => void overlays.push(msg),
    now: () => 1_000,
  };
  const job = createJob(deps);
  // What a page's message does since the fix: applied by the service worker, with its store and its job.
  const send = (msg: EpisodeWriteMsg) => applyEpisodeWrite({ store: worker, jobState: () => job.get() }, msg);
  return { mem, worker, popup, key, scanned, job, send, saveEdit: createEditSaver(worker), overlays };
}

/** A translation in two batches, the second one held until `next` resolves. `beforeFirst` runs just before batch 1. */
function twoBatches(next: Promise<void>, beforeFirst?: () => void): TranslateImpl {
  return async (cues, _s, o) => {
    const out = cues.map((c, i) => ({ ...c, text: `V${i + 1}` }));
    beforeFirst?.();
    o.onProgress?.(1, 2, [out[0]!, ...cues.slice(1).map((c) => ({ ...c }))]);
    await next;
    o.onProgress?.(2, 2, out);
    return { cues: out, errors: [], diag: '', calls: 2 };
  };
}

const texts = (cues: readonly Cue[]) => cues.map((c) => c.text);

async function stored(store: Store, key: string): Promise<Episode> {
  return (await store.getEpisode(key))!;
}

describe('a hand edit while a translation run saves', () => {
  it('lands after the batch save that had already read the episode, and is kept by every later save', async () => {
    const second = deferred();
    let held!: ReturnType<InterleavingStorage['holdNextRead']>;
    // The first batch save reads the episode, then stalls before writing.
    const s = await setup(twoBatches(second.promise, () => (held = s.mem.holdNextRead(`episode:${s.key}`))));
    await s.job.start({ tabId: TAB, url: URL_A });
    await until(() => !!held);
    await held.reached;
    // The user edits line 2 meanwhile. Before the fix the edit saver read and wrote at once, and the stalled batch
    // save then wrote its copy of the episode over it.
    let editDone = false;
    const edit = s.saveEdit(s.key, { ...SCANNED[1]!, text: 'Sửa tay' }).then((r) => ((editDone = true), r));
    await tick();
    expect(editDone).toBe(false); // queued behind the batch save
    held.release();
    expect(await edit).toEqual({ ok: true });
    let ep = await stored(s.worker, s.key);
    expect(texts(ep.cues)).toEqual(['V1', 'Sửa tay', undefined]);
    second.resolve();
    await s.job.settled();
    ep = await stored(s.worker, s.key);
    expect(texts(ep.cues)).toEqual(['V1', 'Sửa tay', 'V3']);
    expect(ep.cues[1]!.edited).toBe(true);
    expect(ep.translation?.complete).toBe(true);
    // The overlay is sent what is saved, the edit included.
    expect(texts(s.overlays.at(-1)!.cues)).toEqual(['V1', 'Sửa tay', 'V3']);
  });

  it('is kept by a retranslation: in the live cues while the draft is saved, and after the swap', async () => {
    const second = deferred();
    let held!: ReturnType<InterleavingStorage['holdNextRead']>;
    const s = await setup(twoBatches(second.promise, () => (held = s.mem.holdNextRead(`episode:${s.key}`))));
    const done = { provider: 'gemini', model: 'm', at: 600, complete: true };
    await s.worker.putEpisode({
      ...(await stored(s.worker, s.key)),
      cues: SCANNED.map((c) => ({ ...c, text: 'old' })),
      translation: done,
    });
    await s.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await until(() => !!held);
    await held.reached;
    const edit = s.saveEdit(s.key, { ...SCANNED[2]!, text: 'Sửa tay' });
    held.release();
    await edit;
    let ep = await stored(s.worker, s.key);
    expect(texts(ep.cues)).toEqual(['old', 'old', 'Sửa tay']);
    // The draft batch was written before the edit; the next draft save and the swap take the edit from the live cues.
    expect(texts(ep.retranslation!.cues)).toEqual(['V1', undefined, undefined]);
    second.resolve();
    await s.job.settled();
    ep = await stored(s.worker, s.key);
    expect(ep.retranslation).toBeUndefined();
    expect(texts(ep.cues)).toEqual(['V1', 'V2', 'Sửa tay']);
  });
});

describe('a page write made directly while a translation run saves (the guard kept behind the worker check)', () => {
  it('a subtitle file imported mid-run is not overwritten by the later batches', async () => {
    const second = deferred();
    const s = await setup(twoBatches(second.promise));
    await s.job.start({ tabId: TAB, url: URL_A });
    await tick();
    // The popup imports a file for the same video through its own store.
    const imported: Episode = {
      ...(await stored(s.popup, s.key)),
      scannedAt: 900,
      cues: [{ start: 1, end: 3, source: '', text: 'Từ tệp' }],
      translation: { provider: 'import', model: '', at: 900, complete: true },
    };
    await s.popup.putEpisode(imported);
    second.resolve();
    await s.job.settled();
    const ep = await stored(s.worker, s.key);
    expect(ep.cues).toEqual(imported.cues);
    expect(ep.translation?.provider).toBe('import');
    // The run ends showing what is saved.
    expect(texts(s.overlays.at(-1)!.cues)).toEqual(['Từ tệp']);
  });

  it('an episode deleted mid-run is not written back', async () => {
    const second = deferred();
    const s = await setup(twoBatches(second.promise));
    await s.job.start({ tabId: TAB, url: URL_A });
    await tick();
    await s.popup.deleteEpisode(s.key);
    second.resolve();
    await s.job.settled();
    expect(await s.worker.getEpisode(s.key)).toBeUndefined();
  });
});

const IMPORT_SRT = { format: 'srt' as const, cues: [{ start: 1, end: 3, text: 'Từ tệp' }] };
const importMsg = (at: number): EpisodeWriteMsg => ({
  to: 'bg',
  type: 'episode-import',
  url: URL_A,
  parsed: IMPORT_SRT,
  at,
});

/**
 * A worker write (a hand edit from the overlay) that has read the episode and not yet written it, held there. The page
 * write under test runs in that window; `release` lets the held write finish.
 */
async function heldEdit(s: Awaited<ReturnType<typeof setup>>) {
  const held = s.mem.holdNextRead(`episode:${s.key}`);
  const edit = s.saveEdit(s.key, { ...SCANNED[0]!, text: 'Sửa tay' });
  await held.reached;
  return { release: async () => (held.release(), await edit) };
}

const noTranslate: TranslateImpl = async () => {
  throw new Error('no translation expected');
};

describe('a page write in the window of a worker write (lost updates)', () => {
  it('before the fix: a delete through the page store is undone by the worker write that had read the episode', async () => {
    const s = await setup(noTranslate);
    const w = await heldEdit(s);
    await s.popup.deleteEpisode(s.key);
    expect(await s.worker.getEpisode(s.key)).toBeUndefined();
    await w.release();
    // The edit wrote its copy back: the episode the user deleted is in the list again.
    expect(await s.worker.getEpisode(s.key)).toBeDefined();
  });

  it('after the fix: the delete is queued behind the worker write, and stays deleted', async () => {
    const s = await setup(noTranslate);
    const w = await heldEdit(s);
    const reply = s.send({ to: 'bg', type: 'episode-delete', key: s.key });
    await tick();
    await w.release();
    expect(await reply).toEqual({ ok: true });
    expect(await s.worker.getEpisode(s.key)).toBeUndefined();
  });

  it('before the fix: an import through the page store is overwritten by the worker write that had read the episode', async () => {
    const s = await setup(noTranslate);
    const w = await heldEdit(s);
    const imported: Episode = {
      ...s.scanned,
      scannedAt: 900,
      cues: [{ start: 1, end: 3, source: '', text: 'Từ tệp' }],
      translation: { provider: 'import', model: 'srt', at: 900, complete: true },
    };
    await s.popup.putEpisode(imported);
    await w.release();
    const ep = await stored(s.worker, s.key);
    // The scanned lines (with the edit) are back; the imported file is gone.
    expect(ep.translation?.provider).not.toBe('import');
    expect(texts(ep.cues)).toEqual(['Sửa tay', undefined, undefined]);
  });

  it('after the fix: the import is queued behind the worker write and replaces the episode', async () => {
    const s = await setup(noTranslate);
    const w = await heldEdit(s);
    const reply = s.send(importMsg(900));
    await tick();
    await w.release();
    expect(await reply).toEqual({ ok: true });
    const ep = await stored(s.worker, s.key);
    expect(ep.translation?.provider).toBe('import');
    expect(texts(ep.cues)).toEqual(['Từ tệp']);
    expect(ep.scannedAt).toBe(900);
  });

  it('before the fix: eviction by a page import races the worker write, leaving more than MAX_EPISODES', async () => {
    const s = await setup(noTranslate, 2);
    await s.worker.putEpisode({ ...s.scanned, key: 'other', url: 'https://tv.example.com/play?vid=9', scannedAt: 700 });
    const w = await heldEdit(s);
    // A new episode for another video: the page's store evicts the least recently written one, the held episode.
    const imported: Episode = { ...s.scanned, key: 'third', url: 'https://tv.example.com/play?vid=3', scannedAt: 900 };
    await s.popup.putEpisode(imported);
    await w.release();
    expect((await s.worker.listEpisodes()).length).toBe(3);
  });

  it('after the fix: eviction runs inside the worker queue, so the count stays at MAX_EPISODES', async () => {
    const s = await setup(noTranslate, 2);
    await s.worker.putEpisode({ ...s.scanned, key: 'other', url: 'https://tv.example.com/play?vid=9', scannedAt: 700 });
    const w = await heldEdit(s);
    const reply = s.send({
      to: 'bg',
      type: 'episode-import',
      url: 'https://tv.example.com/play?vid=3',
      parsed: IMPORT_SRT,
      at: 900,
    });
    await tick();
    await w.release();
    expect(await reply).toEqual({ ok: true });
    const keys = (await s.worker.listEpisodes()).map((e) => e.key);
    expect(keys).toEqual([episodeKey('https://tv.example.com/play?vid=3'), 'other']);
  });
});

describe('deleting the episode a run is working on', () => {
  it('is refused while the run translates it; the run saves every batch, and a delete after it works', async () => {
    const second = deferred();
    const s = await setup(twoBatches(second.promise));
    await s.job.start({ tabId: TAB, url: URL_A });
    await tick();
    expect((await s.job.get()).phase).toBe('translating');
    expect(await s.send({ to: 'bg', type: 'episode-delete', key: s.key })).toEqual({ ok: false, reason: 'busy' });
    expect(await s.send({ to: 'bg', type: 'episode-discard-draft', key: s.key })).toEqual({
      ok: false,
      reason: 'busy',
    });
    // An import (any video) waits for the run too.
    expect(await s.send(importMsg(900))).toEqual({ ok: false, reason: 'busy' });
    second.resolve();
    await s.job.settled();
    expect(texts((await stored(s.worker, s.key)).cues)).toEqual(['V1', 'V2', 'V3']);
    expect((await s.job.get()).phase).toBe('ready');
    expect(await s.send({ to: 'bg', type: 'episode-delete', key: s.key })).toEqual({ ok: true });
    expect(await s.worker.getEpisode(s.key)).toBeUndefined();
  });

  it('is refused for the legacy key the run moves the episode from', async () => {
    const s = await setup(noTranslate);
    const legacy = 'https://tv.example.com/play';
    const state: JobStatus = { phase: 'translating', tabId: TAB, episodeKey: s.key, progress: 0.5 };
    const send = (msg: EpisodeWriteMsg) => applyEpisodeWrite({ store: s.worker, jobState: async () => state }, msg);
    expect(await send({ to: 'bg', type: 'episode-delete', key: legacy })).toEqual({ ok: false, reason: 'busy' });
    // Another episode can go while the run works.
    await s.worker.putEpisode({ ...s.scanned, key: 'other', url: 'https://tv.example.com/play?vid=9' });
    expect(await send({ to: 'bg', type: 'episode-delete', key: 'other' })).toEqual({ ok: true });
    expect(await s.worker.getEpisode('other')).toBeUndefined();
  });

  it('rejects malformed messages without writing', async () => {
    const s = await setup(noTranslate);
    const bad = [
      { to: 'bg', type: 'episode-delete', key: '' },
      { to: 'bg', type: 'episode-import', url: URL_A, parsed: { format: 'srt', cues: [] }, at: 1 },
      { to: 'bg', type: 'episode-import', url: URL_A, parsed: { format: 'srt', cues: [{ start: 'x' }] }, at: 1 },
      { to: 'bg', type: 'episode-import', url: 'not a url', parsed: IMPORT_SRT, at: 1 },
    ] as unknown as EpisodeWriteMsg[];
    for (const msg of bad) expect(await s.send(msg)).toEqual({ ok: false, reason: 'failed' });
    expect(await s.worker.getEpisode(s.key)).toEqual(s.scanned);
  });
});
