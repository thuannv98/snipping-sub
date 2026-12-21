import type { CueEdit } from './cue-edit';
import type { CaptionStyle, Cue, RegionFrac } from './types';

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
  /**
   * Show each cue this many seconds earlier than its stored time: `Settings.cueLeadSeconds` minus the episode's timing
   * offset (`leadWithOffset` in lib/timing-offset.ts), so it may be negative.
   */
  cueLeadSeconds: number;
  /**
   * The episode these cues belong to (`episodeKey` in lib/store.ts). When the page moves to another video without a
   * reload, the content script hides the cues of this one and asks for the new one's (`OverlayLookupMsg`).
   */
  episodeKey?: string;
  /** Dubbing options (B-11), so a page that shows cues by itself (auto-show, a video change) dubs as the user chose. */
  dub?: DubOptions;
  /** Caption style for the site (C-11, `Store.getCaptionStyle`). Absent: the overlay keeps the one it has. */
  style?: CaptionStyle;
}

/** Dubbing options (B-11), stored by the service worker (`Store.getDubOptions`). */
export interface DubOptions {
  /** Read the translation aloud. Default off. */
  on: boolean;
  /** Video volume while a line is read, as a fraction of the user's volume (0..1). */
  duck: number;
  /**
   * Base reading speed, a multiple of the voice's normal rate (`MIN_BASE_RATE..MAX_BASE_RATE` in lib/dub.ts).
   * Stored options from before this field read as `DEFAULT_BASE_RATE`; a message without it gets the default too.
   * Since C-06 this is the fallback for a voice without its own entry in `rates` (see lib/dub-voice.ts).
   */
  rate: number;
  /** The voice the user chose in the popup, by name (C-06). Absent: the default voice (`defaultVoice`). */
  voice?: string;
  /** Base reading speed per voice name (C-06), same range as `rate`. */
  rates?: Record<string, number>;
  /**
   * The chosen voice the user was already told is missing (C-06), so the overlay says it once, not on every page.
   * Cleared when the user chooses a voice again.
   */
  voiceMissingTold?: string;
}

/** Turn dubbing on or off in the tab, or change its options (B-11). Reply: `DubStatus`. */
export interface OverlayDubMsg {
  type: 'overlay-dub';
  dub: DubOptions;
}

/** What the content script answers to `OverlayDubMsg`. */
export interface DubStatus {
  /** Dubbing is on now. False when asked off, or when it could not start (`reason`). */
  on: boolean;
  /** Why it could not start: no Vietnamese voice installed, or no speechSynthesis at all. */
  reason?: 'no-voice' | 'no-synth';
  /** Name and language of the voice in use. */
  voice?: string;
  /** An overlay with cues is up, so there is something to read now. */
  overlay: boolean;
  /**
   * The page has had a user click or key press (navigator.userActivation.hasBeenActive). Chrome refuses
   * speechSynthesis.speak on a page that has not, unless its media engagement lets it autoplay with sound.
   */
  activation: boolean;
}

export function isOverlayDubMsg(m: unknown): m is OverlayDubMsg {
  const o = m as { type?: unknown; dub?: Partial<DubOptions> } | null;
  return (
    o?.type === 'overlay-dub' &&
    typeof o.dub === 'object' &&
    o.dub !== null &&
    typeof o.dub.on === 'boolean' &&
    Number.isFinite(o.dub.duck) &&
    (o.dub.rate === undefined || Number.isFinite(o.dub.rate)) &&
    (o.dub.voice === undefined || typeof o.dub.voice === 'string') &&
    (o.dub.rates === undefined || (typeof o.dub.rates === 'object' && o.dub.rates !== null)) &&
    (o.dub.voiceMissingTold === undefined || typeof o.dub.voiceMissingTold === 'string')
  );
}

/** Content script -> service worker: the dubbing diagnostic line (B-11), stored under `DUB_DIAG_KEY`. No reply. */
export interface DubDiagMsg {
  to: 'bg';
  type: 'dub-diag';
  line: string;
}

export function isDubDiagMsg(m: unknown): m is DubDiagMsg {
  const o = m as { to?: unknown; type?: unknown; line?: unknown } | null;
  return o?.to === 'bg' && o.type === 'dub-diag' && typeof o.line === 'string';
}

/**
 * Content script -> service worker: the overlay told the user that their chosen voice is missing and which one reads
 * instead (C-06). The worker stores it as `DubOptions.voiceMissingTold`, so other pages do not tell it again. No reply.
 */
export interface DubVoiceToldMsg {
  to: 'bg';
  type: 'dub-voice-told';
  voice: string;
}

export function isDubVoiceToldMsg(m: unknown): m is DubVoiceToldMsg {
  const o = m as { to?: unknown; type?: unknown; voice?: unknown } | null;
  return o?.to === 'bg' && o.type === 'dub-voice-told' && typeof o.voice === 'string' && o.voice !== '';
}

/** `chrome.storage.local` item holding the latest dubbing diagnostic line, shown with the other diagnostic lines. */
export const DUB_DIAG_KEY = 'dubDiag';

