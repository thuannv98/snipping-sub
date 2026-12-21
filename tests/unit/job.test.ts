import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createJob,
  DEFAULT_REGION,
  JobError,
  mergeTranslations,
  hasPageMoved,
  isFullyTranslated,
  isPartialScan,
  planStart,
  STOP_WAIT_MS,
  type Job,
  type JobDeps,
  type OverlayOutcome,
  type ScanHooks,
  type ScanOutcome,
  type ScanRequest,
} from '../../lib/job';
import type { JobStatus } from '../../lib/job-protocol';
import type { OverlayCuesMsg } from '../../lib/overlay-protocol';
import { createStore, MemoryStorage, type Store } from '../../lib/store';
import type { TranslateErrorCode, TranslateOptions, TranslateResult } from '../../lib/translate';
import type { Cast, Cue, Episode, JobState, RegionFrac, Settings } from '../../lib/types';

const URL_A = 'https://www.douyin.com/video/7300000000000000001?x=1';
const KEY_A = 'douyin:7300000000000000001';
const TAB = 7;
const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
const KEY = 'sk-test-SECRET';

const SCANNED: Cue[] = [
  { start: 1, end: 2, source: '你好' },
  { start: 3, end: 4, source: '再见' },
  { start: 5, end: 6, source: '拦住她' },
];

function translated(cues: readonly Cue[]): Cue[] {
  return cues.map((c, i) => ({ ...c, text: `V${i + 1}` }));
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Rejects with the signal's reason once it aborts, after `onAbort` ran (the scanner putting the video back). */
function untilAborted(signal: AbortSignal, onAbort: () => void): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      onAbort();
      reject(signal.reason);
    });
  });
}

type ScanImpl = (req: ScanRequest, hooks: ScanHooks) => Promise<ScanOutcome>;
type TranslateImpl = (cues: readonly Cue[], s: Settings, o: TranslateOptions) => Promise<TranslateResult>;

interface Harness {
  job: Job;
  store: Store;
  session: MemoryStorage;
  states: JobState[];
  phases: () => string[];
  scans: ScanRequest[];
  translations: Array<{ cues: readonly Cue[]; apiKey: string | undefined; keep?: boolean }>;
  overlays: Array<{ tabId: number; msg: OverlayCuesMsg }>;
  cleanups: number[];
  /** Replaceable behaviours. */
  scan: { impl: ScanImpl };
  translate: { impl: TranslateImpl };
  overlay: { impl: (tabId: number, msg: OverlayCuesMsg) => Promise<OverlayOutcome | void> };
  /** The tab's current episode key (`JobDeps.pageKey`); absent by default, like a tab whose URL cannot be read. */
  page: { key?: (tabId: number) => Promise<string | undefined> };
  /** Builds a new job on the same storage, like a restarted service worker. */
  restart(): Job;
}

const okScan: ScanImpl = async (_req, hooks) => {
  hooks.onProgress(0.5);
  hooks.onProgress(1);
  return { cues: SCANNED.map((c) => ({ ...c })), videoSeconds: 180, scanRate: 7.6, holes: [[40, 42.5]] };
};

const okTranslate: TranslateImpl = async (cues, _s, o) => {
  const out = translated(cues);
  o.onProgress?.(1, 1, out);
  return { cues: out, errors: [], diag: '', calls: 1 };
};

function harness(): Harness {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const store = createStore(local);
  const h = {
    store,
    session,
    states: [] as JobState[],
    scans: [] as ScanRequest[],
    translations: [] as Array<{ cues: readonly Cue[]; apiKey: string | undefined; keep?: boolean }>,
    overlays: [] as Array<{ tabId: number; msg: OverlayCuesMsg }>,
    cleanups: [] as number[],
    scan: { impl: okScan },
    translate: { impl: okTranslate },
    overlay: { impl: async () => {} },
    page: {},
  } as unknown as Harness;
  const deps = (): JobDeps => ({
    store,
    session: {
      load: async () => (await session.get('job')).job as JobState | undefined,
      save: (s) => session.set({ job: s }),
    },
    broadcast: (s) => void h.states.push(s),
    scan: (req, hooks) => {
      h.scans.push(req);
      return h.scan.impl(req, hooks);
    },
    cleanupScan: async (tabId) => void h.cleanups.push(tabId),
    translate: (cues, s, o) => {
      h.translations.push({ cues, apiKey: o.apiKey, keep: o.keepTranslated });
      return h.translate.impl(cues, s, o);
    },
    showOverlay: (tabId, msg) => {
      h.overlays.push({ tabId, msg });
      return h.overlay.impl(tabId, msg);
    },
    pageKey: (tabId) => (h.page.key ? h.page.key(tabId) : Promise.resolve(undefined)),
    now: () => 1_000,
  });
  h.job = createJob(deps());
  h.restart = () => createJob(deps());
  h.phases = () => {
    const out: string[] = [];
    for (const s of h.states) if (out[out.length - 1] !== s.phase) out.push(s.phase);
    return out;
  };
  return h;
}

async function persisted(h: Harness): Promise<JobState | undefined> {
  return (await h.session.get('job')).job as JobState | undefined;
}

function episode(over: Partial<Episode> = {}): Episode {
  return {
    key: KEY_A,
    url: URL_A,
    site: 'https://www.douyin.com',
    scannedAt: 500,
    videoSeconds: 180,
    scanRate: 7.9,
    holes: [],
    cues: SCANNED.map((c) => ({ ...c })),
    ...over,
  };
}

let h: Harness;
beforeEach(async () => {
  h = harness();
  await h.store.putRegion(URL_A, REGION);
  await h.store.putKey('gemini', KEY);
  await h.store.putSettings({ cueLeadSeconds: 0.3, scanRate: 4 });
});

describe('planStart', () => {
  it('scans when nothing (or nothing useful) is stored', () => {
    expect(planStart(undefined)).toBe('scanning');
    expect(planStart(episode({ cues: [] }))).toBe('scanning');
  });
  it('translates scanned cues whose translation is missing or incomplete', () => {
    expect(planStart(episode())).toBe('translating');
    expect(planStart(episode({ translation: { provider: 'gemini', model: 'm', at: 1, complete: false } }))).toBe(
      'translating',
    );
  });
  it('is ready when the translation is complete', () => {
    const done = { provider: 'gemini', model: 'm', at: 1, complete: true };
    expect(planStart(episode({ cues: translated(SCANNED), translation: done }))).toBe('ready');
  });
});

describe('isFullyTranslated', () => {
  it('needs the complete flag and a text on every cue', () => {
    const t = { provider: 'gemini', model: 'm', at: 1, complete: true };
    expect(isFullyTranslated(episode({ cues: translated(SCANNED), translation: t }))).toBe(true);
    // Saved by an earlier version: complete, yet a line has no text.
    const gap = translated(SCANNED).map((c, k) => (k === 1 ? { ...c, text: undefined } : c));
    expect(isFullyTranslated(episode({ cues: gap, translation: t }))).toBe(false);
    expect(planStart(episode({ cues: gap, translation: t }))).toBe('translating');
    expect(isFullyTranslated(episode({ cues: translated(SCANNED) }))).toBe(false);
  });
});

describe('mergeTranslations', () => {
  it('keeps an earlier text where the new run has none for the same source', () => {
    const prev = translated(SCANNED);
    const next = [{ ...SCANNED[0]!, text: 'new' }, { ...SCANNED[1]! }, { ...SCANNED[2]!, source: 'other' }];
    expect(mergeTranslations(prev, next).map((c) => c.text)).toEqual(['new', 'V2', undefined]);
  });
});

