import { applyCueEdit, type CueEdit } from './cue-edit';
import type { OverlayCuesMsg, OverlayMsg, OverlayReply } from './overlay-protocol';
import { episodeKey } from './store';

/**
 * Keeps the overlay on the right episode when a site changes video without a page reload (Douyin, YouTube): the
 * content script lives on, so without this the old cues would keep playing over the new video.
 *
 * Every `tick` (the content script calls it on a timer) compares the episode named by the page URL with the one shown:
 *   - another episode: hide the overlay, then ask the service worker for that episode's saved translation and show it;
 *   - cues that could not be drawn yet (the new video was not on the page yet): try again, for a while;
 *   - the same episode whose video element was swapped out: draw again on the new one.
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
}

/** Ticks spent retrying cues that found no video, before giving up until the next URL change. */
export const NO_VIDEO_RETRIES = 20;

export interface EpisodeFollower {
  /** Cues from the service worker: shown if they belong to the page's episode, kept off the screen otherwise. */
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
}

function keyOf(url: string): string | undefined {
  try {
    return episodeKey(url);
  } catch {
    return undefined;
  }
}

export function createEpisodeFollower(deps: FollowDeps): EpisodeFollower {
  /** Episode the page URL named at the last tick. */
  let pageKey = keyOf(deps.currentUrl());
  /** Last cues accepted for the page's episode, drawn or waiting for a video. */
  let cues: OverlayCuesMsg | null = null;
  let drawn = false;
  let retries = 0;
  /** Following starts with the first cues the service worker sends, and stops on `removed`. */
  let active = false;
  /** Bumped on every URL change, so a slow lookup for a page already left is dropped. */
  let generation = 0;

  function draw(msg: OverlayCuesMsg): OverlayReply {
    const reply = deps.handle(msg);
    drawn = reply.ok;
    return reply;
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
      cues = { ...msg, episodeKey: key };
      retries = 0;
      return draw(cues);
    },

    removed() {
      active = false;
      generation++;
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
      cues = { ...found, episodeKey: key };
      retries = 0;
      draw(cues);
    },

    get episodeKey() {
      return cues?.episodeKey ?? pageKey;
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
        hide();
        if (!key) return;
        const found = await deps.lookup(url).catch(() => null);
        if (gen !== generation || !found) return;
        cues = { ...found, episodeKey: key };
        retries = 0;
        draw(cues);
        return;
      }
      if (!cues) return;
      if (!drawn) {
        if (retries >= NO_VIDEO_RETRIES) return;
        retries++;
        draw(cues);
      } else if (deps.overlayLost()) {
        draw(cues);
      }
    },
  };
}
