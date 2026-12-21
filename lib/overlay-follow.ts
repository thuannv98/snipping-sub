import { applyCueEdit, type CueEdit } from './cue-edit';
import type { OverlayCuesMsg, OverlayMsg, OverlayReply } from './overlay-protocol';
import { episodeKey } from './store';

/**
 * Keeps the overlay on the right episode when a site changes video without a page reload (Douyin, YouTube): the
 * content script lives on, so without this the old cues would keep playing over the new video.
 *
 * Every `tick` (the content script calls it on a timer) compares the episode named by the page URL with the one shown:
 *   - another episode: hide the overlay, then ask the service worker for that episode's saved translation and show it;
 *   - cues that could not be drawn yet (no video qualified: not on the page yet, no metadata, hidden): wait for one,
 *     trying again on every tick and on the page's media events (`watch`), for a bounded time (see `waitVerdict`);
 *   - the same episode whose video element was swapped out: draw again on the new one;
 *   - the same episode whose video element is still there but hidden while another video is shown (a page that adds a
 *     new player and only hides the old one): draw again on the shown one, once that has lasted `HIDDEN_TICKS` ticks.
 * Cues pushed by the service worker for an episode the page has already left are kept off the screen.
 *
 * No extension API here: everything comes in through FollowDeps, so it is unit-tested with fakes.
 */

export interface FollowDeps {
  currentUrl(): string;
  /** The saved translation for the video at `url`, or null. */
  lookup(url: string): Promise<OverlayCuesMsg | null>;
  /** The overlay controller's `handle`. */
  handle(msg: OverlayMsg): OverlayReply;
  /** True when an overlay is up but its video element has left the page. */
  overlayLost(): boolean;
  /**
   * True when an overlay is up on a video that is still on the page but no longer shown, while another video
   * qualifies (the controller's `videoReplaced`). Drawing again then moves the overlay to that video. Optional.
   */
  overlayHidden?(): boolean;
  /** Wall clock in ms. Default Date.now. Not the tick count: a background tab's timers are throttled. */
  now?(): number;
  /** Is the page visible now (document.visibilityState)? Default true. Only visible time counts toward the wait. */
  visible?(): boolean;
  /** The page's video census as one phrase (`formatVideoCensus`), for the reply and the diagnostic line. */
  census?(): string;
  /**
   * While waiting for a video: call `retry` when something may have changed (a video got metadata, the page became
   * visible). Returns the function that removes what it installed. Called once per wait, undone when the wait ends.
   */
  watch?(retry: () => void): () => void;
  /** A diagnostic line about a wait for a video: attached, given up, or dropped. */
  report?(line: string): void;
}

/**
 * How long cues that found no video wait for one, counting only time the page is visible: a hidden tab may hold its
 * videos unloaded until the user comes back. Tentative (C-fix after the first M3 run on Douyin).
 */
export const NO_VIDEO_WAIT_MS = 60_000;
/** Hard cap on the same wait, hidden time included, so a tab left in the background does not wait for ever. */
export const NO_VIDEO_WAIT_MAX_MS = 10 * 60_000;

/**
 * Ticks in a row the overlay's video must be hidden, with another video shown, before the overlay moves: a player that
 * hides its video for a moment (a transition, a reload of the stream) keeps it.
 */
export const HIDDEN_TICKS = 2;

/** A wait for a video to draw cues on. Plain data, advanced by `accountWait`. */
export interface NoVideoWait {
  startedAt: number;
  /** Visible time spent waiting so far, up to `lastAt`. */
  visibleMs: number;
  /** When the wait was last accounted, and whether the page was visible then. */
  lastAt: number;
  lastVisible: boolean;
  /** Attempts to draw, the first one included. */
  tries: number;
  /** The census when the wait started. */
  census: string;
  /** The cues were pushed by the service worker (a run or a click), not looked up by the page itself. */
  pushed: boolean;
}

export function startWait(now: number, visible: boolean, census: string, pushed: boolean): NoVideoWait {
  return { startedAt: now, visibleMs: 0, lastAt: now, lastVisible: visible, tries: 1, census, pushed };
}