/**
 * Popup -> service worker: change the dubbing options (B-11) and apply them to tab `tabId`. Turning on injects the
 * overlay script there (the popup's activeTab grant). Reply: `DubSetReply`. With no option set it re-sends the stored
 * options: the popup stores the voice and the per-voice speeds itself (C-06), then asks for them to be applied.
 */
export interface DubSetMsg {
  to: 'bg';
  type: 'dub-set';
  tabId: number;
  on?: boolean;
  duck?: number;
  rate?: number;
}

export function isDubSetMsg(m: unknown): m is DubSetMsg {
  const o = m as { to?: unknown; type?: unknown; tabId?: unknown; on?: unknown; duck?: unknown; rate?: unknown } | null;
  return (
    o?.to === 'bg' &&
    o.type === 'dub-set' &&
    typeof o.tabId === 'number' &&
    (o.on === undefined || typeof o.on === 'boolean') &&
    (o.duck === undefined || Number.isFinite(o.duck)) &&
    (o.rate === undefined || Number.isFinite(o.rate))
  );
}

/**
 * - `on`: reading now. `no-overlay`: on, but there is no translation on the video yet.
 * - `off`: off. `no-voice`: could not turn on, no Vietnamese voice (stored off again).
 * - `unavailable`: the tab could not be reached (a page extensions cannot run on).
 */
export interface DubSetReply {
  on: boolean;
  result: 'on' | 'no-overlay' | 'off' | 'no-voice' | 'unavailable';
  voice?: string;
  /** See `DubStatus.activation`. */
  activation?: boolean;
}

/**
 * Turn the caption style mode (C-11) on, off (`on` false) or over (`on` absent) in the tab. Without an overlay, one is
 * made on the video under `region` (or the most likely video) to show the sample line. Reply: `OverlayStyleReply`.
 */
export interface OverlayStyleMsg {
  type: 'overlay-style';
  on?: boolean;
  /** The site's stored style, to start from. */
  style: CaptionStyle;
  region?: RegionFrac;
}

export function isOverlayStyleMsg(m: unknown): m is OverlayStyleMsg {
  const o = m as { type?: unknown; on?: unknown; style?: unknown } | null;
  return (
    o?.type === 'overlay-style' &&
    (o.on === undefined || typeof o.on === 'boolean') &&
    typeof o.style === 'object' &&
    o.style !== null
  );
}

/**
 * Show or hide the translation on the page (the `toggle-overlay` shortcut, lib/commands.ts). Reply:
 * `OverlayToggleReply`. Only toggles an overlay that has cues; without one the reply says so and the service worker
 * shows the saved translation instead.
 */
export interface OverlayToggleMsg {
  type: 'overlay-toggle';
}

export function isOverlayToggleMsg(m: unknown): m is OverlayToggleMsg {
  return (m as { type?: unknown } | null)?.type === 'overlay-toggle';
}

/** `visible`: the new state. `no-overlay`: nothing translated is drawn in this tab. */
export type OverlayToggleReply = { ok: true; visible: boolean } | { ok: false; reason: 'no-overlay' };

/** Whether the style mode is on now, or why it could not start. */
export type OverlayStyleReply = { ok: true; on: boolean } | { ok: false; reason: 'no-video' };

/**
 * Content script -> service worker: the user changed the caption style on the page (C-11). The worker stores it for
 * the origin of the sender's page (from `sender`, not `url`, which it ignores); null goes back to the default. Reply:
 * the stored `CaptionStyle`.
 */
export interface CaptionStylePutMsg {
  to: 'bg';
  type: 'caption-style-put';
  url: string;
  style: CaptionStyle | null;
}

export function isCaptionStylePutMsg(m: unknown): m is CaptionStylePutMsg {
  const o = m as { to?: unknown; type?: unknown; url?: unknown; style?: unknown } | null;
  return o?.to === 'bg' && o.type === 'caption-style-put' && typeof o.url === 'string' && typeof o.style === 'object';
}

/**
 * Popup -> service worker: turn the caption style mode (C-11) on or off in tab `tabId` (over, with `on` absent).
 * Injects the overlay script there (the popup's activeTab grant). Reply: `CaptionStyleModeReply`.
 */
export interface CaptionStyleModeMsg {
  to: 'bg';
  type: 'caption-style-mode';
  tabId: number;
  on?: boolean;
}

export function isCaptionStyleModeMsg(m: unknown): m is CaptionStyleModeMsg {
  const o = m as { to?: unknown; type?: unknown; tabId?: unknown; on?: unknown } | null;
  return (
    o?.to === 'bg' &&
    o.type === 'caption-style-mode' &&
    typeof o.tabId === 'number' &&
    (o.on === undefined || typeof o.on === 'boolean')
  );
}

/** `on`/`off`: the mode is now on or off. `no-video`: no video on the page. `unavailable`: the tab could not be reached. */
export interface CaptionStyleModeReply {
  result: 'on' | 'off' | 'no-video' | 'unavailable';
}

