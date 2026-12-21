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
// Mode `retranslate` translates the scanned cues again; mode `rescan` scans again.
//
// Retranslate never puts the live translation at risk. When the episode already has translated lines, the run works
// on a draft saved beside them (`Episode.retranslation`): batches are saved into the draft, the overlay and the store's
// `cues` keep the old translation, and the draft replaces it only once every batch has been answered. A run that fails
// or is stopped leaves the draft behind; the episode then counts as not fully translated, so the popup offers
// "Dịch tiếp", and an `auto` start continues the draft. Starting `retranslate` again throws the draft away and begins a
// fresh one. A rescan drops it with the rest. An episode with no translated line yet is translated in place, as before.
// The character table (B-05) is saved with the episode: Continue reuses it, Retranslate and rescan generate a new one.
// Lines the user edited on the overlay (`Cue.edited`, B-06) keep their text through Continue and Retranslate; only a
// rescan drops them (the popup asks first).
// The user's glossary (lib/glossary.ts) for the page's site, merged with the shared one, is read when translating
// starts and goes with every translation, whatever the mode: a first translation, Continue, Retranslate and its draft.
// Mode `control` (B-01) runs a control scan instead: 1x, fixed snaps, saved through `deps.saveControlScan` and never
// to the episode, never translated, ending in idle.
//
// Settings are read once, when the run starts, and that snapshot is the only one the run uses: the API key is looked
// up for the server the snapshot sends calls to (`resolveBaseUrl`), and the same snapshot goes to `deps.translate`, so
// a key is never fetched for one server and sent to another. A run that will translate checks for a usable key before
// anything else: with none (or only one bound to another server) it fails `no-key` at once and never touches the
// video. Showing a complete translation needs no key.
//
// Only a scan needs the site's subtitle region. Showing or translating what is saved (an imported subtitle file, say)
// works without one: the overlay then gets DEFAULT_REGION, the bottom band of the picture.
//
// The episode key is taken from the URL when the run starts and is the only key the run saves under: the page may move
// to another video mid-run (YouTube autoplay, C-10). The run then still ends ready, with `pageMoved` for the popup.
// The scan request carries the run's URL: a page that moved to another video before the scan touched it (while the
// OCR model downloaded, say) fails `start-again` instead of being scanned under the old video's key.
//
// The scan result is saved before translating, and translation progress after every batch, so a translation error or
// a stop never forces a rescan. Every episode write is a `store.updateEpisode` change applied to what is stored at
// that moment, in the queue the overlay's hand edits go through too: a batch save never writes back a stale copy. A
// batch whose episode was meanwhile deleted, or replaced by a subtitle file import (the import page writes that, outside
// the queue), writes nothing; the run then ends showing what is saved. The state lives in chrome.storage.session (through `deps.session`) so a service worker
// that was stopped and restarted can pick up: see `resume`.
//
// No `chrome` here: every side effect goes through JobDeps, so the machine is unit-tested with fakes.

import { keepEdits } from './cue-edit';
import type { JobErrorCode, JobStatus, StartMode } from './job-protocol';
import type { OverlayCuesMsg } from './overlay-protocol';
import { CONTROL_SNAP_MS, controlSeconds as controlSecondsOf, type ControlScan } from './control-scan';
import { episodeKey as keyOfUrl, resolveBaseUrl, StorageFullError, type Store } from './store';
import { leadWithOffset } from './timing-offset';
import type { RetryWait, TranslateOptions, TranslateResult } from './translate';
import type { Cue, Episode, JobState, RegionFrac, Settings } from './types';

/** A failure with a code for `JobState.error`. Side-effect adapters throw it for failures they recognise. */
export class JobError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string,
    /** For a translation error: lines still without text (`JobStatus.untranslated`). */
    readonly untranslated?: number,
    /** The episode key the page showed when this was thrown, when known to differ from the run's (`JobStatus.movedTo`). */
    readonly movedTo?: string,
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
  /**
   * The page URL the run started on (its episode key is the one the scan is saved under). Once OCR is ready the scan
   * checks the page still gives this key, and fails `start-again` without touching the page when it does not.
   */
  url?: string;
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
  /** The video's length in seconds when the scan started; absent when unknown. */
  duration?: number;
}