describe('full run: idle -> scanning -> translating -> ready', () => {
  it('scans, saves, translates, shows the overlay and ends ready', async () => {
    expect(await h.job.get()).toEqual({ phase: 'idle', progress: 0 });
    const first = await h.job.start({ tabId: TAB, url: URL_A });
    expect(first).toMatchObject({ phase: 'scanning', tabId: TAB, episodeKey: KEY_A, progress: 0 });
    await h.job.settled();

    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    expect(h.scans).toEqual([{ tabId: TAB, url: URL_A, region: REGION, rate: 4 }]);
    expect(h.translations[0]!.apiKey).toBe(KEY);
    const final = { phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 };
    expect(await h.job.get()).toEqual(final);
    expect(await persisted(h)).toEqual(final);

    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep).toMatchObject({
      url: URL_A,
      site: 'https://www.douyin.com',
      scannedAt: 1_000,
      videoSeconds: 180,
      scanRate: 7.6,
      holes: [[40, 42.5]],
      translation: { provider: 'gemini', complete: true, at: 1_000 },
    });
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);

    expect(h.overlays).toEqual([
      {
        tabId: TAB,
        msg: { type: 'overlay-cues', cues: ep.cues, region: REGION, cueLeadSeconds: 0.3, episodeKey: KEY_A },
      },
    ]);
  });

  it('saves the scanned episode before translating', async () => {
    h.translate.impl = async (cues, s, o) => {
      const saved = await h.store.getEpisode(KEY_A);
      expect(saved?.cues.map((c) => c.source)).toEqual(SCANNED.map((c) => c.source));
      expect(saved?.translation).toBeUndefined();
      expect(saved?.holes).toEqual([[40, 42.5]]);
      return okTranslate(cues, s, o);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
  });

  it('broadcasts and persists progress, throttled to 1% steps', async () => {
    h.scan.impl = async (req, hooks) => {
      for (let i = 1; i <= 1000; i++) hooks.onProgress(i / 1000);
      return okScan(req, hooks);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const scanning = h.states.filter((s) => s.phase === 'scanning').map((s) => s.progress);
    expect(scanning.length).toBeGreaterThan(50);
    expect(scanning.length).toBeLessThan(110);
    expect(scanning[scanning.length - 1]).toBe(1);
  });

  it('carries the OCR detail of the scan into the state, even within a 1% step (C-04)', async () => {
    h.scan.impl = async (req, hooks) => {
      hooks.onProgress(0.5, { slowMachine: true });
      hooks.onProgress(0.9, { slowMachine: true, ocrLeft: 8 });
      hooks.onProgress(0.901, { slowMachine: true, ocrLeft: 3 });
      hooks.onProgress(0.902, { slowMachine: true, ocrLeft: 3 });
      return okScan(req, hooks);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const scanning = h.states.filter((s) => s.phase === 'scanning') as JobStatus[];
    expect(scanning.map((s) => s.ocrLeft)).toEqual([undefined, undefined, 8, 3, undefined, undefined]);
    expect(scanning.slice(1, 4).every((s) => s.slowMachine)).toBe(true);
    // The translating state starts clean.
    const tr = h.states.find((s) => s.phase === 'translating') as JobStatus;
    expect(tr.ocrLeft).toBeUndefined();
    expect(tr.slowMachine).toBeUndefined();
  });

  it('carries the OCR model download into the state, and drops it once the scan reports without it', async () => {
    h.scan.impl = async (req, hooks) => {
      hooks.onProgress(0, { modelDownload: 0 });
      hooks.onProgress(0, { modelDownload: 0.42 });
      hooks.onProgress(0, { modelDownload: 0.42 });
      hooks.onProgress(0.02);
      return okScan(req, hooks);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const scanning = h.states.filter((s) => s.phase === 'scanning') as JobStatus[];
    const seen = scanning.map((s) => s.modelDownload);
    // The repeated 0.42 at the same progress is not broadcast again.
    expect(seen.slice(0, 4)).toEqual([undefined, 0, 0.42, undefined]);
    expect(seen.slice(4).every((d) => d === undefined)).toBe(true);
  });

  it('stores only source and timing from the scan, never a stray text', async () => {
    h.scan.impl = async () => ({ cues: translated(SCANNED), videoSeconds: 1, scanRate: 1, holes: [] });
    h.translate.impl = async () => {
      expect((await h.store.getEpisode(KEY_A))!.cues.every((c) => c.text === undefined)).toBe(true);
      throw new JobError('provider', 'stop here');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
  });
});

describe('shortcuts from stored data', () => {
  it('complete translation: straight to ready, nothing scanned or translated', async () => {
    const ep = episode({
      cues: translated(SCANNED),
      translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    });
    await h.store.putEpisode(ep);
    const first = await h.job.start({ tabId: TAB, url: 'https://www.douyin.com/?modal_id=7300000000000000001' });
    expect(first).toMatchObject({ phase: 'ready', episodeKey: KEY_A, progress: 1 });
    await h.job.settled();
    expect(h.phases()).toEqual(['ready']);
    expect(h.scans).toEqual([]);
    expect(h.translations).toEqual([]);
    expect(h.overlays[0]!.msg.cues).toEqual(ep.cues);
  });

  it('scanned cues, translation incomplete: straight to translating', async () => {
    await h.store.putEpisode(
      episode({
        cues: [{ ...SCANNED[0]!, text: 'old' }, SCANNED[1]!, SCANNED[2]!],
        translation: { provider: 'gemini', model: 'm', at: 1, complete: false },
      }),
    );
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'translating' });
    await h.job.settled();
    expect(h.phases()).toEqual(['translating', 'ready']);
    expect(h.scans).toEqual([]);
    expect(h.translations[0]!.cues.map((c) => c.source)).toEqual(SCANNED.map((c) => c.source));
    expect((await h.store.getEpisode(KEY_A))!.translation?.complete).toBe(true);
  });

  it('scanned cues, never translated: straight to translating', async () => {
    await h.store.putEpisode(episode());
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'translating' });
    await h.job.settled();
    expect(h.phases()).toEqual(['translating', 'ready']);
    expect(h.scans).toEqual([]);
  });

  it('a stored episode without cues is scanned again', async () => {
    await h.store.putEpisode(episode({ cues: [] }));
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
  });
});

describe('redoing saved work', () => {
  const done = () =>
    episode({ cues: translated(SCANNED), translation: { provider: 'gemini', model: 'm', at: 1, complete: true } });

  it('plans from the mode', () => {
    expect(planStart(done(), 'retranslate')).toBe('translating');
    expect(planStart(done(), 'rescan')).toBe('scanning');
    expect(planStart(undefined, 'retranslate')).toBe('scanning');
    expect(planStart(episode({ cues: [] }), 'retranslate')).toBe('scanning');
  });

  it('retranslate: keeps the scanned cues and translates them all from scratch', async () => {
    await h.store.putEpisode(done());
    expect(await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' })).toMatchObject({ phase: 'translating' });
    await h.job.settled();
    expect(h.phases()).toEqual(['translating', 'ready']);
    expect(h.scans).toEqual([]);
    expect(h.translations[0]!.cues).toEqual(SCANNED.map(({ text: _t, ...c }) => c));
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
    expect(ep.translation).toMatchObject({ complete: true, at: 1_000 });
  });

  it('rescan: scans again over a complete translation, then translates', async () => {
    await h.store.putEpisode(done());
    expect(await h.job.start({ tabId: TAB, url: URL_A, mode: 'rescan' })).toMatchObject({ phase: 'scanning' });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    expect(h.scans).toHaveLength(1);
    expect((await h.store.getEpisode(KEY_A))!.scannedAt).toBe(1_000);
  });

  it('rescan stopped midway: the saved episode is untouched', async () => {
    const saved = done();
    await h.store.putEpisode(saved);
    h.scan.impl = (_req, hooks) => untilAborted(hooks.signal, () => {});
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'rescan' });
    await h.job.stop();
    expect(await h.store.getEpisode(KEY_A)).toEqual(saved);
  });
});