/**
 * Popup -> service worker ("Hiện bản dịch cũ", next to an unfinished retranslation draft): show the saved translation
 * of the video in tab `tabId`. The worker injects the overlay script there (the popup's activeTab grant) and sends it
 * the episode's live cues, never the draft, the way a finished run does. No API call, no run. Reply:
 * `OverlayShowSavedReply`.
 */
export interface OverlayShowSavedMsg {
  to: 'bg';
  type: 'overlay-show-saved';
  tabId: number;
}

export function isOverlayShowSavedMsg(m: unknown): m is OverlayShowSavedMsg {
  const o = m as { to?: unknown; type?: unknown; tabId?: unknown } | null;
  return o?.to === 'bg' && o.type === 'overlay-show-saved' && typeof o.tabId === 'number';
}

/**
 * `shown`: drawn on a video. `no-video`: sent, but no video qualified yet (the overlay keeps the cues and waits for
 * one). `no-episode`: nothing translated is saved for the tab's video. `unavailable`: the tab could not be reached.
 */
export interface OverlayShowSavedReply {
  result: 'shown' | 'no-video' | 'no-episode' | 'unavailable';
}

/** What `showSavedOverlay` needs from the service worker. */
export interface ShowSavedDeps {
  /** The tab's URL, or undefined when it cannot be read. */
  tabUrl(tabId: number): Promise<string | undefined>;
  /** The saved translation for the video at `url` as an overlay message (live cues only), or null. */
  lookup(url: string): Promise<OverlayCuesMsg | null>;
  /** Injects the overlay and sends it `msg`: the job's own ready step. Throws when the tab refused. */
  show(tabId: number, msg: OverlayCuesMsg): Promise<{ pending?: boolean }>;
}

/** Handles `overlay-show-saved`: the lookup the overlay uses, then the send the job uses. Never throws. */
export async function showSavedOverlay(tabId: number, deps: ShowSavedDeps): Promise<OverlayShowSavedReply> {
  const url = await deps.tabUrl(tabId).catch(() => undefined);
  if (!url) return { result: 'unavailable' };
  const msg = await deps.lookup(url).catch(() => null);
  if (!msg) return { result: 'no-episode' };
  try {
    const outcome = await deps.show(tabId, msg);
    return { result: outcome.pending ? 'no-video' : 'shown' };
  } catch {
    return { result: 'unavailable' };
  }
}

/** Remove the overlay: no element or page listener is left. A later `overlay-cues` creates it again. */
export interface OverlayRemoveMsg {
  type: 'overlay-remove';
}

export type OverlayMsg = OverlayCuesMsg | OverlayRemoveMsg;

/**
 * What the content script answers.
 * - `{ ok: true }`: drawn (or kept off the screen on purpose: the page has left the cues' episode).
 * - `{ ok: true, pending: true, videos }`: no video qualified yet, so the cues are kept and the content script keeps
 *   trying to draw them on its own, for a bounded time (`NO_VIDEO_WAIT_MS` in lib/overlay-follow.ts). The content
 *   script owns that wait; the sender does not wait for it. `videos` is the page's video census at that moment
 *   (`formatVideoCensus` in lib/video-target.ts), for the diagnostic line.
 * - `ok: false` with `reason: 'no-video'`: the overlay controller itself found no video (lib/overlay.ts). The content
 *   script turns that into `pending` for cues.
 */
export type OverlayReply =
  | { ok: true; pending?: undefined }
  | { ok: true; pending: true; videos: string }
  | { ok: false; reason: 'no-video' | 'bad-message' };

/**
 * Content script -> service worker: the outcome of a wait for a video (`pending` above): attached after some time, or
 * given up. The worker stores `line` under `OVERLAY_DIAG_KEY`, shown with the other diagnostic lines. No reply.
 */
export interface OverlayDiagMsg {
  to: 'bg';
  type: 'overlay-diag';
  line: string;
}

export function isOverlayDiagMsg(m: unknown): m is OverlayDiagMsg {
  const o = m as { to?: unknown; type?: unknown; line?: unknown } | null;
  return o?.to === 'bg' && o.type === 'overlay-diag' && typeof o.line === 'string';
}

/** `chrome.storage.local` item holding the latest overlay diagnostic line (a wait for the video, English). */
export const OVERLAY_DIAG_KEY = 'overlayDiag';

/**
 * Content script -> service worker, when the page URL now names another episode than the one shown (a site that
 * changes video without a reload). Reply: the `OverlayCuesMsg` for that episode, or null when nothing translated is
 * saved for it. The worker looks up the sender's page as the browser reports it, not `url` (kept for older callers).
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
 * `edit.index` (the cue's place in the episode's list) is optional: a message without it is still valid and the cue
 * is then found by its start, end and source, as before.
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
    typeof e.text === 'string' &&
    (e.index === undefined || (Number.isInteger(e.index) && e.index >= 0))
  );
}

export function isOverlayMsg(m: unknown): m is OverlayMsg {
  const t = (m as { type?: unknown } | null)?.type;
  return t === 'overlay-cues' || t === 'overlay-remove';
}
