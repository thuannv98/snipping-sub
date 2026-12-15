import { t, type MessageKey } from './i18n';
import { isRegionMsg, type RegionCancelReply, type RegionPickResult } from './region-protocol';
import type { RegionFrac } from './types';
import { findVideoTarget, regionToViewport } from './video-target';

/**
 * On-page subtitle region picker (A-07), used by `entrypoints/region.content/`. Storage is passed in, so the e2e
 * tests can run the built script on a plain mock page with a stub `chrome.storage.local`.
 */

export type Rect = { left: number; top: number; width: number; height: number };

/** Attribute on every host element the picker adds (picking layer, outline, notice). */
export const REGION_HOST_ATTR = 'data-hardsub-region';

/** How long the outline of an accepted region, or a notice, stays on screen. */
export const FLASH_MS = 3000;

/** A drag smaller than this (CSS pixels, both sides) is a stray click and keeps the previous selection. */
const MIN_DRAG = 4;

/** At least this share of the rectangle must lie on the video; the rest is clipped off. */
const MIN_ON_VIDEO = 0.5;

/**
 * `rect` (viewport pixels) as fractions of the video box `box`, clipped to the box. Null when less than half of the
 * rectangle lies on the video. Pure; the inverse of `regionToViewport`.
 */
export function rectToRegion(rect: Rect, box: Rect): RegionFrac | null {
  if (!(rect.width > 0 && rect.height > 0 && box.width > 0 && box.height > 0)) return null;
  const left = Math.max(rect.left, box.left);
  const top = Math.max(rect.top, box.top);
  const right = Math.min(rect.left + rect.width, box.left + box.width);
  const bottom = Math.min(rect.top + rect.height, box.top + box.height);
  if (right <= left || bottom <= top) return null;
  if ((right - left) * (bottom - top) < MIN_ON_VIDEO * rect.width * rect.height) return null;
  const x = Math.min(1, Math.max(0, (left - box.left) / box.width));
  const y = Math.min(1, Math.max(0, (top - box.top) / box.height));
  return {
    x,
    y,
    w: Math.min(1 - x, (right - left) / box.width),
    h: Math.min(1 - y, (bottom - top) / box.height),
  };
}

/** The video the rectangle sits on (the one under its centre) and the rectangle as a region of that video. */
export function regionOnVideo(
  rect: Rect,
  doc: Document = document,
): { video: HTMLVideoElement; region: RegionFrac } | null {
  const win = doc.defaultView ?? window;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const target = findVideoTarget({ point: { fx: cx / win.innerWidth, fy: cy / win.innerHeight } }, doc);
  if (!target) return null;
  const box = target.video.getBoundingClientRect();
  if (cx < box.left || cx > box.right || cy < box.top || cy > box.bottom) return null;
  const region = rectToRegion(rect, box);
  return region ? { video: target.video, region } : null;
}