describe('retranslate keeps the live translation until the new one is complete', () => {
  const OLD = { provider: 'gemini', model: 'old', at: 1, complete: true };
  const old = (over: Partial<Episode> = {}) =>
    episode({ cues: SCANNED.map((c, i) => ({ ...c, text: `O${i + 1}` })), translation: OLD, ...over });
  const texts = (cues: readonly Cue[] | undefined) => cues?.map((c) => c.text);

  /** Answers the first line in a first batch, then fails with a 429 on the second. */
  const failAfterFirstBatch: TranslateImpl = async (cues, _s, o) => {
    const out = cues.map((c, k) => (k === 0 && c.text === undefined ? { ...c, text: 'N1' } : { ...c }));
    o.onProgress?.(1, 2, out);
    return { cues: out, errors: [], diag: '', calls: 2, failure: { code: 'quota', message: '429' } };
  };

  it('a failed retranslate leaves the old translation live and keeps the new lines in a draft', async () => {
    await h.store.putEpisode(old());
    h.translate.impl = failAfterFirstBatch;
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();

    expect(h.translations[0]!.cues).toEqual(SCANNED);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['O1', 'O2', 'O3']);
    expect(ep.translation).toEqual(OLD);
    expect(texts(ep.retranslation?.cues)).toEqual(['N1', undefined, undefined]);
    expect(ep.retranslation?.translation).toMatchObject({ complete: false });
    expect(h.overlays).toEqual([]);
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'quota' }, untranslated: 2 });
    // The popup offers "Dịch tiếp", and that continues the draft.
    expect(isFullyTranslated(ep)).toBe(false);
    expect(planStart(ep)).toBe('translating');
  });

  it('"Dịch tiếp" after a failed retranslate sends only the draft lines left, then swaps the draft in', async () => {
    await h.store.putEpisode(old());
    h.translate.impl = failAfterFirstBatch;
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();

    h.translate.impl = okTranslate;
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'translating', mode: 'retranslate' });
    await h.job.settled();
    expect(texts(h.translations[1]!.cues)).toEqual(['N1', undefined, undefined]);
    expect(h.translations[1]!.keep).toBe(true);
    const ep = (await h.store.getEpisode(KEY_A))!;
    // okTranslate answers every line it is sent; the runner keeps N1 since it already had text.
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
    expect(ep.retranslation).toBeUndefined();
    expect(ep.translation).toMatchObject({ model: expect.any(String), at: 1_000, complete: true });
    expect(isFullyTranslated(ep)).toBe(true);
    expect(h.overlays.at(-1)!.msg.cues).toEqual(ep.cues);
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });

  it('a successful retranslate replaces the old translation and leaves no draft', async () => {
    await h.store.putEpisode(old());
    const midRun: Array<Episode | undefined> = [];
    h.translate.impl = async (cues, _s, o) => {
      const out = translated(cues);
      o.onProgress?.(1, 2, out.slice(0, 2).concat(cues.slice(2).map((c) => ({ ...c }))));
      await new Promise((r) => setTimeout(r, 0));
      midRun.push(await h.store.getEpisode(KEY_A));
      o.onProgress?.(2, 2, out);
      return { cues: out, errors: [], diag: '', calls: 2 };
    };
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();

    // Mid-run the store (and so the overlay's lookups) still has the old lines.
    expect(texts(midRun[0]!.cues)).toEqual(['O1', 'O2', 'O3']);
    expect(texts(midRun[0]!.retranslation?.cues)).toEqual(['V1', 'V2', undefined]);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'V2', 'V3']);
    expect(ep.translation).toMatchObject({ complete: true, at: 1_000 });
    expect(ep).not.toHaveProperty('retranslation');
    expect(h.overlays.at(-1)!.msg.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
  });

  it('a stopped retranslate keeps the old translation and the batches already done', async () => {
    await h.store.putEpisode(old());
    const entered = deferred();
    h.translate.impl = (cues, _s, o) => {
      o.onProgress?.(
        1,
        3,
        cues.map((c, i) => (i === 0 ? { ...c, text: 'N1' } : { ...c })),
      );
      entered.resolve();
      return untilAborted(o.signal!, () => {});
    };
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await entered.promise;
    await h.job.stop();
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['O1', 'O2', 'O3']);
    expect(texts(ep.retranslation?.cues)).toEqual(['N1', undefined, undefined]);
  });

  it('a stop before the first batch changes nothing', async () => {
    const saved = old();
    await h.store.putEpisode(saved);
    h.translate.impl = (_c, _s, o) => untilAborted(o.signal!, () => {});
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.stop();
    await h.job.settled();
    expect(await h.store.getEpisode(KEY_A)).toEqual(saved);
  });

  it('starting retranslate again throws an unfinished draft away and sends every line', async () => {
    await h.store.putEpisode(
      old({ retranslation: { cues: SCANNED.map((c, i) => (i === 0 ? { ...c, text: 'N1' } : { ...c })) } }),
    );
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(h.translations[0]!.cues).toEqual(SCANNED);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'V2', 'V3']);
    expect(ep).not.toHaveProperty('retranslation');
  });

  it('a line the model leaves blank keeps its old text when the draft is swapped in', async () => {
    await h.store.putEpisode(old());
    h.translate.impl = async (cues) => ({
      cues: cues.map((c, k) => (k === 1 ? { ...c } : { ...c, text: `V${k + 1}` })),
      errors: [{ index: 1, reason: 'missing' }],
      diag: '',
      calls: 1,
    });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'O2', 'V3']);
    expect(ep.translation?.complete).toBe(true);
    expect(ep).not.toHaveProperty('retranslation');
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });

  it('a line edited on the overlay during the retranslate survives the swap', async () => {
    await h.store.putEpisode(old());
    const gate = deferred();
    h.translate.impl = async (cues, _s, o) => {
      const out = translated(cues);
      o.onProgress?.(1, 2, out.slice(0, 1).concat(cues.slice(1).map((c) => ({ ...c }))));
      await gate.promise;
      o.onProgress?.(2, 2, out);
      return { cues: out, errors: [], diag: '', calls: 2 };
    };
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await new Promise((r) => setTimeout(r, 0));
    // What the service worker's edit saver does: the edit lands on the live cues.
    const stored = (await h.store.getEpisode(KEY_A))!;
    const EDIT: Cue = { ...SCANNED[1]!, text: 'Sửa tay', edited: true };
    await h.store.putEpisode({ ...stored, cues: stored.cues.map((c, i) => (i === 1 ? EDIT : c)) });
    gate.resolve();
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'Sửa tay', 'V3']);
    expect(ep.cues[1]!.edited).toBe(true);
  });

  it('the persisted state of a retranslate remembers the mode', async () => {
    await h.store.putEpisode(old());
    const gate = deferred();
    h.translate.impl = async (cues, s, o) => {
      await gate.promise;
      return okTranslate(cues, s, o);
    };
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    expect(await persisted(h)).toMatchObject({ phase: 'translating', mode: 'retranslate' });
    gate.resolve();
    await h.job.settled();
    expect(await persisted(h)).not.toHaveProperty('mode');
  });

  it('resume during a retranslate, before the first batch saved: retranslates again, not ready', async () => {
    await h.store.putEpisode(old());
    await h.session.set({
      job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0, mode: 'retranslate' },
    });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(h.translations).toHaveLength(1);
    expect(h.translations[0]!.cues).toEqual(SCANNED);
    expect(texts((await h.store.getEpisode(KEY_A))!.cues)).toEqual(['V1', 'V2', 'V3']);
    expect(await job.get()).toMatchObject({ phase: 'ready' });
  });

  it('resume during a retranslate with a draft saved: continues the draft', async () => {
    await h.store.putEpisode(
      old({ retranslation: { cues: SCANNED.map((c, i) => (i === 0 ? { ...c, text: 'N1' } : { ...c })) } }),
    );
    await h.session.set({
      job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.3, mode: 'retranslate' },
    });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(texts(h.translations[0]!.cues)).toEqual(['N1', undefined, undefined]);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'V2', 'V3']);
    expect(ep).not.toHaveProperty('retranslation');
  });

  it('a first translation and its "Dịch tiếp" still work in place, with no draft', async () => {
    h.translate.impl = failAfterFirstBatch;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    let ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['N1', undefined, undefined]);
    expect(ep).not.toHaveProperty('retranslation');
    expect(h.states.some((s) => (s as JobStatus).mode)).toBe(false);

    h.translate.impl = okTranslate;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    ep = (await h.store.getEpisode(KEY_A))!;
    expect(texts(ep.cues)).toEqual(['V1', 'V2', 'V3']);
    expect(ep).not.toHaveProperty('retranslation');
  });
});

