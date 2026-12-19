// One-click run (A-05): scan -> translate -> ready, driven by the service worker.
//
//   idle ──start──> scanning ──> translating ──> ready
//     ^                │              │            │
//     └──── stop ──────┴──────────────┴────────────┘      any step ──failure──> error ──start──> ...
//
// Start shortcuts, from what the store already holds for the episode (mode `auto`):
//   complete translation          -> ready (overlay shown, nothing rescanned or retranslated)
//   scanned cues, incomplete text -> translating
//   nothing                       -> scanning
// Mode `retranslate` drops the saved translation and translates the scanned cues again; mode `rescan` scans again.
// The character table (B-05) is saved with the episode: Continue reuses it, Retranslate and rescan generate a new one.
// Lines the user edited on the overlay (`Cue.edited`, B-06) keep their text through Continue and Retranslate; only a
// rescan drops them (the popup asks first).
// Mode `control` (B-01) runs a control scan instead: 1x, fixed snaps, saved through `deps.saveControlScan` and never
// to the episode, never translated, ending in idle.
//
// The episode key is taken from the URL when the run starts and is the only key the run saves under: the page may move
// to another video mid-run (YouTube autoplay, C-10). The run then still ends ready, with `pageMoved` for the popup.
//
// The scan result is saved before translating, and translation progress after every batch, so a translation error or
// a stop never forces a rescan. The state lives in chrome.storage.session (through `deps.session`) so a service worker
// that was stopped and restarted can pick up: see `resume`.
//
// No `chrome` here: every side effect goes through JobDeps, so the machine is unit-tested with fakes.

import { keepEdits } from './cue-edit';
import type { JobErrorCode, JobStatus, StartMode } from './job-protocol';
import type { OverlayCuesMsg } from './overlay-protocol';
import { CONTROL_SNAP_MS, controlSeconds as controlSecondsOf, type ControlScan } from './control-scan';
import { episodeKey as keyOfUrl, type Store } from './store';
import type { RetryWait, TranslateOptions, TranslateResult } from './translate';
import type { Cue, Episode, JobState, RegionFrac, Settings } from './types';

/** A failure with a code for `JobState.error`. Side-effect adapters throw it for failures they recognise. */
export class JobError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string,
    /** For a translation error: lines still without text (`JobStatus.untranslated`). */
    readonly untranslated?: number,
  ) {
    super(message);
    this.name = 'JobError';
  }
}

export interface ScanRequest {
  tabId: number;
  /** Stored subtitle region, fractions of the video box. */
  region: RegionFrac;
  /** Requested rate (`Settings.scanRate`). */
  rate: number;
  /** Control scan (B-01): play at 1x for `seconds` of video, snapping every `snapMs` whether the region changed. */
  control?: { seconds: number; snapMs: number };
}

export interface ScanOutcome {
  cues: Cue[];
  videoSeconds: number;
  /** Measured real rate. */
  scanRate: number;
  holes: Array<[number, number]>;
  /** Wall-clock seconds measured in the offscreen document: playback, then waiting for the OCR queue (B-01). */
  wall?: { playSeconds: number; ocrWaitSeconds: number };
  /** Video clock at the first and last report of the scan. */
  videoSpan?: [number, number];
  /** Frames sent to OCR. */
  frames?: number;
  /** Logos learned by the scan's watermark filter, punctuation removed. */
  logos?: string[];
  /** The page moved to another video during the scan (C-10): the scan ended there, the cues are the scanned video's. */
  pageMoved?: boolean;
}

export interface ScanHooks {
  /** Aborted by `stop`. The scanner must then put the video back (rule 7) before it rejects. */
  signal: AbortSignal;
  /** 0..1 */
  onProgress(progress: number): void;
}