/** The wait at `now`: the time since the last account counts as visible if the page was visible then. Pure. */
export function accountWait(w: NoVideoWait, now: number, visible: boolean): NoVideoWait {
  const dt = Math.max(0, now - w.lastAt);
  return { ...w, visibleMs: w.visibleMs + (w.lastVisible ? dt : 0), lastAt: now, lastVisible: visible };
}

/** Keep waiting, or give up: after `NO_VIDEO_WAIT_MS` visible or `NO_VIDEO_WAIT_MAX_MS` in all. Pure. */
export function waitVerdict(w: NoVideoWait): 'wait' | 'give-up' {
  return w.visibleMs >= NO_VIDEO_WAIT_MS || w.lastAt - w.startedAt >= NO_VIDEO_WAIT_MAX_MS ? 'give-up' : 'wait';
}

/** The diagnostic line for the end of a wait. Pure. */
export function waitLine(w: NoVideoWait, outcome: 'attached' | 'gave-up' | 'page-moved', censusNow?: string): string {
  const s = (ms: number) => (ms / 1000).toFixed(1);
  const spent = `${s(w.lastAt - w.startedAt)} s (${s(w.visibleMs)} s visible, ${w.tries} tries)`;
  const head = `Overlay: no video qualified when the cues came (${w.census}); `;
  if (outcome === 'attached') return head + `attached after ${spent}.`;
  if (outcome === 'page-moved') return head + `stopped waiting after ${spent}: the page moved to another video.`;
  return head + `gave up after ${spent}; at the end: ${censusNow ?? 'unknown'}.`;
}

export interface EpisodeFollower {
  /**
   * Cues from the service worker: shown if they belong to the page's episode, kept off the screen otherwise. With no
   * video to draw on yet, the reply is `pending` and the follower waits for one (see `NoVideoWait`).
   */
  show(msg: OverlayCuesMsg): OverlayReply;
  /** The overlay was removed on request: stop following until new cues arrive. */
  removed(): void;
  /**
   * Start following without cues from the service worker: look up the page's saved translation and show it if there
   * is one, then follow the URL. For the copy registered per origin (B-07, lib/autoshow.ts), which runs on every page
   * load. With nothing saved it draws nothing. Cues that arrive while the lookup is out win over its answer.
   */
  start(): Promise<void>;
  tick(): Promise<void>;
  /** The episode of the cues being shown, if known. */
  readonly episodeKey: string | undefined;
  /** A line was edited and saved (B-06): keep it in the cues drawn again later (a swapped video element, a retry). */
  edited(edit: CueEdit): void;
  /** True while cues wait for a video. */
  readonly waiting: boolean;
}

function keyOf(url: string): string | undefined {
  try {
    return episodeKey(url);
  } catch {
    return undefined;
  }
}