describe('lines the user edited (B-06)', () => {
  const EDITED: Cue = { start: 3, end: 4, source: '再见', text: 'Hẹn gặp lại', edited: true };
  const withEdit = (complete: boolean) =>
    episode({
      cues: [{ ...SCANNED[0]!, text: 'V1' }, EDITED, { ...SCANNED[2]! }],
      translation: { provider: 'gemini', model: 'm', at: 1, complete },
    });

  it('retranslate keeps the edited line and sends it as already translated', async () => {
    await h.store.putEpisode({
      ...withEdit(true),
      cues: [{ ...SCANNED[0]!, text: 'V1' }, EDITED, { ...SCANNED[2]!, text: 'V3' }],
    });
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(h.translations[0]!.cues).toEqual([{ ...SCANNED[0]! }, EDITED, { ...SCANNED[2]! }]);
    expect(h.translations[0]!.keep).toBe(true);
    const ep = (await h.store.getEpisode(KEY_A))!;
    // okTranslate answers every line; the edit still wins.
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'Hẹn gặp lại', 'V3']);
    expect(ep.cues[1]!.edited).toBe(true);
    expect(h.overlays.at(-1)!.msg.cues[1]).toEqual(EDITED);
  });

  it('continue keeps the edited line', async () => {
    await h.store.putEpisode(withEdit(false));
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues[1]).toEqual(EDITED);
    expect(ep.cues[2]!.text).toBe('V3');
  });

  it('an edit saved while the translation runs is not overwritten', async () => {
    await h.store.putEpisode(episode());
    const gate = deferred();
    h.translate.impl = async (cues, _s, o) => {
      const out = translated(cues);
      o.onProgress?.(1, 2, out.slice(0, 1).concat(cues.slice(1).map((c) => ({ ...c }))));
      await gate.promise;
      o.onProgress?.(2, 2, out);
      return { cues: out, errors: [], diag: '', calls: 2 };
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await new Promise((r) => setTimeout(r, 0));
    // What the service worker does on an overlay-edit, mid-run.
    const stored = (await h.store.getEpisode(KEY_A))!;
    await h.store.putEpisode({ ...stored, cues: stored.cues.map((c, i) => (i === 1 ? EDITED : c)) });
    gate.resolve();
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'Hẹn gặp lại', 'V3']);
    expect(ep.translation?.complete).toBe(true);
  });

  it('rescan replaces the episode, edits included', async () => {
    await h.store.putEpisode(withEdit(true));
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'rescan' });
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues.some((c) => c.edited)).toBe(false);
    expect(ep.cues[1]!.text).toBe('V2');
  });
});

describe('lines the model left without text', () => {
  it('leave the translation incomplete, and the next start sends only those lines', async () => {
    h.translate.impl = async (cues) => ({
      cues: cues.map((c, k) => (k === 1 ? { ...c } : { ...c, text: `V${k + 1}` })),
      errors: [{ index: 1, reason: 'missing' }],
      diag: '',
      calls: 1,
    });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.translation?.complete).toBe(false);
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', undefined, 'V3']);

    h.translate.impl = okTranslate;
    await h.job.stop();
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'translating' });
    await h.job.settled();
    expect(h.translations[1]!.cues.map((c) => c.text)).toEqual(['V1', undefined, 'V3']);
    expect(h.translations[1]!.keep).toBe(true);
    expect((await h.store.getEpisode(KEY_A))!.translation?.complete).toBe(true);
  });
});

describe('busy provider (B-03)', () => {
  it('shows the wait for the server while translating, then clears it', async () => {
    h.translate.impl = async (cues, _s, o) => {
      o.onWait?.({ seconds: 2 });
      o.onWait?.({ seconds: 1 });
      o.onWait?.(null);
      return okTranslate(cues, _s, o);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const states = h.states as JobStatus[];
    expect(states.flatMap((s) => (s.wait ? [s.wait.seconds] : []))).toEqual([2, 1]);
    const last = states.findIndex((s) => s.wait?.seconds === 1);
    expect(states[last]).toMatchObject({ phase: 'translating' });
    // The next state is still translating, with the wait gone.
    expect(states[last + 1]).toMatchObject({ phase: 'translating' });
    expect(states[last + 1]).not.toHaveProperty('wait');
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    expect((await h.job.get()) as JobStatus).not.toHaveProperty('wait');
  });

  it('a translation error carries the exact number of lines still without text', async () => {
    h.translate.impl = async (cues, _s, o) => {
      const out = cues.map((c, k) => (k === 1 ? { ...c } : { ...c, text: `V${k + 1}` }));
      o.onProgress?.(1, 1, out);
      return { cues: out, errors: [], diag: '', calls: 12, failure: { code: 'server', status: 503, message: 'x' } };
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'server' }, untranslated: 1 });
    expect((await h.store.getEpisode(KEY_A))!.cues.map((c) => c.text)).toEqual(['V1', undefined, 'V3']);

    // "Continue translating" hands the translator the saved lines, so only the missing one is sent.
    h.translate.impl = okTranslate;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.translations[1]!.cues.map((c) => c.text)).toEqual(['V1', undefined, 'V3']);
    expect(h.translations[1]!.keep).toBe(true);
    expect(await h.job.get()).not.toHaveProperty('untranslated');
  });

  it('passes the advanced batch size from the store, or none for the default', async () => {
    const sizes: Array<number | undefined> = [];
    h.translate.impl = async (cues, s, o) => {
      sizes.push(o.batchSize);
      return okTranslate(cues, s, o);
    };
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    await h.store.putBatchSize(60);
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(sizes).toEqual([undefined, 60]);
  });
});

