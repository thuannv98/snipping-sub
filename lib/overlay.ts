import { cueIndexAt, prepareCues } from './cue-lookup';
import { isOverlayMsg, type OverlayReply } from './overlay-protocol';
import type { Cue, RegionFrac } from './types';
import { findVideoTarget, regionToViewport } from './video-target';

/**
 * Translation overlay drawn over a video page, following the video clock. Used by `entrypoints/overlay.content/`;
 * no extension API is used here, so the e2e tests can run it on a plain mock page.
 */

export interface OverlayOptions {
  cues: Cue[];
  region: RegionFrac;
  cueLeadSeconds: number;
}

export interface Overlay {
  readonly video: HTMLVideoElement;
  /** Replace any of the options in place (e.g. the translated cue list) and redraw. */
  update(opts: Partial<OverlayOptions>): void;
  /** Show or hide; returns the new visibility. Also bound to the keyboard shortcut (see `isToggleShortcut`). */
  toggle(visible?: boolean): boolean;
  /** Remove every element, listener, observer and frame callback this overlay added. Safe to call twice. */
  destroy(): void;
}

type Box = { left: number; top: number; width: number; height: number };

/** Attribute on the overlay's host element. */
export const OVERLAY_HOST_ATTR = 'data-hardsub-overlay';

/** Space between the overlay and the subtitle region or the video edge, in CSS pixels. */
const GAP = 6;

/** Toggle shortcut: Alt+Shift+T (Option+Shift+T on a Mac). Matched by physical key so the Mac Option layer does not matter. */
export function isToggleShortcut(e: KeyboardEvent): boolean {
  return e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyT' && !e.repeat;
}

/**
 * Where to put an overlay of size `size` so it does not cover the subtitle region: centred on the region, just above
 * it if there is room inside the video, else just below, else on the side with more room. Always kept inside `video`
 * (when it fits). Pure, in viewport pixels.
 */
export function placeOverlay(
  video: Box,
  region: Box,
  size: { width: number; height: number },
  gap = GAP,
): { left: number; top: number } {
  const vRight = video.left + video.width;
  const vBottom = video.top + video.height;
  const above = region.top - gap - size.height;
  const below = region.top + region.height + gap;
  let top: number;
  if (above >= video.top + gap) top = above;
  else if (below + size.height <= vBottom - gap) top = below;
  else top = region.top - video.top >= vBottom - (region.top + region.height) ? above : below;
  top = Math.min(Math.max(top, video.top), vBottom - size.height);
  let left = region.left + region.width / 2 - size.width / 2;
  left = Math.min(Math.max(left, video.left), vRight - size.width);
  return { left: Math.round(left), top: Math.round(top) };
}

const STYLE = `
:host { all: initial; }
.box {
  box-sizing: border-box;
  display: inline-block;
  padding: 0.2em 0.6em;
  border-radius: 0.3em;
  background: rgba(0, 0, 0, 0.62);
  color: #fff;
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  font-weight: 500;
  line-height: 1.35;
  text-align: center;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
`;

