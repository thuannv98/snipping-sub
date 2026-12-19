import { beforeEach, describe, expect, it } from 'vitest';
import {
  createJob,
  JobError,
  mergeTranslations,
  hasPageMoved,
  isFullyTranslated,
  planStart,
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
    expect(h.scans).toEqual([{ tabId: TAB, region: REGION, rate: 4 }]);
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

  it('an unreadable tab key does not flag a run whose scan saw no move', async () => {
    h.page.key = async () => {
      throw new Error('No tab with id');
    };
    await h.job.start({ tabId: TAB, url: URL_A });
    await h.job.settled();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: TAB, episodeKey: KEY_A, progress: 1 });
  });
});