describe('errors at each step', () => {
  it('start: a page without a usable URL', async () => {
    expect(await h.job.start({ tabId: TAB, url: '' })).toMatchObject({
      phase: 'error',
      tabId: TAB,
      error: { code: 'bad-url' },
    });
    expect(h.scans).toEqual([]);
  });

  it('start: no subtitle region for the site', async () => {
    const st = await h.job.start({ tabId: TAB, url: 'https://www.youtube.com/watch?v=abc' });
    expect(st).toMatchObject({ phase: 'error', episodeKey: 'youtube:abc', error: { code: 'no-region' } });
    expect(await persisted(h)).toEqual(st);
    expect(h.scans).toEqual([]);
  });

  it.each(['no-video', 'region-off-screen', 'capture', 'scan'] as const)(
    'scanning: %s from the scanner, nothing saved',
    async (code) => {
      h.scan.impl = async () => {
        throw new JobError(code, `failed: ${code}`);
      };
      await h.job.start({ tabId: TAB, url: URL_A });
      await h.job.settled();
      expect(h.phases()).toEqual(['scanning', 'error']);
      expect(await h.job.get()).toMatchObject({ error: { code, message: `failed: ${code}` }, episodeKey: KEY_A });
      expect(await h.store.getEpisode(KEY_A)).toBeUndefined();
      expect(h.translations).toEqual([]);
    },
  );

  it('scanning: an unexpected throw becomes internal', async () => {
    h.scan.impl = async () => {
      throw new TypeError('boom');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'internal', message: 'boom' } });
  });

  it('scanning: a scan that read nothing is an error and is not saved', async () => {
    h.scan.impl = async () => ({ cues: [], videoSeconds: 180, scanRate: 8, holes: [] });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'no-cues' } });
    expect(await h.store.getEpisode(KEY_A)).toBeUndefined();
  });

  it.each(['no-key', 'bad-key', 'quota', 'network', 'server', 'provider'] as TranslateErrorCode[])(
    'translating: failure %s keeps the scanned episode in the store',
    async (code) => {
      h.translate.impl = async (cues) => ({
        cues: cues.map((c) => ({ ...c })),
        errors: [],
        diag: '',
        calls: 1,
        failure: { code, message: `failure ${code}` },
      });
      await h.job.start({ tabId: TAB, url: URL_A });
      await h.job.settled();
      expect(h.phases()).toEqual(['scanning', 'translating', 'error']);
      expect(await h.job.get()).toMatchObject({ error: { code, message: `failure ${code}` }, episodeKey: KEY_A });
      const ep = await h.store.getEpisode(KEY_A);
      expect(ep?.cues.map((c) => c.source)).toEqual(SCANNED.map((c) => c.source));
      expect(ep?.scanRate).toBe(7.6);
      expect(ep?.translation?.complete).not.toBe(true);
      expect(h.overlays).toEqual([]);
    },
  );

  it('translating: batches saved before a failure stay saved, and the next start resumes at translating', async () => {
    h.translate.impl = async (cues, _s, o) => {
      const partial = cues.map((c, i) => (i === 0 ? { ...c, text: 'V1' } : { ...c }));
      o.onProgress?.(1, 2, partial);
      return { cues: partial, errors: [], diag: '', calls: 2, failure: { code: 'quota', message: 'HTTP 429' } };
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', undefined, undefined]);
    expect(ep.translation).toMatchObject({ complete: false, provider: 'gemini' });

    // error -> translating on the next click, with no rescan.
    h.translate.impl = okTranslate;
    h.states.length = 0;
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'translating' });
    await h.job.settled();
    expect(h.phases()).toEqual(['translating', 'ready']);
    expect(h.scans).toHaveLength(1);
  });

  it('translating: an unexpected throw becomes internal, the episode is kept', async () => {
    h.translate.impl = async () => {
      throw new Error('boom');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'internal', message: 'boom' } });
    expect((await h.store.getEpisode(KEY_A))?.cues).toHaveLength(3);
  });

  it('ready: the overlay cannot show the cues', async () => {
    h.overlay.impl = async () => {
      throw new JobError('overlay', 'no-video');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'error']);
    expect(await h.job.get()).toMatchObject({ error: { code: 'overlay' } });
    // The translation is complete, so the next click goes straight to ready.
    h.overlay.impl = async () => {};
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'ready' });
  });

  it('ready: an overlay still waiting for its video is ready, flagged pending (the translation is saved)', async () => {
    h.overlay.impl = async () => ({ pending: true });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    expect(await h.job.get()).toEqual({
      phase: 'ready',
      tabId: TAB,
      episodeKey: KEY_A,
      progress: 1,
      overlayPending: true,
    });
    expect((await h.store.getEpisode(KEY_A))?.translation?.complete).toBe(true);
    // Shown at once next time: no flag.
    h.overlay.impl = async () => ({});
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 });
  });

  it('ready shortcut: overlay failure is an error too', async () => {
    await h.store.putEpisode(
      episode({ cues: translated(SCANNED), translation: { provider: 'gemini', model: 'm', at: 1, complete: true } }),
    );
    h.overlay.impl = async () => {
      throw new JobError('overlay', 'no-video');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['ready', 'error']);
  });

  it('error -> scanning when started again after a scan error', async () => {
    h.scan.impl = async () => {
      throw new JobError('no-video', 'x');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    h.scan.impl = okScan;
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'scanning' });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
    expect((await h.job.get()).error).toBeUndefined();
  });
});

describe('stop', () => {
  it('during scanning: the scanner puts the video back before idle, nothing is saved', async () => {
    const order: string[] = [];
    const entered = deferred();
    h.scan.impl = (_req, hooks) => {
      entered.resolve();
      return untilAborted(hooks.signal, () => order.push('video restored'));
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await entered.promise;
    const st = await h.job.stop();
    order.push('stop returned');
    expect(order).toEqual(['video restored', 'stop returned']);
    expect(st).toEqual({ phase: 'idle', tabId: TAB, episodeKey: KEY_A, progress: 0 });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'idle']);
    expect(await persisted(h)).toEqual(st);
    expect(await h.store.getEpisode(KEY_A)).toBeUndefined();
    expect(h.translations).toEqual([]);
  });

  it('during translating: idle, the scanned episode and saved batches are kept', async () => {
    const entered = deferred();
    h.translate.impl = (cues, _s, o) => {
      o.onProgress?.(
        1,
        3,
        cues.map((c, i) => (i === 0 ? { ...c, text: 'V1' } : { ...c })),
      );
      entered.resolve();
      return untilAborted(o.signal!, () => {});
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await entered.promise;
    await h.job.stop();
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'idle']);
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', undefined, undefined]);
    expect(ep.translation?.complete).toBe(false);
    expect(h.overlays).toEqual([]);
  });

  it('a scan that finishes right after stop does not move the state on', async () => {
    const gate = deferred<ScanOutcome>();
    h.scan.impl = () => gate.promise;
    await h.job.start({ tabId: TAB, url: URL_A });
    const stopping = h.job.stop();
    gate.resolve({ cues: SCANNED, videoSeconds: 1, scanRate: 1, holes: [] });
    await stopping;
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'idle' });
    expect(h.translations).toEqual([]);
  });

  /** A first scan whose cleanup after a stop waits on `restore`; later scans succeed. */
  function slowCleanupScan(order: string[], restore: Promise<void>, entered: () => void): ScanImpl {
    let n = 0;
    return (req, hooks) => {
      if (++n > 1) {
        order.push('new scan');
        return okScan(req, hooks);
      }
      entered();
      return new Promise((_, reject) => {
        hooks.signal.addEventListener('abort', () => {
          void restore.then(() => {
            order.push('old video restored');
            reject(hooks.signal.reason);
          });
        });
      });
    };
  }

  it('a start right after stop waits for the stopped scan to put the video back', async () => {
    const order: string[] = [];
    const restore = deferred();
    const entered = deferred();
    h.scan.impl = slowCleanupScan(order, restore.promise, entered.resolve);
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'rescan' });
    await entered.promise;
    const stopped = h.job.stop();
    await new Promise((r) => setTimeout(r, 0));
    // The popup already shows idle, so the user can click again before the cleanup is over.
    expect(await h.job.get()).toMatchObject({ phase: 'idle' });
    const started = h.job.start({ tabId: TAB, url: URL_A, mode: 'rescan' });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);
    restore.resolve();
    expect(await started).toMatchObject({ phase: 'scanning' });
    await stopped;
    await h.job.settled();
    expect(order).toEqual(['old video restored', 'new scan']);
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });

  it('a stopped run whose cleanup hangs does not keep a new start waiting forever', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const order: string[] = [];
      const entered = deferred();
      h.scan.impl = slowCleanupScan(order, new Promise(() => {}), entered.resolve);
      await h.job.start({ tabId: TAB, url: URL_A });
      await entered.promise;
      void h.job.stop();
      let result: JobStatus | undefined;
      void h.job.start({ tabId: TAB, url: URL_A }).then((s) => (result = s));
      await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ phase: 'scanning' });
      expect(order).toEqual(['new scan']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('from ready and from error: back to idle', async () => {
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.stop()).toMatchObject({ phase: 'idle' });
    await h.job.start({ tabId: TAB, url: 'https://www.youtube.com/watch?v=abc' });
    expect(await h.job.get()).toMatchObject({ phase: 'error' });
    expect(await h.job.stop()).toMatchObject({ phase: 'idle' });
    expect((await h.job.get()).error).toBeUndefined();
  });
});

describe('concurrency and service worker restarts', () => {
  it('start while a run is active does nothing', async () => {
    const gate = deferred<ScanOutcome>();
    h.scan.impl = () => gate.promise;
    await h.job.start({ tabId: TAB, url: URL_A });
    expect(await h.job.start({ tabId: 99, url: URL_A })).toMatchObject({ phase: 'scanning', tabId: TAB });
    gate.resolve(
      await okScan(
        { tabId: TAB, region: REGION, rate: 4 },
        { signal: new AbortController().signal, onProgress: () => {} },
      ),
    );
    await h.job.settled();
    expect(h.scans).toHaveLength(1);
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });

  it('a new worker reads the state from the session', async () => {
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.restart().get()).toMatchObject({ phase: 'ready', episodeKey: KEY_A });
  });

  it('resume after a restart mid-scan: video put back, error interrupted', async () => {
    await h.session.set({ job: { phase: 'scanning', tabId: TAB, episodeKey: KEY_A, progress: 0.4 } });
    const job = h.restart();
    await job.resume();
    expect(h.cleanups).toEqual([TAB]);
    expect(await job.get()).toMatchObject({ phase: 'error', tabId: TAB, error: { code: 'interrupted' } });
    // The next click scans again.
    expect(await job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'scanning' });
    await job.settled();
  });

  it('resume after a restart mid-translation: translation restarts from the store', async () => {
    await h.store.putEpisode(episode());
    await h.session.set({ job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.5 } });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(h.scans).toEqual([]);
    expect(await job.get()).toMatchObject({ phase: 'ready' });
  });

  it('resume when idle, ready or error does nothing', async () => {
    for (const st of [
      { phase: 'idle', progress: 0 },
      { phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 },
      { phase: 'error', progress: 0, error: { code: 'quota', message: 'x' } },
    ] as JobState[]) {
      await h.session.set({ job: st });
      const job = h.restart();
      await job.resume();
      expect(await job.get()).toEqual(st);
    }
    expect(h.cleanups).toEqual([]);
    expect(h.translations).toEqual([]);
  });
});