export function createEpisodeFollower(deps: FollowDeps): EpisodeFollower {
  const now = () => (deps.now ? deps.now() : Date.now());
  const visible = () => (deps.visible ? deps.visible() : true);
  const census = () => (deps.census ? deps.census() : 'no census');
  /** Episode the page URL named at the last tick. */
  let pageKey = keyOf(deps.currentUrl());
  /** Last cues accepted for the page's episode, drawn or waiting for a video. */
  let cues: OverlayCuesMsg | null = null;
  let drawn = false;
  /** The wait for a video, while `cues` could not be drawn. */
  let wait: NoVideoWait | null = null;
  let unwatch: (() => void) | null = null;
  /** Following starts with the first cues the service worker sends, and stops on `removed`. */
  let active = false;
  /** Bumped on every URL change, so a slow lookup for a page already left is dropped. */
  let generation = 0;
  /** Ticks in a row the drawn overlay's video was hidden with another one shown. */
  let hiddenTicks = 0;

  /** Ends the wait, if any; reports how it ended when there is something worth telling. */
  function endWait(outcome: 'attached' | 'gave-up' | 'page-moved' | null): void {
    if (!wait) return;
    const w = accountWait(wait, now(), visible());
    wait = null;
    unwatch?.();
    unwatch = null;
    if (!outcome || !deps.report) return;
    // A page that looked its own translation up (auto-show) waits for its video on every load: only a give-up is news.
    if (outcome === 'gave-up') deps.report(waitLine(w, outcome, census()));
    else if (w.pushed) deps.report(waitLine(w, outcome));
  }

  /** Tries to draw `cues`. No video: starts the wait, or carries it on until its bound. */
  function attempt(pushed: boolean): OverlayReply {
    if (wait) wait = { ...accountWait(wait, now(), visible()), tries: wait.tries + 1 };
    const reply = deps.handle(cues!);
    drawn = reply.ok;
    if (reply.ok) {
      endWait('attached');
      return reply;
    }
    if (reply.reason !== 'no-video') {
      endWait(null);
      return reply;
    }
    if (!wait) {
      wait = startWait(now(), visible(), census(), pushed);
      if (deps.watch) unwatch = deps.watch(retry);
      return { ok: true, pending: true, videos: wait.census };
    }
    const videos = wait.census;
    if (waitVerdict(wait) === 'give-up') endWait('gave-up');
    return { ok: true, pending: true, videos };
  }

  function retry(): void {
    if (active && cues && !drawn && wait) attempt(wait.pushed);
  }

  /** New cues to show for the page's episode: any earlier wait ends here, unreported. */
  function take(msg: OverlayCuesMsg, pushed: boolean): OverlayReply {
    endWait(null);
    cues = msg;
    return attempt(pushed);
  }

  function hide(): void {
    if (drawn) deps.handle({ type: 'overlay-remove' });
    drawn = false;
    cues = null;
  }

  return {
    show(msg) {
      active = true;
      // A lookup still out (start, or a URL change) must not draw over these cues.
      generation++;
      pageKey = keyOf(deps.currentUrl());
      const key = msg.episodeKey ?? pageKey;
      // The run finished after the page moved on: nothing to draw here. Saved, so it comes back with the URL.
      if (key !== pageKey) return { ok: true };
      // Cues of another episode while the old one is still drawn (the URL changed and these came before the tick):
      // take the old overlay down first, so a line being typed there is saved to its own episode, not carried over.
      if (drawn && cues && cues.episodeKey !== key) hide();
      return take({ ...msg, episodeKey: key }, true);
    },

    removed() {
      active = false;
      generation++;
      endWait(null);
      drawn = false;
      cues = null;
    },

    async start() {
      active = true;
      const url = deps.currentUrl();
      const key = keyOf(url);
      pageKey = key;
      if (!key || cues) return;
      const gen = ++generation;
      const found = await deps.lookup(url).catch(() => null);
      if (gen !== generation || !found) return;
      take({ ...found, episodeKey: key }, false);
    },

    get episodeKey() {
      return cues?.episodeKey ?? pageKey;
    },

    get waiting() {
      return !!wait;
    },

    edited(edit) {
      const next = cues && applyCueEdit(cues.cues, edit);
      if (next) cues = { ...cues!, cues: next };
    },

    async tick() {
      if (!active) return;
      const url = deps.currentUrl();
      const key = keyOf(url);
      if (key !== pageKey) {
        pageKey = key;
        const gen = ++generation;
        endWait('page-moved');
        hide();
        if (!key) return;
        const found = await deps.lookup(url).catch(() => null);
        if (gen !== generation || !found) return;
        take({ ...found, episodeKey: key }, false);
        return;
      }
      if (!cues) return;
      if (!drawn) {
        hiddenTicks = 0;
        retry();
      } else if (deps.overlayLost()) {
        hiddenTicks = 0;
        attempt(false);
      } else if (deps.overlayHidden?.()) {
        if (++hiddenTicks >= HIDDEN_TICKS) {
          hiddenTicks = 0;
          attempt(false);
        }
      } else hiddenTicks = 0;
    },
  };
}
