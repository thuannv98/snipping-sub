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
}

/** Remove the overlay: no element or page listener is left. A later `overlay-cues` creates it again. */
export interface OverlayRemoveMsg {
  type: 'overlay-remove';
}

export type OverlayMsg = OverlayCuesMsg | OverlayRemoveMsg;

/** What the content script answers. `ok: false` with `reason: 'no-video'` when no visible video was found. */
export type OverlayReply = { ok: true } | { ok: false; reason: 'no-video' | 'bad-message' };

export function isOverlayMsg(m: unknown): m is OverlayMsg {
  const t = (m as { type?: unknown } | null)?.type;
  return t === 'overlay-cues' || t === 'overlay-remove';
}