describe('character table (B-05)', () => {
  const NEW_CAST: Cast = { members: [{ name: '甲', gender: 'male' }], address: [] };
  const OLD_CAST: Cast = { members: [{ name: '乙' }], address: [] };
  let seenOptions: TranslateOptions[];
  beforeEach(() => {
    seenOptions = [];
    // Like translateCues: reuses the saved table when on, otherwise generates one; reports it before the first batch.
    h.translate.impl = async (cues, _s, o) => {
      seenOptions.push(o);
      const cast = o.useCast ? (o.savedCast ?? NEW_CAST) : undefined;
      if (cast) o.onCast?.(cast);
      const out = translated(cues);
      o.onProgress?.(1, 1, out);
      return { cues: out, errors: [], diag: '', calls: 1, ...(cast ? { cast } : {}) };
    };
  });

  it('is off by default', async () => {
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(seenOptions[0]!.useCast).toBe(false);
    expect((await h.store.getEpisode(KEY_A))!.cast).toBeUndefined();
  });

  it('turned on: saved on the episode after a fresh scan', async () => {
    await h.store.putCastEnabled(true);
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(seenOptions[0]).toMatchObject({ useCast: true, savedCast: undefined });
    expect((await h.store.getEpisode(KEY_A))!.cast).toEqual(NEW_CAST);
  });

  it('Continue reuses the saved table', async () => {
    await h.store.putCastEnabled(true);
    await h.store.putEpisode(
      episode({ cast: OLD_CAST, translation: { provider: 'gemini', model: 'm', at: 1, complete: false } }),
    );
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(seenOptions[0]).toMatchObject({ useCast: true, savedCast: OLD_CAST });
    expect((await h.store.getEpisode(KEY_A))!.cast).toEqual(OLD_CAST);
  });

  it('Retranslate drops the saved table and makes a new one', async () => {
    await h.store.putCastEnabled(true);
    await h.store.putEpisode(
      episode({
        cues: translated(SCANNED),
        cast: OLD_CAST,
        translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
      }),
    );
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(seenOptions[0]!.savedCast).toBeUndefined();
    expect((await h.store.getEpisode(KEY_A))!.cast).toEqual(NEW_CAST);
  });

  it('turned off: no table asked for; Retranslate saves none, Continue keeps the old one untouched', async () => {
    await h.store.putCastEnabled(false);
    await h.store.putEpisode(
      episode({ cast: OLD_CAST, translation: { provider: 'gemini', model: 'm', at: 1, complete: false } }),
    );
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(seenOptions[0]!.useCast).toBe(false);
    expect((await h.store.getEpisode(KEY_A))!.cast).toEqual(OLD_CAST);

    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(seenOptions[1]!.useCast).toBe(false);
    expect((await h.store.getEpisode(KEY_A))!.cast).toBeUndefined();
  });

  it('a run whose cast call failed saves no table and still ends ready', async () => {
    h.translate.impl = async (cues, _s, o) => {
      const out = translated(cues);
      o.onProgress?.(1, 1, out);
      return { cues: out, errors: [], diag: 'cast: skipped, Server error (HTTP 503)', calls: 3 };
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
    const ep = (await h.store.getEpisode(KEY_A))!;
    expect(ep.cast).toBeUndefined();
    expect(ep.translation).toMatchObject({ complete: true });
  });
});

describe('the page moves to another video during the run (C-10)', () => {
  const KEY_B = 'douyin:7300000000000000002';
  const movedScan: ScanImpl = async (req, hooks) => ({ ...(await okScan(req, hooks)), pageMoved: true });

  it('hasPageMoved: the tab key wins when known, else the scan report', () => {
    expect(hasPageMoved(KEY_A, KEY_A, true)).toBe(false);
    expect(hasPageMoved(KEY_A, KEY_B, false)).toBe(true);
    expect(hasPageMoved(KEY_A, undefined, true)).toBe(true);
    expect(hasPageMoved(KEY_A, undefined, false)).toBe(false);
  });

  it('the scan reports a move: saved under the scanned key, ready, and flagged', async () => {
    h.scan.impl = movedScan;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'translating', 'ready']);
    const final = { phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1, pageMoved: true };
    expect(await h.job.get()).toEqual(final);
    expect(await persisted(h)).toEqual(final);
    expect((await h.store.getEpisode(KEY_A))?.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
    expect(await h.store.getEpisode(KEY_B)).toBeUndefined();
  });

  it('the tab shows another video at the end: ready and flagged, even if the overlay fails', async () => {
    h.page.key = async () => KEY_B;
    h.overlay.impl = async () => {
      throw new JobError('overlay', 'no reply');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1, pageMoved: true });
    // Still handed to the overlay, which shows the cues if the user goes back to the scanned video.
    expect(h.overlays).toHaveLength(1);
    expect(h.overlays[0]!.msg.episodeKey).toBe(KEY_A);
  });

  it('back on the scanned video by the end: plain ready, and an overlay failure is still an error', async () => {
    h.scan.impl = movedScan;
    h.page.key = async () => KEY_A;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 });

    h.overlay.impl = async () => {
      throw new JobError('overlay', 'no-video');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toMatchObject({ phase: 'error', error: { code: 'overlay' } });
  });

  it('start-again because the page moved: the error carries the key the page moved to', async () => {
    h.scan.impl = async () => {
      throw new JobError('start-again', 'The page moved to another video while OCR started', undefined, KEY_B);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    const st = await h.job.get();
    expect(st).toMatchObject({ phase: 'error', tabId: TAB, episodeKey: KEY_A, movedTo: KEY_B });
    expect(st.error?.code).toBe('start-again');
    expect(await persisted(h)).toEqual(st);
  });

  it.each(['start-again', 'scan-stalled', 'capture', 'overlay'] as const)(
    '%s while the tab shows another video: the error carries the tab key',
    async (code) => {
      h.page.key = async () => KEY_B;
      h.scan.impl = async () => {
        throw new JobError(code, `failed: ${code}`);
      };
      await h.job.start({ tabId: TAB, url: URL_A });
      await h.job.settled();
      expect(await h.job.get()).toMatchObject({ phase: 'error', episodeKey: KEY_A, movedTo: KEY_B, error: { code } });
    },
  );

  it('an error on the scanned video, or with an unreadable tab key, carries no moved key', async () => {
    h.scan.impl = async () => {
      throw new JobError('scan-stalled', 'stalled');
    };
    h.page.key = async () => KEY_A;
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).not.toHaveProperty('movedTo');
    h.page.key = async () => {
      throw new Error('No tab with id');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).not.toHaveProperty('movedTo');
  });

  it('a stop while the tab key is read still ends idle', async () => {
    const gate = deferred<string | undefined>();
    h.page.key = () => gate.promise;
    h.scan.impl = async () => {
      throw new JobError('scan-stalled', 'stalled');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await vi.waitFor(() => expect(h.phases()).toEqual(['scanning']));
    await new Promise((r) => setTimeout(r, 0));
    // The stop waits for the run to wind down, which waits for the tab key.
    const stopped = h.job.stop();
    await vi.waitFor(() => expect(h.phases()).toEqual(['scanning', 'idle']));
    gate.resolve(KEY_B);
    await stopped;
    await h.job.settled();
    expect(h.phases()).toEqual(['scanning', 'idle']);
    expect(await h.job.get()).toMatchObject({ phase: 'idle' });
  });

  it('interrupted by a worker restart after the tab moved: the error carries the tab key', async () => {
    h.page.key = async () => KEY_B;
    await h.session.set({ job: { phase: 'scanning', tabId: TAB, episodeKey: KEY_A, progress: 0.4 } });
    const job = h.restart();
    await job.resume();
    expect(await job.get()).toMatchObject({ phase: 'error', error: { code: 'interrupted' }, movedTo: KEY_B });
  });

  it('an unreadable tab key does not flag a run whose scan saw no move', async () => {
    h.page.key = async () => {
      throw new Error('No tab with id');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 });
  });
});