export interface JobDeps {
  store: Pick<
    Store,
    'getEpisode' | 'putEpisode' | 'getRegion' | 'getSettings' | 'getKey' | 'getBatchSize' | 'getCastEnabled'
  >;
  /** chrome.storage.session in the extension. */
  session: { load(): Promise<JobStatus | undefined>; save(state: JobStatus): Promise<void> };
  /** Tell open UIs about a new state. Must not throw. */
  broadcast(state: JobStatus): void;
  /** Scan from the current position to the end of the video. Throws JobError for known failures. */
  scan(req: ScanRequest, hooks: ScanHooks): Promise<ScanOutcome>;
  /** Put the video back after a scan whose run was lost (service worker restart). Best effort. */
  cleanupScan(tabId: number): Promise<void>;
  /** `translateCues` from lib/translate.ts. */
  translate(cues: readonly Cue[], settings: Settings, options: TranslateOptions): Promise<TranslateResult>;
  /**
   * Inject the overlay into the tab and send it the cues. Throws JobError('overlay') when it cannot show them. Resolves
   * with `pending` when the page had no video to draw on yet: the overlay keeps the cues and waits for one by itself
   * (lib/overlay-follow.ts), so the run still ends ready.
   */
  showOverlay(tabId: number, msg: OverlayCuesMsg): Promise<OverlayOutcome | void>;
  /**
   * Episode key of the video the tab shows now, or undefined when it cannot be read (C-10). Lets the run notice that
   * the page moved to another video while it scanned or translated. Without it only the scan's own report counts.
   */
  pageKey?(tabId: number): Promise<string | undefined>;
  /** Saves a control scan (B-01) apart from the episodes. Mode `control` fails without it. */
  saveControlScan?(scan: ControlScan): Promise<void>;
  now?(): number;
}

/** What `JobDeps.showOverlay` reports beyond success. */
export interface OverlayOutcome {
  /** No video to draw on yet: the overlay waits for one on its own, for a bounded time. */
  pending?: boolean;
}

export interface JobStartInput {
  tabId: number;
  url: string;
  mode?: StartMode;
  /** Mode `control`: video seconds to scan. */
  controlSeconds?: number;
}

export interface Job {
  /** Current state (loaded from the session on first use). */
  get(): Promise<JobStatus>;
  /**
   * Starts a run and resolves with the first state it enters (scanning, translating, ready or error); the run goes
   * on in the background. While a run is active it does nothing and resolves with the current state.
   */
  start(input: JobStartInput): Promise<JobStatus>;
  /** Aborts the active run (waiting until the video is put back), then goes to idle. Saved data is kept. */
  stop(): Promise<JobStatus>;
  /**
   * Call once when the service worker starts. A run that was translating when the worker died is restarted from the
   * stored episode; one that was scanning cannot be resumed, so the video is put back and the state becomes
   * `error: interrupted`.
   */
  resume(): Promise<void>;
  /** Resolves when the active run (if any) has finished. For tests and tooling. */
  settled(): Promise<void>;
}

/** What `start` does for an episode, given what the store holds and the mode asked for. Pure. */
export function planStart(
  episode: Episode | undefined,
  mode: StartMode = 'auto',
): 'ready' | 'translating' | 'scanning' {
  if (mode === 'rescan' || mode === 'control' || !episode || !episode.cues.length) return 'scanning';
  if (mode === 'retranslate') return 'translating';
  return isFullyTranslated(episode) ? 'ready' : 'translating';
}

/**
 * Every cue has a text ('' for a line that is not dialogue). Episodes saved by earlier versions were marked complete
 * even with lines missing, so the cues are checked too. Pure.
 */
export function isFullyTranslated(episode: Episode): boolean {
  return !!episode.translation?.complete && episode.cues.every((c) => c.text !== undefined);
}

/**
 * The episode with its translation and character table dropped, scanned cues and lines the user edited kept. Pure.
 */
export function withoutTranslation(episode: Episode): Episode {
  const { translation: _t, cast: _c, ...rest } = episode;
  return { ...rest, cues: episode.cues.map((c) => (c.edited && c.text !== undefined ? c : stripText(c))) };
}

function stripText({ text: _x, edited: _e, ...c }: Cue): Cue {
  return c;
}

/** Keeps the earlier translation of a cue when the new run has none for it (not reached, or failed). Pure. */
export function mergeTranslations(previous: readonly Cue[], next: readonly Cue[]): Cue[] {
  return next.map((c, i) => {
    const old = previous[i];
    return c.text === undefined && old?.text !== undefined && old.source === c.source ? { ...c, text: old.text } : c;
  });
}