export function createOverlay(video: HTMLVideoElement, initial: OverlayOptions): Overlay {
  const doc = video.ownerDocument;
  const win = doc.defaultView ?? window;
  let cues = prepareCues(initial.cues);
  let region = initial.region;
  let lead = initial.cueLeadSeconds;
  let visible = true;
  let dead = false;
  let current = -2; // index of the cue last looked up; -2 forces a lookup
  let text = '';

  const host = doc.createElement('div');
  host.setAttribute(OVERLAY_HOST_ATTR, '');
  // Inline host styles: the page's CSS can still target the host element, so pin what matters.
  host.style.cssText =
    'all:initial;position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;contain:layout style';
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = STYLE;
  const box = doc.createElement('div');
  box.className = 'box';
  root.append(style, box);
  doc.documentElement.append(host);

  const place = () => {
    if (dead || !visible || !text) return;
    const v = video.getBoundingClientRect();
    const fontPx = Math.round(Math.min(32, Math.max(14, v.height * 0.045)));
    box.style.fontSize = `${fontPx}px`;
    box.style.maxWidth = `${Math.max(100, Math.floor(v.width * 0.9))}px`;
    const size = { width: box.offsetWidth, height: box.offsetHeight };
    const p = placeOverlay(v, regionToViewport(v, region), size);
    host.style.transform = `translate(${p.left}px, ${p.top}px)`;
  };

  const render = () => {
    const show = visible && !!text;
    host.style.display = show ? 'block' : 'none';
    if (show) place();
  };

  /** Read the clock and touch the DOM only when the cue changes. */
  const update = () => {
    const i = cueIndexAt(cues, video.currentTime + lead);
    if (i === current) return;
    current = i;
    const next = i >= 0 ? (cues[i]!.text ?? '') : '';
    if (next === text) return;
    text = next;
    box.textContent = text;
    render();
  };

  // Frame loop: one read per presented frame, or per animation frame where requestVideoFrameCallback is missing.
  // While paused no frame is presented, so the text stays as it is.
  const rvfc = 'requestVideoFrameCallback' in video;
  let handle = 0;
  const onFrame = () => {
    if (dead) return;
    update();
    schedule();
  };
  const schedule = () => {
    handle = rvfc ? (video as any).requestVideoFrameCallback(onFrame) : win.requestAnimationFrame(onFrame);
  };

  // Follow the video box: window resize, any scroll (captured, so scrolling containers count too), and the
  // element's own size changes. Coalesced to one placement per animation frame.
  let placeQueued = 0;
  const queuePlace = () => {
    if (placeQueued || dead) return;
    placeQueued = win.requestAnimationFrame(() => {
      placeQueued = 0;
      place();
    });
  };
  const onKey = (e: KeyboardEvent) => {
    if (!isToggleShortcut(e)) return;
    e.preventDefault();
    e.stopPropagation();
    toggle();
  };
  const resizeObs = new ResizeObserver(queuePlace);
  resizeObs.observe(video);
  win.addEventListener('resize', queuePlace);
  doc.addEventListener('scroll', queuePlace, { capture: true, passive: true });
  win.addEventListener('keydown', onKey, true);
  // A seek while paused may not present a frame right away; read the clock on these too.
  video.addEventListener('seeked', update);
  video.addEventListener('seeking', update);

  const toggle = (want?: boolean) => {
    if (dead) return false;
    visible = want ?? !visible;
    render();
    return visible;
  };

  const destroy = () => {
    if (dead) return;
    dead = true;
    if (rvfc) (video as any).cancelVideoFrameCallback?.(handle);
    else win.cancelAnimationFrame(handle);
    if (placeQueued) win.cancelAnimationFrame(placeQueued);
    resizeObs.disconnect();
    win.removeEventListener('resize', queuePlace);
    doc.removeEventListener('scroll', queuePlace, { capture: true });
    win.removeEventListener('keydown', onKey, true);
    video.removeEventListener('seeked', update);
    video.removeEventListener('seeking', update);
    host.remove();
  };

  update();
  schedule();

  return {
    video,
    update(opts) {
      if (dead) return;
      if (opts.cues) cues = prepareCues(opts.cues);
      if (opts.region) region = opts.region;
      if (opts.cueLeadSeconds !== undefined) lead = opts.cueLeadSeconds;
      current = -2;
      update();
      if (opts.region) render();
    },
    toggle,
    destroy,
  };
}

/**
 * Turns overlay messages into overlay actions. One overlay at a time; a new `overlay-cues` updates it in place.
 * The content script entrypoint feeds it from `runtime.onMessage`; the e2e tests call `handle` directly.
 */
export function createOverlayController(doc: Document = document) {
  let overlay: Overlay | null = null;
  const remove = () => {
    overlay?.destroy();
    overlay = null;
  };
  return {
    get overlay() {
      return overlay;
    },
    handle(msg: unknown): OverlayReply {
      if (!isOverlayMsg(msg)) return { ok: false, reason: 'bad-message' };
      if (msg.type === 'overlay-remove') {
        remove();
        return { ok: true };
      }
      const opts: OverlayOptions = { cues: msg.cues, region: msg.region, cueLeadSeconds: msg.cueLeadSeconds };
      if (overlay?.video.isConnected) {
        overlay.update(opts);
        return { ok: true };
      }
      remove();
      const target = findVideoTarget({ region: msg.region }, doc);
      if (!target) return { ok: false, reason: 'no-video' };
      overlay = createOverlay(target.video, opts);
      return { ok: true };
    },
    dispose: remove,
  };
}