describe('API key bound to its server (rule 1)', () => {
  it('fails no-key before scanning when the base URL now points at another server', async () => {
    await h.store.putSettings({
      provider: 'openai-compatible',
      model: 'llama',
      baseUrl: 'https://api.groq.com/openai/v1',
    });
    await h.store.putKey('openai-compatible', 'gsk-groq');
    await h.store.putSettings({ baseUrl: undefined }); // would fall back to api.openai.com
    const st = await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(st).toMatchObject({ phase: 'error', error: { code: 'no-key' } });
    expect(h.scans).toEqual([]);
    expect(h.translations).toEqual([]);
  });

  it('hands the run the key for the server it was saved for', async () => {
    await h.store.putSettings({
      provider: 'openai-compatible',
      model: 'llama',
      baseUrl: 'https://api.groq.com/openai/v1',
    });
    await h.store.putKey('openai-compatible', 'gsk-groq');
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.translations[0]!.apiKey).toBe('gsk-groq');
  });
});

describe('key check before the run starts', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const DONE = { provider: 'gemini', model: 'm', at: 1, complete: true };

  it('no key: fails no-key at once, the video is never scanned', async () => {
    await h.store.putKey('gemini', '');
    const st = await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(st).toMatchObject({ phase: 'error', tabId: TAB, episodeKey: KEY_A, error: { code: 'no-key' } });
    expect(h.phases()).toEqual(['error']);
    expect(h.scans).toEqual([]);
    expect(h.cleanups).toEqual([]);
    expect(h.translations).toEqual([]);
    expect(await h.store.getEpisode(KEY_A)).toBeUndefined();
  });

  it('the error never carries the key', async () => {
    await h.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.store.putKey('openai-compatible', 'gsk-SECRET-groq');
    await h.store.putSettings({ baseUrl: 'https://openrouter.ai/api/v1' });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(JSON.stringify(h.states)).not.toContain('SECRET');
    expect(JSON.stringify(await persisted(h))).not.toContain('SECRET');
  });

  it.each(['rescan', 'retranslate'] as const)('mode %s without a key: nothing scanned or written', async (mode) => {
    const draft = { cues: SCANNED.map((c) => ({ ...c })) };
    const saved = episode({ cues: translated(SCANNED), translation: DONE, retranslation: draft });
    await h.store.putEpisode(saved);
    await h.store.putKey('gemini', '');
    expect(await h.job.start({ tabId: TAB, url: URL_A, mode })).toMatchObject({ error: { code: 'no-key' } });
    await h.job.settled();
    expect(h.scans).toEqual([]);
    expect(await h.store.getEpisode(KEY_A)).toEqual(saved);
  });

  it('scanned cues without a key: fails no-key without calling the provider', async () => {
    await h.store.putEpisode(episode());
    await h.store.putKey('gemini', '');
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ error: { code: 'no-key' } });
    expect(h.translations).toEqual([]);
  });

  it('a complete translation is shown without a key', async () => {
    await h.store.putEpisode(episode({ cues: translated(SCANNED), translation: DONE }));
    await h.store.putKey('gemini', '');
    expect(await h.job.start({ tabId: TAB, url: URL_A })).toMatchObject({ phase: 'ready' });
    await h.job.settled();
    expect(h.overlays).toHaveLength(1);
  });

  it('a control scan needs no key', async () => {
    await h.store.putKey('gemini', '');
    const job = createJob({
      store: h.store,
      session: { load: async () => undefined, save: async () => {} },
      broadcast: () => {},
      scan: async (req, hooks) => {
        h.scans.push(req);
        return okScan(req, hooks);
      },
      cleanupScan: async () => {},
      translate: okTranslate,
      showOverlay: async () => {},
      saveControlScan: async () => {},
    });
    expect(await job.start({ tabId: TAB, url: URL_A, mode: 'control' })).toMatchObject({ phase: 'scanning' });
    await job.settled();
    expect(h.scans).toHaveLength(1);
  });
});

describe('one settings snapshot for the key and the call', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const OPENROUTER = 'https://openrouter.ai/api/v1';
  let sent: Array<{ baseUrl: string | undefined; apiKey: string | undefined }>;

  beforeEach(async () => {
    await h.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.store.putKey('openai-compatible', 'gsk-groq');
    sent = [];
    h.translate.impl = (cues, s, o) => {
      sent.push({ baseUrl: s.baseUrl, apiKey: o.apiKey });
      return okTranslate(cues, s, o);
    };
  });

  /** Runs a scan during which `during` changes the stored settings. */
  async function runChanging(during: () => Promise<void>): Promise<void> {
    h.scan.impl = async (req, hooks) => {
      await during();
      return okScan(req, hooks);
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
  }

  it('a key saved for another server mid-run is never sent to the run’s server', async () => {
    await runChanging(async () => {
      await h.store.putSettings({ baseUrl: OPENROUTER });
      await h.store.putKey('openai-compatible', 'sk-or-other');
    });
    // The run's snapshot still points at Groq; the OpenRouter key must not go there.
    expect(sent).toEqual([{ baseUrl: GROQ, apiKey: undefined }]);
  });

  it('settings moved to another server mid-run: the run still gets the key of its own server', async () => {
    await runChanging(() => h.store.putSettings({ baseUrl: OPENROUTER }).then(() => {}));
    expect(sent).toEqual([{ baseUrl: GROQ, apiKey: 'gsk-groq' }]);
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });
});

describe('no subtitle region on the site', () => {
  const URL_Y = 'https://www.youtube.com/watch?v=imp';
  const KEY_Y = 'youtube:imp';
  const imported = (over: Partial<Episode> = {}): Episode =>
    episode({
      key: KEY_Y,
      url: URL_Y,
      site: 'https://www.youtube.com',
      cues: [
        { start: 1, end: 2, source: '', text: 'Xin chào' },
        { start: 3, end: 4, source: '', text: 'Tạm biệt' },
      ],
      translation: { provider: 'import', model: 'srt', at: 1, complete: true },
      ...over,
    });

  it('an imported episode is shown at the default placement, without a scan or a key', async () => {
    await h.store.putEpisode(imported());
    await h.store.putKey('gemini', '');
    expect(await h.job.start({ tabId: TAB, url: URL_Y })).toMatchObject({ phase: 'ready', episodeKey: KEY_Y });
    await h.job.settled();
    expect(h.scans).toEqual([]);
    expect(h.translations).toEqual([]);
    expect(h.overlays).toHaveLength(1);
    expect(h.overlays[0]!.msg.region).toEqual(DEFAULT_REGION);
    expect(h.overlays[0]!.msg.cues.map((c) => c.text)).toEqual(['Xin chào', 'Tạm biệt']);
  });

  it('a saved translation still uses the region the site has', async () => {
    await h.store.putEpisode(imported({ key: KEY_A, url: URL_A }));
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(h.overlays[0]!.msg.region).toEqual(REGION);
  });

  it('scanned cues are translated and shown without a region', async () => {
    await h.store.putEpisode(episode({ key: KEY_Y, url: URL_Y, site: 'https://www.youtube.com' }));
    await h.job.start({ tabId: TAB, url: URL_Y });
    await h.job.settled();
    expect(h.phases()).toEqual(['translating', 'ready']);
    expect(h.overlays[0]!.msg.region).toEqual(DEFAULT_REGION);
  });

  it.each(['rescan', 'control'] as const)('mode %s still needs a region', async (mode) => {
    await h.store.putEpisode(imported());
    const st = await h.job.start({ tabId: TAB, url: URL_Y, mode });
    expect(st).toMatchObject({ phase: 'error', error: { code: 'no-region' } });
    expect(h.scans).toEqual([]);
  });
});