/**
 * Has the tab moved to another video than the one scanned (C-10)? The key the run captured at start is authoritative
 * for saving; this only decides what the user is told. The tab's current key wins when it is known (the user may have
 * gone back to the scanned video by the time the run ends); otherwise the scan's own report of a move counts. Pure.
 */
export function hasPageMoved(scannedKey: string, pageKey: string | undefined, scanSawMove: boolean): boolean {
  return pageKey !== undefined ? pageKey !== scannedKey : scanSawMove;
}

/** Progress changes smaller than this are not persisted or broadcast. */
const PROGRESS_STEP = 0.01;

const IDLE: JobState = { phase: 'idle', progress: 0 };

interface Run {
  ctrl: AbortController;
  done: Promise<void>;
}

/** Thrown into a run that was stopped. */
class Stopped extends Error {
  constructor() {
    super('Stopped by the user');
    this.name = 'AbortError';
  }
}

export function createJob(deps: JobDeps): Job {
  const now = deps.now ?? Date.now;
  let state: JobStatus | null = null;
  let run: Run | null = null;
  let writes: Promise<void> = Promise.resolve();

  async function current(): Promise<JobStatus> {
    state ??= (await deps.session.load().catch(() => undefined)) ?? IDLE;
    return state;
  }

  /** Updates the state at once (so ordering is kept), then persists in order. */
  function set(next: JobStatus): Promise<void> {
    state = next;
    deps.broadcast(next);
    writes = writes.then(() => deps.session.save(next)).catch(() => {});
    return writes;
  }

  function isActive(r: Run): boolean {
    return run === r && !r.ctrl.signal.aborted;
  }

  function check(r: Run): void {
    if (!isActive(r)) throw new Stopped();
  }

  function progress(r: Run, p: number): void {
    if (!isActive(r) || !state) return;
    const v = Math.min(1, Math.max(0, p));
    if (Math.abs(v - state.progress) < PROGRESS_STEP && v !== 1) return;
    void set({ ...state, progress: v });
  }

  /** Shows the wait for a busy provider (or its end) in the translating state. */
  function waiting(r: Run, wait: RetryWait | null): void {
    if (!isActive(r) || state?.phase !== 'translating') return;
    const { wait: _old, ...rest } = state;
    void set(wait ? { ...rest, wait } : rest);
  }

  function fail(tabId: number | undefined, key: string | undefined, e: unknown): Promise<void> {
    const code: JobErrorCode = e instanceof JobError ? e.code : 'internal';
    const message = e instanceof Error ? e.message : String(e);
    const next: JobStatus = { phase: 'error', tabId, episodeKey: key, progress: 0, error: { code, message } };
    if (e instanceof JobError && e.untranslated !== undefined) next.untranslated = e.untranslated;
    return set(next);
  }

  interface Ctx {
    tabId: number;
    url: string;
    key: string;
    region: RegionFrac;
    settings: Settings;
    episode: Episode | undefined;
    control?: { seconds: number; snapMs: number };
    /** The scan reported that the page moved to another video (C-10). */
    scanSawMove?: boolean;
  }

  /** Control scan (B-01): saved apart, the episode untouched, nothing translated. Ends in idle. */
  async function controlStep(r: Run, ctx: Ctx): Promise<void> {
    if (!deps.saveControlScan) throw new JobError('internal', 'Control scans cannot be saved here');
    const out = await deps.scan(
      { tabId: ctx.tabId, region: ctx.region, rate: 1, control: ctx.control },
      { signal: r.ctrl.signal, onProgress: (p) => progress(r, p) },
    );
    check(r);
    if (!out.cues.length) throw new JobError('no-cues', 'The control scan read no subtitle line');
    const [videoStart, videoEnd] = out.videoSpan ?? [
      Math.min(...out.cues.map((c) => c.start)),
      Math.max(...out.cues.map((c) => c.end)),
    ];
    await deps.saveControlScan({
      key: ctx.key,
      url: ctx.url,
      scannedAt: now(),
      videoStart,
      videoEnd,
      scanRate: out.scanRate,
      snapMs: ctx.control!.snapMs,
      frames: out.frames,
      ...(out.logos?.length ? { logos: out.logos } : {}),
      cues: out.cues.map(({ text: _t, ...c }) => c),
    });
    check(r);
    await set({ phase: 'idle', tabId: ctx.tabId, episodeKey: ctx.key, progress: 0 });
  }

  async function scanStep(r: Run, ctx: Ctx): Promise<Episode> {
    const out = await deps.scan(
      { tabId: ctx.tabId, region: ctx.region, rate: ctx.settings.scanRate },
      { signal: r.ctrl.signal, onProgress: (p) => progress(r, p) },
    );
    check(r);
    if (out.pageMoved) ctx.scanSawMove = true;
    if (!out.cues.length) throw new JobError('no-cues', 'The scan read no subtitle line');
    // Saved under the key captured when the run started, never the page's current one: the page may have moved on.
    const episode: Episode = {
      key: ctx.key,
      url: ctx.url,
      site: new URL(ctx.url).origin,
      scannedAt: now(),
      videoSeconds: out.videoSeconds,
      scanRate: out.scanRate,
      holes: out.holes,
      cues: out.cues.map(({ text: _t, ...c }) => c),
    };
    // Saved before translating: a translation error or a stop must never force a rescan.
    await deps.store.putEpisode(episode);
    check(r);
    await set({ phase: 'translating', tabId: ctx.tabId, episodeKey: ctx.key, progress: 0 });
    return episode;
  }

  async function translateStep(r: Run, ctx: Ctx, base: Episode): Promise<Episode> {
    const { settings } = ctx;
    const [apiKey, batchSize, useCast] = await Promise.all([
      deps.store.getKey(settings.provider),
      deps.store.getBatchSize().catch(() => undefined),
      deps.store.getCastEnabled().catch(() => false),
    ]);
    check(r);
    let latest = base;
    // The table this run sends (B-05); without one, the episode keeps whatever it had.
    let cast = base.cast;
    let saving: Promise<void> = Promise.resolve();
    const save = (cues: Cue[], complete: boolean): Promise<void> => {
      const translation = { provider: settings.provider, model: settings.model, at: now(), complete };
      const merged = mergeTranslations(base.cues, cues);
      latest = { ...base, cues: merged, translation, ...(cast ? { cast } : {}) };
      saving = saving
        .catch(() => {})
        .then(async () => {
          // A line the user edited while this run was going (saved by the service worker) must survive this write.
          const stored = await deps.store.getEpisode(ctx.key).catch(() => undefined);
          latest = { ...base, cues: keepEdits(merged, stored?.cues), translation, ...(cast ? { cast } : {}) };
          await deps.store.putEpisode(latest);
        });
      return saving;
    };
    // Only cues without text are sent: a fresh scan and a retranslate have none, an unfinished run keeps what it has.
    const result = await deps.translate(base.cues, settings, {
      apiKey,
      batchSize,
      keepTranslated: true,
      useCast,
      savedCast: base.cast,
      onCast: (c) => void (cast = c),
      signal: r.ctrl.signal,
      onWait: (wait) => waiting(r, wait),
      onProgress: (done, total, cues) => {
        void save(cues, false).catch(() => {});
        progress(r, total ? done / total : 1);
      },
    });
    // Batches already saved stay saved, even after a stop or a failure.
    await saving.catch(() => {});
    check(r);
    if (result.failure) {
      // The count the user sees is what the next start will send: every line, old or new, still without text.
      const left = mergeTranslations(base.cues, result.cues).filter((c) => c.text === undefined).length;
      throw new JobError(result.failure.code, result.failure.message, left);
    }
    // Complete means every line has a usable text. Lines the model never answered or answered badly (result.errors)
    // leave it incomplete, so the next start ("Continue translating") sends just those lines again. The overlay still
    // shows the lines that have text.
    await save(result.cues, result.errors.length === 0);
    check(r);
    return latest;
  }

  async function readyStep(r: Run, ctx: Ctx, episode: Episode): Promise<void> {
    const pageKey = deps.pageKey ? await deps.pageKey(ctx.tabId).catch(() => undefined) : undefined;
    check(r);
    const moved = hasPageMoved(ctx.key, pageKey, !!ctx.scanSawMove);
    const msg: OverlayCuesMsg = {
      type: 'overlay-cues',
      cues: episode.cues,
      region: ctx.region,
      cueLeadSeconds: ctx.settings.cueLeadSeconds,
      episodeKey: ctx.key,
    };
    let shown: OverlayOutcome | void;
    if (moved) {
      // The tab shows another video, so the overlay keeps these cues off the screen (lib/overlay-follow.ts). It is
      // still injected so that it shows them if the user goes back without a reload; a failure must not cost the
      // ready state, since the translation is saved and the page left the scanned video.
      shown = await deps.showOverlay(ctx.tabId, msg).catch(() => {});
    } else {
      shown = await deps.showOverlay(ctx.tabId, msg);
    }
    check(r);
    await set({
      phase: 'ready',
      tabId: ctx.tabId,
      episodeKey: ctx.key,
      progress: 1,
      ...(moved ? { pageMoved: true } : {}),
      // No video on the page yet (seen once on Douyin after a long translation): the overlay waits for it.
      ...(!moved && shown?.pending ? { overlayPending: true } : {}),
    });
  }

  async function body(r: Run, ctx: Ctx, first: 'scanning' | 'translating' | 'ready'): Promise<void> {
    try {
      if (ctx.control) return await controlStep(r, ctx);
      let episode = ctx.episode;
      if (first === 'scanning') episode = await scanStep(r, ctx);
      if (first !== 'ready') episode = await translateStep(r, ctx, episode!);
      await readyStep(r, ctx, episode!);
    } catch (e) {
      // A stopped run says nothing: `stop` has already set idle.
      if (!isActive(r)) return;
      await fail(ctx.tabId, ctx.key, e);
    }
  }

  async function start({ tabId, url, mode = 'auto', controlSeconds }: JobStartInput): Promise<JobStatus> {
    await current();
    if (run) return state!;
    const ctrl = new AbortController();
    const r: Run = { ctrl, done: Promise.resolve() };
    run = r;
    let first: 'scanning' | 'translating' | 'ready';
    let ctx: Ctx;
    let key: string | undefined;
    try {
      try {
        key = keyOfUrl(url);
      } catch {
        throw new JobError('bad-url', 'The tab has no usable page URL');
      }
      const [episode, region, settings] = await Promise.all([
        deps.store.getEpisode(key),
        deps.store.getRegion(url),
        deps.store.getSettings(),
      ]);
      if (!region) throw new JobError('no-region', 'No subtitle region saved for this site');
      check(r);
      first = planStart(episode, mode);
      const base = episode && first === 'translating' && mode === 'retranslate' ? withoutTranslation(episode) : episode;
      ctx = { tabId, url, key, region, settings, episode: base };
      if (mode === 'control') ctx.control = { seconds: controlSecondsOf(controlSeconds), snapMs: CONTROL_SNAP_MS };
    } catch (e) {
      if (run === r) run = null;
      if (e instanceof Stopped) return state!;
      await fail(tabId, key, e);
      return state!;
    }
    await set({ phase: first, tabId, episodeKey: key, progress: first === 'ready' ? 1 : 0 });
    const snapshot = state!;
    r.done = body(r, ctx, first).finally(() => {
      if (run === r) run = null;
    });
    return snapshot;
  }

  async function stop(): Promise<JobStatus> {
    const s = await current();
    const r = run;
    run = null;
    r?.ctrl.abort(new Stopped());
    await set({ phase: 'idle', tabId: s.tabId, episodeKey: s.episodeKey, progress: 0 });
    // Wait for the scanner to put the video back.
    await r?.done.catch(() => {});
    return state!;
  }

  async function resume(): Promise<void> {
    const s = await current();
    if (run) return;
    if (s.phase === 'scanning') {
      if (s.tabId !== undefined) await deps.cleanupScan(s.tabId).catch(() => {});
      await set({
        ...s,
        phase: 'error',
        progress: 0,
        error: { code: 'interrupted', message: 'The service worker restarted during the scan' },
      });
      return;
    }
    if (s.phase === 'translating' && s.tabId !== undefined && s.episodeKey) {
      const episode = await deps.store.getEpisode(s.episodeKey).catch(() => undefined);
      if (episode) {
        await start({ tabId: s.tabId, url: episode.url });
        return;
      }
      await fail(s.tabId, s.episodeKey, new JobError('internal', 'The episode being translated is gone'));
    }
  }

  async function settled(): Promise<void> {
    await run?.done;
    await writes;
  }

  return { get: current, start, stop, resume, settled };
}