const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; }
.dim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.45); }
.sel {
  position: absolute;
  display: none;
  border: 2px solid #ffd400;
  box-shadow: 0 0 0 200vmax rgba(0, 0, 0, 0.45);
}
.sel.saved { border-style: dashed; }
.sel.bad { border-color: #ff5a4f; }
.bar {
  position: absolute;
  left: 50%;
  top: 16px;
  transform: translateX(-50%);
  max-width: min(90vw, 640px);
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(20, 20, 20, 0.92);
  color: #fff;
  font: 500 14px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  text-align: center;
  pointer-events: none;
}
.bar.error { background: #c62828; }
.outline { position: absolute; border: 2px solid #ffd400; border-radius: 2px; }
`;

/** A fixed, full-viewport host with a shadow root. Shown in the top layer (popover) where supported, so page z-index
 * and a fullscreen player cannot cover it. */
function createHost(doc: Document, interactive: boolean): { host: HTMLElement; root: ShadowRoot } {
  const host = doc.createElement('div');
  host.setAttribute(REGION_HOST_ATTR, '');
  // Inline styles: the page's CSS can still target the host element (and the UA popover style), so pin what matters.
  host.style.cssText =
    'all:initial;position:fixed;inset:0;margin:0;padding:0;border:0;background:transparent;display:block;' +
    'overflow:hidden;z-index:2147483647;contain:layout style;' +
    (interactive ? 'pointer-events:auto;cursor:crosshair;touch-action:none;user-select:none' : 'pointer-events:none');
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = STYLE;
  root.append(style);
  const usePopover = typeof host.showPopover === 'function';
  if (usePopover) host.popover = 'manual';
  doc.documentElement.append(host);
  if (usePopover) {
    try {
      host.showPopover();
    } catch {
      // Already open or not allowed here: the fixed position and z-index still apply.
    }
  }
  return { host, root };
}

function bar(doc: Document, root: ShadowRoot, key: MessageKey, error = false): HTMLElement {
  const el = doc.createElement('div');
  el.className = error ? 'bar error' : 'bar';
  el.setAttribute('role', 'status');
  el.textContent = t(key);
  root.append(el);
  return el;
}

/** Outline of `rect` (when given) and a notice, removed after `ms`. Returns a function that removes them now. */
function flash(doc: Document, key: MessageKey, rect: Rect | null, error: boolean, ms: number): () => void {
  const { host, root } = createHost(doc, false);
  host.setAttribute('data-kind', rect ? 'outline' : 'notice');
  if (rect) {
    const o = doc.createElement('div');
    o.className = 'outline';
    Object.assign(o.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    root.append(o);
  }
  bar(doc, root, key, error);
  const timer = setTimeout(() => host.remove(), ms);
  return () => {
    clearTimeout(timer);
    host.remove();
  };
}

/** What `accept` makes of a rectangle: a value that ends picking, or the message to show while picking goes on. */
type Verdict<T> = { ok: true; value: T } | { ok: false; key: MessageKey };

interface PickSession<T> {
  /** The accepted value, or null when cancelled. */
  done: Promise<T | null>;
  cancel(): void;
  /** Remove the layer and every listener. Safe to call twice. */
  close(): void;
}

/**
 * The picking layer: dims the page, lets the user drag a rectangle, Enter offers it to `accept`, Esc cancels.
 * `initialFrom` gives the starting selection (a saved region), and is asked again after a resize.
 */
function openPicker<T>(
  doc: Document,
  initialFrom: (() => Rect | null) | null,
  accept: (rect: Rect) => Verdict<T>,
): PickSession<T> {
  const win = doc.defaultView ?? window;
  const { host, root } = createHost(doc, true);
  host.setAttribute('data-kind', 'picker');
  const dim = doc.createElement('div');
  dim.className = 'dim';
  const sel = doc.createElement('div');
  sel.className = 'sel';
  root.append(dim, sel);
  let initial = initialFrom?.() ?? null;
  const hintKey: MessageKey = initial ? 'regionPickHintSaved' : 'regionPickHint';
  const hint = bar(doc, root, hintKey);

  let rect: Rect | null = null;
  let fromSaved = false;
  let drag: { x: number; y: number; id: number; prev: Rect | null; prevSaved: boolean } | null = null;
  let closed = false;
  let finish: (o: T | null) => void = () => {};
  const done = new Promise<T | null>((r) => (finish = r));

  const setHint = (key: MessageKey, error = false) => {
    hint.textContent = t(key);
    hint.className = error ? 'bar error' : 'bar';
  };
  const draw = (bad = false) => {
    if (!rect) {
      sel.style.display = 'none';
      dim.style.display = 'block';
      return;
    }
    dim.style.display = 'none';
    sel.className = `sel${fromSaved ? ' saved' : ''}${bad ? ' bad' : ''}`;
    Object.assign(sel.style, {
      display: 'block',
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
  };
  const setRect = (r: Rect | null, saved: boolean) => {
    rect = r;
    fromSaved = saved;
    draw();
  };
  setRect(initial, !!initial);

  const ours = (e: Event) => e.target === host;
  /** Keep the page from seeing (and acting on) input meant for the layer, e.g. a click that pauses the video. */
  const swallow = (e: Event) => {
    if (!ours(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const fromDrag = (x: number, y: number): Rect => {
    const d = drag!;
    return { left: Math.min(d.x, x), top: Math.min(d.y, y), width: Math.abs(x - d.x), height: Math.abs(y - d.y) };
  };
  const onDown = (e: PointerEvent) => {
    if (!ours(e)) return;
    swallow(e);
    if (e.button !== 0 || drag) return;
    drag = { x: e.clientX, y: e.clientY, id: e.pointerId, prev: rect, prevSaved: fromSaved };
    try {
      host.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer without an active pointer: the window listeners still see the moves.
    }
    setHint(hintKey);
    setRect(fromDrag(e.clientX, e.clientY), false);
  };
  const onMove = (e: PointerEvent) => {
    if (!ours(e)) return;
    swallow(e);
    if (!drag || e.pointerId !== drag.id) return;
    setRect(fromDrag(e.clientX, e.clientY), false);
  };
  const onUp = (e: PointerEvent) => {
    if (!ours(e)) return;
    swallow(e);
    if (!drag || e.pointerId !== drag.id) return;
    const r = fromDrag(e.clientX, e.clientY);
    const d = drag;
    drag = null;
    if (host.hasPointerCapture?.(e.pointerId)) host.releasePointerCapture(e.pointerId);
    if (r.width < MIN_DRAG && r.height < MIN_DRAG) {
      setRect(d.prev, d.prevSaved);
      return;
    }
    setRect(r, false);
    // Tell the user right away if this rectangle would be refused; Enter checks again.
    const verdict = accept(r);
    if (!verdict.ok) {
      setHint(verdict.key, true);
      draw(true);
    }
  };
  const onCancelPointer = (e: PointerEvent) => {
    if (!ours(e) || !drag) return;
    setRect(drag.prev, drag.prevSaved);
    drag = null;
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== 'keydown' || e.repeat) return;
    if (e.key === 'Escape') return session.cancel();
    if (drag) return;
    if (!rect) return setHint('regionPickEmpty', true);
    const verdict = accept(rect);
    if (!verdict.ok) {
      setHint(verdict.key, true);
      draw(true);
      return;
    }
    finish(verdict.value);
  };
  const onResize = () => {
    // Viewport coordinates go stale when the layout changes. A saved region is re-laid on its video; a drawn
    // rectangle is dropped so the user does not accept something that no longer matches the picture.
    drag = null;
    initial = fromSaved ? (initialFrom?.() ?? null) : null;
    setRect(initial, !!initial);
    setHint(hintKey);
  };

  const pointer: [string, EventListener][] = [
    ['pointerdown', onDown as EventListener],
    ['pointermove', onMove as EventListener],
    ['pointerup', onUp as EventListener],
    ['pointercancel', onCancelPointer as EventListener],
    ['mousedown', swallow],
    ['mouseup', swallow],
    ['click', swallow],
    ['dblclick', swallow],
    ['auxclick', swallow],
    ['contextmenu', swallow],
    ['touchstart', swallow],
    ['touchmove', swallow],
  ];
  // Capture phase on the window: the first point an extension can hook after the page has loaded.
  for (const [type, fn] of pointer) win.addEventListener(type, fn, { capture: true, passive: false });
  win.addEventListener('wheel', swallow, { capture: true, passive: false });
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('keyup', onKey, true);
  win.addEventListener('resize', onResize);

  const close = () => {
    if (closed) return;
    closed = true;
    for (const [type, fn] of pointer) win.removeEventListener(type, fn, { capture: true });
    win.removeEventListener('wheel', swallow, { capture: true });
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('keyup', onKey, true);
    win.removeEventListener('resize', onResize);
    host.remove();
  };
  const session: PickSession<T> = {
    done,
    cancel() {
      finish(null);
    },
    close,
  };
  return session;
}

export interface RegionStorage {
  load(): Promise<RegionFrac | undefined>;
  save(region: RegionFrac): Promise<void>;
}

/**
 * Turns region messages into picking sessions, one at a time. The content script feeds it from
 * `runtime.onMessage`; `onDone` hears every finished pick (the entrypoint forwards it to the service worker).
 */
export function createRegionController(
  storage: RegionStorage,
  origin: string,
  onDone: (r: RegionPickResult) => void = () => {},
  doc: Document = document,
) {
  type Hit = NonNullable<ReturnType<typeof regionOnVideo>>;
  let session: PickSession<Hit> | null = null;
  const flashes = new Set<() => void>();
  const showFlash = (key: MessageKey, rect: Rect | null, error = false) => {
    const remove = flash(doc, key, rect, error, FLASH_MS);
    const drop = () => {
      remove();
      flashes.delete(drop);
    };
    flashes.add(drop);
    setTimeout(() => flashes.delete(drop), FLASH_MS);
  };
  const clearFlashes = () => {
    for (const f of [...flashes]) f();
  };

  const pick = async (): Promise<RegionPickResult> => {
    clearFlashes();
    if (!findVideoTarget({ point: { fx: 0.5, fy: 0.5 } }, doc)) {
      showFlash('regionNoVideo', null, true);
      return { ok: false, reason: 'no-video' };
    }
    let saved: RegionFrac | undefined;
    try {
      saved = await storage.load();
    } catch {
      saved = undefined; // a broken saved value must not block picking a new one
    }
    if (session) return { ok: false, reason: 'busy' };
    const initialFrom = saved
      ? () => {
          const target = findVideoTarget({ region: saved }, doc);
          return target ? regionToViewport(target.video.getBoundingClientRect(), saved) : null;
        }
      : null;
    const s = openPicker<Hit>(doc, initialFrom, (rect) => {
      const hit = regionOnVideo(rect, doc);
      return hit ? { ok: true, value: hit } : { ok: false, key: 'regionOutsideVideo' };
    });
    session = s;
    try {
      const hit = await s.done;
      if (!hit) return { ok: false, reason: 'cancelled' };
      try {
        await storage.save(hit.region);
      } catch {
        s.close();
        showFlash('regionSaveFailed', null, true);
        return { ok: false, reason: 'save-failed' };
      }
      s.close();
      showFlash('regionSaved', regionToViewport(hit.video.getBoundingClientRect(), hit.region));
      return { ok: true, region: hit.region, origin: new URL(origin).origin };
    } finally {
      s.close();
      if (session === s) session = null;
    }
  };

  return {
    get picking() {
      return session !== null;
    },
    /** Resolves when the request is done: for `region-pick`, when the user accepts or cancels. */
    async handle(msg: unknown): Promise<RegionPickResult | RegionCancelReply> {
      if (!isRegionMsg(msg)) return { ok: false, reason: 'bad-message' };
      if (msg.type === 'region-cancel') {
        session?.cancel();
        return { ok: true };
      }
      if (session) return { ok: false, reason: 'busy' };
      const result = await pick();
      if (!(result.ok === false && result.reason === 'busy')) onDone(result);
      return result;
    },
    /** Cancel any pick and remove every element and listener. */
    dispose() {
      session?.cancel();
      session?.close();
      clearFlashes();
    },
  };
}