describe('resume after a worker restart mid-translation', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const OPENROUTER = 'https://openrouter.ai/api/v1';
  let sent: Array<{ baseUrl: string | undefined; apiKey: string | undefined }>;

  beforeEach(() => {
    sent = [];
    h.translate.impl = (cues, s, o) => {
      sent.push({ baseUrl: s.baseUrl, apiKey: o.apiKey });
      return okTranslate(cues, s, o);
    };
  });

  it('restores the tab, the episode key and the mode, and reads one new settings snapshot', async () => {
    await h.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.store.putKey('openai-compatible', 'gsk-groq');
    const live = { provider: 'openai-compatible', model: 'llama', at: 1, complete: true };
    await h.store.putEpisode(
      episode({
        cues: translated(SCANNED),
        translation: live,
        retranslation: { cues: SCANNED.map((c) => ({ ...c })) },
      }),
    );
    await h.session.set({
      job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.5, mode: 'retranslate' } as JobStatus,
    });
    // While the worker was down the user pointed the settings at another server and saved a key for it.
    await h.store.putSettings({ baseUrl: OPENROUTER });
    await h.store.putKey('openai-compatible', 'sk-or');
    const job = h.restart();
    await job.resume();
    expect(h.states[0]).toMatchObject({ phase: 'translating', tabId: TAB, episodeKey: KEY_A, mode: 'retranslate' });
    await job.settled();
    expect(h.scans).toEqual([]);
    // Key and call from the same snapshot: the OpenRouter key goes to OpenRouter, never to Groq.
    expect(sent).toEqual([{ baseUrl: OPENROUTER, apiKey: 'sk-or' }]);
    expect(await job.get()).toMatchObject({ phase: 'ready', tabId: TAB, episodeKey: KEY_A });
  });

  it('a key now bound to another server: no-key at once, nothing sent', async () => {
    await h.store.putEpisode(episode());
    await h.session.set({ job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.5 } });
    await h.store.putSettings({ provider: 'openai-compatible', model: 'llama', baseUrl: GROQ });
    await h.store.putKey('openai-compatible', 'gsk-groq');
    await h.store.putSettings({ baseUrl: OPENROUTER });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(await job.get()).toMatchObject({ phase: 'error', tabId: TAB, episodeKey: KEY_A, error: { code: 'no-key' } });
    expect(sent).toEqual([]);
  });

  it('keeps the key it was saving under, even when the stored URL now gives another key', async () => {
    // Saved under KEY_A, with a URL whose key differs (as after a change to the key rules).
    await h.store.putEpisode(episode({ url: 'https://www.douyin.com/video/7300000000000000002' }));
    await h.session.set({ job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.5 } });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(h.scans).toEqual([]);
    expect(await job.get()).toMatchObject({ phase: 'ready', episodeKey: KEY_A });
    expect((await h.store.getEpisode(KEY_A))?.translation?.complete).toBe(true);
  });

  it('never scans, even when the episode lost its lines', async () => {
    await h.store.putEpisode(episode({ cues: [] }));
    await h.session.set({ job: { phase: 'translating', tabId: TAB, episodeKey: KEY_A, progress: 0.5 } });
    const job = h.restart();
    await job.resume();
    await job.settled();
    expect(h.scans).toEqual([]);
    expect(await job.get()).toMatchObject({ phase: 'error', error: { code: 'interrupted' } });
  });
});

describe('glossary', () => {
  const OLD = { provider: 'gemini', model: 'old', at: 1, complete: true };
  /** The glossary each translate call got. */
  let glossaries: Array<TranslateOptions['glossary']>;
  beforeEach(async () => {
    glossaries = [];
    const inner = h.translate.impl;
    h.translate.impl = (cues, s, o) => {
      glossaries.push(o.glossary);
      return inner(cues, s, o);
    };
    await h.store.putGlossary(null, [
      { source: '你好', target: 'Chào chung' },
      { source: '再见', target: 'Tạm biệt' },
    ]);
    await h.store.putGlossary(URL_A, [{ source: '你好', target: 'Xin chào' }]);
  });

  const MERGED = [
    { source: '你好', target: 'Xin chào' },
    { source: '再见', target: 'Tạm biệt' },
  ];

  it.each([
    ['a first translation', 'auto' as const, () => episode()],
    [
      '"Dịch tiếp"',
      'auto' as const,
      () =>
        episode({
          cues: [{ ...SCANNED[0]!, text: 'x' }, SCANNED[1]!, SCANNED[2]!],
          translation: { ...OLD, complete: false },
        }),
    ],
    [
      '"Dịch lại" (draft)',
      'retranslate' as const,
      () => episode({ cues: SCANNED.map((c, i) => ({ ...c, text: `O${i + 1}` })), translation: OLD }),
    ],
    [
      'the draft left by a stopped "Dịch lại"',
      'auto' as const,
      () =>
        episode({
          cues: SCANNED.map((c, i) => ({ ...c, text: `O${i + 1}` })),
          translation: OLD,
          retranslation: { cues: [{ ...SCANNED[0]!, text: 'N1' }, SCANNED[1]!, SCANNED[2]!] },
        }),
    ],
  ])('%s gets the site glossary over the shared one', async (_name, mode, ep) => {
    await h.store.putEpisode(ep());
    await h.job.start({ tabId: TAB, url: URL_A, mode });
    await h.job.settled();
    expect(glossaries).toEqual([MERGED]);
  });

  it('goes without one when none is saved, or when it cannot be read', async () => {
    await h.store.putGlossary(null, []);
    await h.store.putGlossary(URL_A, []);
    await h.store.putEpisode(episode());
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(glossaries).toEqual([undefined]);

    vi.spyOn(h.store, 'getGlossaryFor').mockRejectedValue(new Error('storage'));
    await h.store.putEpisode(episode());
    await h.job.start({ tabId: TAB, url: URL_A, mode: 'retranslate' });
    await h.job.settled();
    expect(glossaries).toEqual([undefined, undefined]);
    expect(await h.job.get()).toMatchObject({ phase: 'ready' });
  });
});

describe('a scan that covered clearly less than the whole video', () => {
  it('isPartialScan: started after 5 s, or ended more than about 5% before the end; unknown length is never partial', () => {
    expect(isPartialScan(0.1, 599.8, 600)).toBe(false);
    expect(isPartialScan(4.9, 599.8, 600)).toBe(false);
    expect(isPartialScan(12, 599.8, 600)).toBe(true);
    expect(isPartialScan(0.1, 560, 600)).toBe(true);
    expect(isPartialScan(0.1, 575, 600)).toBe(false);
    // A short video: a couple of seconds short of the end is still the whole video.
    expect(isPartialScan(0.1, 28.5, 30)).toBe(false);
    expect(isPartialScan(0.1, 20, 30)).toBe(true);
    expect(isPartialScan(undefined, undefined, undefined)).toBe(false);
    expect(isPartialScan(12, 590, undefined)).toBe(true);
    expect(isPartialScan(0.1, 590, undefined)).toBe(false);
  });

  it('records the span and the duration on the episode, and flags the ready state', async () => {
    h.scan.impl = async (req, hooks) => ({ ...(await okScan(req, hooks)), videoSpan: [42, 599.8], duration: 600 });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.store.getEpisode(KEY_A)).toMatchObject({ scanStart: 42, scanEnd: 599.8, duration: 600 });
    const final = { phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1, partialScan: true };
    expect(await h.job.get()).toEqual(final);
  });

  it('a whole scan is a plain ready', async () => {
    h.scan.impl = async (req, hooks) => ({ ...(await okScan(req, hooks)), videoSpan: [0.1, 599.8], duration: 600 });
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.store.getEpisode(KEY_A)).toMatchObject({ scanStart: 0.1, scanEnd: 599.8, duration: 600 });
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 });
  });
});