/** What the scan reports with its progress beyond the number (C-04). */
export interface ScanProgressDetail {
  /** Set once the video has finished seeking: frames OCR still has to read. */
  ocrLeft?: number;
  /** OCR runs on WASM (no WebGPU) and this is the first such scan on this machine: tell the user once. */
  slowMachine?: boolean;
  /** Before the capture opens: the OCR model is downloading, this fraction received (`JobStatus.modelDownload`). */
  modelDownload?: number;
}

export interface ScanHooks {
  /** Aborted by `stop`. The scanner must then put the video back (rule 7) before it rejects. */
  signal: AbortSignal;
  /** 0..1, with the OCR detail while scanning. */
  onProgress(progress: number, detail?: ScanProgressDetail): void;
}

export interface JobDeps {
  /** Episodes are written only through `updateEpisode`, the queue the edit saver (lib/cue-edit.ts) shares. */
  store: Pick<
    Store,
    | 'getEpisode'
    | 'updateEpisode'
    | 'getRegion'
    | 'getSettings'
    | 'getKey'
    | 'getBatchSize'
    | 'getCastEnabled'
    | 'getGlossaryFor'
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
  /**
   * chrome.storage.session in the extension: the one slot for a finished scan storage.local had no room for
   * (`storage-full`), so that it outlives Chrome stopping the idle worker. `save` rejects when the scan does not fit
   * (session storage has its own quota); the scan is then kept in this worker's memory only. Without it, memory only.
   */
  unsavedScan?: { load(): Promise<Episode | undefined>; save(episode: Episode): Promise<void>; clear(): Promise<void> };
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
  /** The tab's title, already cleaned (lib/episode-title.ts): kept on a scanned episode for the popup's list only. */
  title?: string;
  mode?: StartMode;
  /** Mode `control`: video seconds to scan. */
  controlSeconds?: number;
}

