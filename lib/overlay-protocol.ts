import type { CueEdit } from './cue-edit';
import type { Cue, RegionFrac } from './types';

/**
 * Messages the service worker sends to the overlay content script (`entrypoints/overlay.content/`) with
 * `chrome.tabs.sendMessage(tabId, msg)`. Inject the script first: see the header of that entrypoint.
 */

/**
 * Show (or replace) the cue list. Sending it again, for example once translation finishes, swaps the list in place
 * without a page reload. Cues without `text` show nothing.
 */
export interface OverlayCuesMsg {
  type: 'overlay-cues';
  cues: Cue[];
  /** Subtitle region as fractions of the video box; also used to find the video under it. */
  region: RegionFrac;
  /** Show each cue this many seconds earlier than its scanned time (`Settings.cueLeadSeconds`). */
  cueLeadSeconds: number;
  /**
   * The episode these cues belong to (`episodeKey` in lib/store.ts). When the page moves to another video without a
   * reload, the content script hides the cues of this one and asks for the new one's (`OverlayLookupMsg`).
   */
  episodeKey?: string;
}

/** Remove the overlay: no element or page listener is left. A later `overlay-cues` creates it again. */
export interface OverlayRemoveMsg {
  type: 'overlay-remove';
}

export type OverlayMsg = OverlayCuesMsg | OverlayRemoveMsg;

/** What the content script answers. `ok: false` with `reason: 'no-video'` when no visible video was found. */
export type OverlayReply = { ok: true } | { ok: false; reason: 'no-video' | 'bad-message' };

/**
 * Content script -> service worker, when the page URL now names another episode than the one shown (a site that
 * changes video without a reload). Reply: the `OverlayCuesMsg` for that episode, or null when nothing translated is
 * saved for it.
 */
export interface OverlayLookupMsg {
  to: 'bg';
  type: 'overlay-lookup';
  url: string;
}

export function isOverlayLookupMsg(m: unknown): m is OverlayLookupMsg {
  const o = m as { to?: unknown; type?: unknown; url?: unknown } | null;
  return o?.to === 'bg' && o.type === 'overlay-lookup' && typeof o.url === 'string';
}

/**
 * Content script -> service worker, when the user edited a line on the overlay (B-06). The worker saves it into the
 * episode (`episodeKey`, or the one `url` names) with `edited: true`. Reply: `SaveEditResult` from lib/cue-edit.ts.
 */
export interface OverlayEditMsg {
  to: 'bg';
  type: 'overlay-edit';
  url: string;
  episodeKey?: string;
  edit: CueEdit;
}

export function isOverlayEditMsg(m: unknown): m is OverlayEditMsg {
  const o = m as { to?: unknown; type?: unknown; url?: unknown; edit?: Partial<CueEdit> } | null;
  const e = o?.edit;
  return (
    o?.to === 'bg' &&
    o.type === 'overlay-edit' &&
    typeof o.url === 'string' &&
    typeof e === 'object' &&
    e !== null &&
    Number.isFinite(e.start) &&
    Number.isFinite(e.end) &&
    typeof e.source === 'string' &&
    typeof e.text === 'string'
  );
}

export function isOverlayMsg(m: unknown): m is OverlayMsg {
  const t = (m as { type?: unknown } | null)?.type;
  return t === 'overlay-cues' || t === 'overlay-remove';
}