export interface Job {
  /** Current state (loaded from the session on first use). */
  get(): Promise<JobStatus>;
  /**
   * Starts a run and resolves with the first state it enters (scanning, translating, ready or error); the run goes
   * on in the background. While a run is active it does nothing and resolves with the current state. Right after a
   * `stop` it first waits for the stopped run to put the video back (at most STOP_WAIT_MS), so that cleanup cannot
   * stop the new scan.
   */
  start(input: JobStartInput): Promise<JobStatus>;
  /**
   * Aborts the active run and goes to idle at once, then resolves once the video is put back. Saved data is kept.
   */
  stop(): Promise<JobStatus>;
  /**
   * Call once when the service worker starts. A run that was translating when the worker died is restarted from the
   * stored episode, a retranslation as a retranslation (`JobStatus.mode`), in the same tab and under the same episode key,
   * with the settings read again (one snapshot for the key and the calls, as in `start`). It never scans. One that was
   * scanning cannot be resumed, so the video is put back and the state becomes `error: interrupted`.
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
 * Every cue has a text ('' for a line that is not dialogue), and no retranslation is left unfinished (the user asked
 * for one: "Dịch tiếp" finishes it). Episodes saved by earlier versions were marked complete even with lines missing,
 * so the cues are checked too. Pure.
 */
export function isFullyTranslated(episode: Episode): boolean {
  return !episode.retranslation && !!episode.translation?.complete && episode.cues.every((c) => c.text !== undefined);
}

/**
 * The episode with its translation, character table and any retranslation draft dropped, scanned cues and lines the
 * user edited kept. Pure.
 */
export function withoutTranslation(episode: Episode): Episode {
  const { translation: _t, cast: _c, retranslation: _r, ...rest } = episode;
  return { ...rest, cues: episode.cues.map((c) => (c.edited && c.text !== undefined ? c : stripText(c))) };
}

/** The episode without its retranslation draft. Pure. */
function withoutDraft(episode: Episode): Episode {
  const { retranslation: _r, ...rest } = episode;
  return rest;
}

/** Does a retranslation have something to lose, i.e. a translated line the user did not edit? Pure. */
function hasMachineText(episode: Episode): boolean {
  return episode.cues.some((c) => c.text !== undefined && !c.edited);
}

function stripText({ text: _x, edited: _e, ...c }: Cue): Cue {
  return c;
}

/** The scanned part of the episode only: no translation, character table or draft. Cues as given. Pure. */
function scanPart(episode: Episode): Episode {
  const { translation: _t, cast: _c, retranslation: _r, ...rest } = episode;
  return rest;
}

/**
 * Is `stored` still the scan a run started from? A rescan or a subtitle file import (written by the popup, outside the
 * job) replaces the episode with a new `scannedAt`; edits and translation saves keep it. Pure.
 */
function sameScan(stored: Episode, base: Episode): boolean {
  return stored.scannedAt === base.scannedAt && stored.cues.length === base.cues.length;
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

/** A scan that started later than this many seconds into the video missed its start. */
const PARTIAL_START_S = 5;
/** A scan that ended more than this share of the video (and more than PARTIAL_END_MIN_S) before the end missed its end. */
const PARTIAL_END_SHARE = 0.05;
const PARTIAL_END_MIN_S = 2;

/**
 * Did a scan cover clearly less than the whole video? It starts where the video is (`pageScan`), and can end early (the
 * clock jumped back, the page moved on), yet it is saved as the episode: the popup then says so. Unknown values never
 * count against the scan. Pure.
 */
export function isPartialScan(
  scanStart: number | undefined,
  scanEnd: number | undefined,
  duration: number | undefined,
): boolean {
  if (scanStart !== undefined && scanStart > PARTIAL_START_S) return true;
  if (scanEnd === undefined || duration === undefined || !(duration > 0)) return false;
  return duration - scanEnd > Math.max(PARTIAL_END_MIN_S, duration * PARTIAL_END_SHARE);
}

/**
 * Region sent to the overlay for a saved translation on a site where no subtitle region was picked (an imported
 * subtitle file needs no scan, so it needs no region). The bottom band of the picture: the overlay finds the video
 * under its centre and, for a caption style without a position, places the caption centred just above it, at the
 * bottom of the picture. The same band the overlay (`DEFAULT_REGION` in lib/overlay.ts) and the caption layout
 * (`FALLBACK_REGION` in lib/caption-layout.ts) fall back to, so the style mode's sample and the caption agree.
 */
export const DEFAULT_REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.15 };

/** Progress changes smaller than this are not persisted or broadcast. */
const PROGRESS_STEP = 0.01;

const IDLE: JobState = { phase: 'idle', progress: 0 };

/**
 * How long `start` waits for a stopped run to finish its cleanup (putting the video back, closing the capture) before
 * going ahead anyway. A cleanup that hangs must not leave the popup unable to start.
 */
export const STOP_WAIT_MS = 10_000;

/** `p`, or nothing after `ms`, whichever comes first. */
function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  return Promise.race([p.then(() => {}), timeout]).finally(() => clearTimeout(timer));
}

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
  /** Stopped runs still cleaning up (`stop` announces idle first). `start` waits for them. */
  let stopping: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();
  /**
   * A finished scan that storage.local had no room for (`storage-full`). Kept here and in `deps.unsavedScan` (session
   * storage, which outlives Chrome stopping the idle worker and is cleared when the browser closes); the next `auto`
   * start on the same episode key saves it before anything else. A rescan or a newer saved scan drops it.
   * `undefined` until read back from session storage.
   */
  let unsaved: Episode | null | undefined;

  async function loadUnsaved(): Promise<Episode | null> {
    if (unsaved === undefined) {
      const held = await deps.unsavedScan?.load().catch(() => undefined);
      // A scan kept meanwhile by this worker wins over what was read.
      if (unsaved === undefined) unsaved = held ?? null;
    }
    return unsaved;
  }

  /** Keeps the scan; resolves whether it also went to session storage. */
  async function keepUnsaved(episode: Episode): Promise<boolean> {
    unsaved = episode;
    if (!deps.unsavedScan) return false;
    return deps.unsavedScan.save(episode).then(
      () => true,
      () => false,
    );
  }

  function dropUnsaved(): void {
    unsaved = null;
    void deps.unsavedScan?.clear().catch(() => {});
  }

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

  function progress(r: Run, p: number, detail?: ScanProgressDetail): void {
    if (!isActive(r) || !state) return;
    const v = Math.min(1, Math.max(0, p));
    const sameDetail =
      state.ocrLeft === detail?.ocrLeft &&
      !!state.slowMachine === !!detail?.slowMachine &&
      state.modelDownload === detail?.modelDownload;
    if (Math.abs(v - state.progress) < PROGRESS_STEP && v !== 1 && sameDetail) return;
    const { ocrLeft: _o, slowMachine: _s, modelDownload: _m, ...rest } = state;
    void set({
      ...rest,
      progress: v,
      ...(detail?.ocrLeft !== undefined ? { ocrLeft: detail.ocrLeft } : {}),
      ...(detail?.slowMachine ? { slowMachine: true } : {}),
      ...(detail?.modelDownload !== undefined ? { modelDownload: detail.modelDownload } : {}),
    });
  }

  /** Shows the wait for a busy provider (or its end) in the translating state. */
  function waiting(r: Run, wait: RetryWait | null): void {
    if (!isActive(r) || state?.phase !== 'translating') return;
    const { wait: _old, ...rest } = state;
    void set(wait ? { ...rest, wait } : rest);
  }

  function fail(tabId: number | undefined, key: string | undefined, e: unknown, movedTo?: string): Promise<void> {
    const code: JobErrorCode =
      e instanceof JobError ? e.code : e instanceof StorageFullError ? 'storage-full' : 'internal';
    const message = e instanceof Error ? e.message : String(e);
    const next: JobStatus = { phase: 'error', tabId, episodeKey: key, progress: 0, error: { code, message } };
    if (e instanceof JobError && e.untranslated !== undefined) next.untranslated = e.untranslated;
    if (movedTo && movedTo !== key) next.movedTo = movedTo;
    return set(next);
  }

  /**
   * The episode key the tab shows now, for an error raised mid-run: the error's own `movedTo`, else the tab's URL. The
   * popup filters job states by tab and video, so without it an error raised after the page moved on would be hidden.
   */
  async function movedKey(tabId: number, e: unknown): Promise<string | undefined> {
    if (e instanceof JobError && e.movedTo) return e.movedTo;
    return deps.pageKey ? deps.pageKey(tabId).catch(() => undefined) : undefined;
  }

  interface Ctx {
    tabId: number;
    url: string;
    key: string;
    region: RegionFrac;
    settings: Settings;
    episode: Episode | undefined;
    /** Translate into `episode.retranslation` (which then exists), keeping the live translation until it is done. */
    draft?: boolean;
    control?: { seconds: number; snapMs: number };
    /** The scan reported that the page moved to another video (C-10). */
    scanSawMove?: boolean;
    /** The scan covered clearly less than the whole video (`isPartialScan`). */
    partialScan?: boolean;
    title?: string;
  }

  /** Control scan (B-01): saved apart, the episode untouched, nothing translated. Ends in idle. */
  async function controlStep(r: Run, ctx: Ctx): Promise<void> {
    if (!deps.saveControlScan) throw new JobError('internal', 'Control scans cannot be saved here');
    const out = await deps.scan(
      { tabId: ctx.tabId, url: ctx.url, region: ctx.region, rate: 1, control: ctx.control },
      { signal: r.ctrl.signal, onProgress: (p, d) => progress(r, p, d) },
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
      { tabId: ctx.tabId, url: ctx.url, region: ctx.region, rate: ctx.settings.scanRate },
      { signal: r.ctrl.signal, onProgress: (p, d) => progress(r, p, d) },
    );
    check(r);
    if (out.pageMoved) ctx.scanSawMove = true;
    if (!out.cues.length) throw new JobError('no-cues', 'The scan read no subtitle line');
    const [scanStart, scanEnd] = out.videoSpan ?? [];
    const duration = out.duration !== undefined && out.duration > 0 ? out.duration : undefined;
    ctx.partialScan = isPartialScan(scanStart, scanEnd, duration);
    // Saved under the key captured when the run started, never the page's current one: the page may have moved on.
    const episode: Episode = {
      key: ctx.key,
      url: ctx.url,
      site: new URL(ctx.url).origin,
      ...(ctx.title ? { title: ctx.title } : {}),
      scannedAt: now(),
      videoSeconds: out.videoSeconds,
      scanRate: out.scanRate,
      holes: out.holes,
      cues: out.cues.map(({ text: _t, ...c }) => c),
      ...(scanStart !== undefined && scanEnd !== undefined ? { scanStart, scanEnd } : {}),
      ...(duration !== undefined ? { duration } : {}),
    };
    // Saved before translating: a translation error or a stop must never force a rescan. Replaces whatever was saved,
    // edits included (the popup asks before a rescan drops edits).
    try {
      await deps.store.updateEpisode(ctx.key, () => episode);
    } catch (e) {
      if (!(e instanceof StorageFullError)) throw e;
      // Kept for the next start once the user has freed room: a long scan is not thrown away.
      const held = await keepUnsaved(episode);
      throw new JobError(
        'storage-full',
        `${e.message}; the scan is kept ` +
          (held ? 'in session storage until the browser closes' : 'in memory until the service worker stops'),
      );
    }
    check(r);
    await set({ phase: 'translating', tabId: ctx.tabId, episodeKey: ctx.key, progress: 0 });
    return episode;
  }

  async function translateStep(r: Run, ctx: Ctx, base: Episode): Promise<Episode> {
    try {
      return await translateBatches(r, ctx, base);
    } catch (e) {
      if (!(e instanceof StorageFullError)) throw e;
      // Not `storage-full`: the scan is saved and nothing is held; only the batch that did not fit is lost.
      throw new JobError('storage-full-translate', `${e.message}; the lines already translated are saved`);
    }
  }

  async function translateBatches(r: Run, ctx: Ctx, base: Episode): Promise<Episode> {
    const { settings } = ctx;
    // Read again here, not carried from the start check (the user may have replaced the key during a long scan), but
    // always for the server of the run's own settings snapshot, the one `deps.translate` sends the calls to.
    const [apiKey, batchSize, useCast, glossary] = await Promise.all([
      deps.store.getKey(settings.provider, resolveBaseUrl(settings)),
      deps.store.getBatchSize().catch(() => undefined),
      deps.store.getCastEnabled().catch(() => false),
      // A glossary that cannot be read only costs consistency: translate without it.
      deps.store.getGlossaryFor(ctx.url).catch(() => []),
    ]);
    check(r);
    // What this run translates: the episode's own cues, or its retranslation draft (then `base` is the live episode).
    const draft = ctx.draft ? base.retranslation : undefined;
    const work = draft ? draft.cues : base.cues;
    let latest = base;
    // The table this run sends (B-05); without one, the episode (or the draft) keeps whatever it had.
    let cast = draft ? draft.cast : base.cast;
    let saving: Promise<void> = Promise.resolve();
    // A batch save that finds storage full ends the run: translating on would pay for lines that cannot be kept.
    const full = new AbortController();
    const save = (cues: Cue[], complete: boolean, final = false): Promise<void> => {
      const translation = { provider: settings.provider, model: settings.model, at: now(), complete };
      const merged = mergeTranslations(work, cues);
      if (!draft) latest = { ...base, cues: merged, translation, ...(cast ? { cast } : {}) };
      const castPart = cast ? { cast } : {};
      // Every write is a change applied to the episode as stored at that moment, inside the store's queue, which hand
      // edits (lib/cue-edit.ts) go through too: a line edited while this run was going survives every save.
      const change = (stored: Episode | undefined): Episode | undefined => {
        // Deleted, or replaced by another scan or a subtitle file import since the run read it: this run's text belongs
        // to cues that are no longer saved, so it writes nothing. (The service worker refuses page deletes and imports
        // while a run is active, lib/episode-write.ts; this guard stays for anything that gets past that check.)
        if (!stored || !sameScan(stored, base)) return undefined;
        if (!draft) return { ...scanPart(stored), cues: keepEdits(merged, stored.cues), translation, ...castPart };
        // The live translation is the stored one; this run only ever writes the draft beside it, until the end.
        if (!final) {
          return { ...stored, retranslation: { cues: keepEdits(merged, stored.cues), translation, ...castPart } };
        }
        // Every batch was answered: the draft becomes the translation. A line the model still left without text
        // keeps its old text rather than going blank.
        const done = keepEdits(mergeTranslations(stored.cues, merged), stored.cues);
        return {
          ...scanPart(stored),
          cues: done,
          translation: { ...translation, complete: done.every((c) => c.text !== undefined) },
          ...castPart,
        };
      };
      saving = saving
        .catch(() => {})
        .then(async () => {
          const stored = await deps.store.updateEpisode(ctx.key, change).catch((e: unknown) => {
            if (e instanceof StorageFullError && !full.signal.aborted) full.abort(e);
            throw e;
          });
          // What the overlay is sent at the end: what is saved now (edits included). For a draft, the live
          // translation stays `base` until the final swap.
          if (stored && (!draft || final)) latest = stored;
        });
      return saving;
    };
    // Only cues without text are sent: a fresh scan and a retranslate have none, an unfinished run keeps what it has.
    const result = await deps.translate(work, settings, {
      apiKey,
      batchSize,
      keepTranslated: true,
      useCast,
      ...(glossary.length ? { glossary } : {}),
      savedCast: cast,
      onCast: (c) => void (cast = c),
      signal: AbortSignal.any([r.ctrl.signal, full.signal]),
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
      // For a retranslation these are the draft's lines: the live translation is untouched.
      const left = mergeTranslations(work, result.cues).filter((c) => c.text === undefined).length;
      throw new JobError(result.failure.code, result.failure.message, left);
    }
    // Complete means every line has a usable text. Lines the model never answered or answered badly (result.errors)
    // leave it incomplete, so the next start ("Continue translating") sends just those lines again. The overlay still
    // shows the lines that have text.
    await save(result.cues, result.errors.length === 0, true);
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
      // The episode's timing offset (lib/timing-offset.ts) is folded into the lead the overlay and the dubbing use.
      cueLeadSeconds: leadWithOffset(ctx.settings.cueLeadSeconds, episode),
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
      ...(ctx.partialScan ? { partialScan: true } : {}),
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
      const movedTo = await movedKey(ctx.tabId, e);
      if (!isActive(r)) return;
      await fail(ctx.tabId, ctx.key, e, movedTo);
    }
  }

  /**
   * `start`, or with `resumeKey` the restart of a run a service worker restart cut off (`resume`): that run keeps the
   * episode key it was saving under and never scans, since no click granted a capture.
   */
  async function begin(
    { tabId, url, title, mode = 'auto', controlSeconds }: JobStartInput,
    resumeKey?: string,
  ): Promise<JobStatus> {
    await current();
    // A stopped run may still be putting the video back and closing the capture: a scan started now could be stopped
    // by that cleanup. Wait for it, bounded.
    if (stopping) await within(stopping, STOP_WAIT_MS);
    if (run) return state!;
    const ctrl = new AbortController();
    // `done` covers the whole run from now on, so a stop that lands while the run is still starting waits for it too.
    let finished!: () => void;
    const r: Run = { ctrl, done: new Promise<void>((resolve) => (finished = resolve)) };
    run = r;
    let first: 'scanning' | 'translating' | 'ready';
    let ctx: Ctx;
    let key: string | undefined;
    try {
      try {
        key = resumeKey ?? keyOfUrl(url);
      } catch {
        throw new JobError('bad-url', 'The tab has no usable page URL');
      }
      const [stored, region, settings] = await Promise.all([
        deps.store.getEpisode(key),
        deps.store.getRegion(url),
        deps.store.getSettings(),
      ]);
      check(r);
      let episode = stored;
      const kept = await loadUnsaved();
      check(r);
      // A scan kept after storage-full (`unsaved`) is dropped by a rescan of its video, or by a newer saved episode.
      if (kept?.key === key && (mode === 'rescan' || (stored && stored.scannedAt >= kept.scannedAt))) {
        dropUnsaved();
      } else if (kept?.key === key && mode !== 'control') {
        // The scan that found storage full last time: saved now, before anything else (throws storage-full again
        // when there is still no room, and stays kept).
        episode = (await deps.store.updateEpisode(key, () => kept)) ?? kept;
        dropUnsaved();
        check(r);
      }
      first = planStart(episode, mode);
      if (resumeKey !== undefined && first === 'scanning') {
        throw new JobError('interrupted', 'The episode being translated has no scanned lines left to resume from');
      }
      // Only a scan reads the region. Showing or translating what is saved (an imported subtitle file, a translation
      // made before the region was cleared) goes on without one, placed by DEFAULT_REGION.
      if (!region && first === 'scanning') throw new JobError('no-region', 'No subtitle region saved for this site');
      // A run that will translate needs a key for the server its settings snapshot sends calls to. Checked before the
      // scan and before any write, so that a run which cannot translate never plays the video through first. `getKey`
      // also refuses a key bound to another server; the popup tells the two apart through `keyState`.
      if (first !== 'ready' && mode !== 'control') {
        const usable = await deps.store.getKey(settings.provider, resolveBaseUrl(settings));
        check(r);
        if (!usable?.trim()) throw new JobError('no-key', `No usable API key for ${settings.provider} on this server`);
      }
      let base = episode;
      let draft = false;
      if (episode && first === 'translating') {
        if (mode === 'retranslate' && hasMachineText(episode)) {
          // A fresh draft beside the live translation; an older unfinished draft is thrown away now, so that a stop
          // before the first batch leaves the episode as "translated" rather than offering to continue the old draft.
          // Nothing else is written until the first batch is in.
          draft = true;
          const live = withoutDraft(episode);
          if (episode.retranslation) {
            await deps.store.updateEpisode(key, (s) => (s && sameScan(s, episode) ? withoutDraft(s) : undefined));
          }
          check(r);
          base = { ...live, retranslation: { cues: withoutTranslation(episode).cues } };
        } else if (mode === 'retranslate') {
          base = withoutTranslation(episode);
        } else if (episode.retranslation) {
          // `auto` ("Dịch tiếp") after a retranslation that did not finish: continue the draft.
          draft = true;
        }
      }
      ctx = { tabId, url, key, region: region ?? DEFAULT_REGION, settings, episode: base, draft };
      if (title) ctx.title = title;
      if (mode === 'control') ctx.control = { seconds: controlSecondsOf(controlSeconds), snapMs: CONTROL_SNAP_MS };
    } catch (e) {
      if (run === r) run = null;
      finished();
      if (e instanceof Stopped) return state!;
      await fail(tabId, key, e);
      return state!;
    }
    await set({
      phase: first,
      tabId,
      episodeKey: key,
      progress: first === 'ready' ? 1 : 0,
      // Remembered so that a restarted service worker carries on with the retranslation (`resume`).
      ...(ctx.draft ? { mode: 'retranslate' as const } : {}),
    });
    const snapshot = state!;
    void body(r, ctx, first).finally(() => {
      if (run === r) run = null;
      finished();
    });
    return snapshot;
  }

  async function stop(): Promise<JobStatus> {
    const s = await current();
    const r = run;
    run = null;
    // Recorded before anything is awaited, so that a `start` that comes in meanwhile sees it.
    let cleanup: Promise<void> | undefined;
    if (r) {
      r.ctrl.abort(new Stopped());
      cleanup = r.done.catch(() => {});
      const all: Promise<void> = stopping ? Promise.all([stopping, cleanup]).then(() => {}) : cleanup;
      stopping = all;
      void all.then(() => {
        if (stopping === all) stopping = null;
      });
    }
    await set({ phase: 'idle', tabId: s.tabId, episodeKey: s.episodeKey, progress: 0 });
    // Wait for the scanner to put the video back. Until then `start` holds off (see `stopping`).
    await cleanup;
    return state!;
  }

  async function resume(): Promise<void> {
    const s = await current();
    // A scan kept after storage-full by the worker before this one.
    await loadUnsaved();
    if (run) return;
    if (s.phase === 'scanning') {
      if (s.tabId !== undefined) await deps.cleanupScan(s.tabId).catch(() => {});
      const err = new JobError('interrupted', 'The service worker restarted during the scan');
      const movedTo = s.tabId !== undefined ? await movedKey(s.tabId, err) : undefined;
      await set({
        ...s,
        phase: 'error',
        progress: 0,
        error: { code: err.code, message: err.message },
        ...(movedTo && movedTo !== s.episodeKey ? { movedTo } : {}),
      });
      return;
    }
    if (s.phase === 'translating' && s.tabId !== undefined && s.episodeKey) {
      const episode = await deps.store.getEpisode(s.episodeKey).catch(() => undefined);
      if (episode) {
        // A retranslation goes on as one: with its draft saved, `auto` continues the draft; with nothing saved yet
        // (stopped before the first batch), it starts over. In `auto` the complete old translation would end it ready.
        const mode: StartMode = s.mode === 'retranslate' && !episode.retranslation ? 'retranslate' : 'auto';
        // Same tab and episode key as the cut-off run. The settings are read again, as for any start: the restarted
        // run looks its key up for, and sends its calls to, that one new snapshot.
        await begin({ tabId: s.tabId, url: episode.url, mode }, s.episodeKey);
        return;
      }
      await fail(s.tabId, s.episodeKey, new JobError('internal', 'The episode being translated is gone'));
    }
  }

  async function settled(): Promise<void> {
    await run?.done;
    await stopping;
    await writes;
  }

  function start(input: JobStartInput): Promise<JobStatus> {
    return begin(input);
  }

  return { get: current, start, stop, resume, settled };
}
