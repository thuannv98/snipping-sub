import { applyCueEdit, findEditedCue, type CueEdit } from './cue-edit';
import { cueIndexAt, prepareCues } from './cue-lookup';
import { fixedPlacer, trackHost, type HostSpot } from './overlay-host';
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

/** What the overlay does with a line the user edited (B-06). Passed once, at creation. */
export interface OverlayEditHooks {
  /**
   * Called after the user saved a changed line; the overlay already shows it. Resolve false (or reject) when it could
   * not be saved: the overlay then goes back to the old text.
   */
  onEdit?(edit: CueEdit): Promise<boolean> | boolean;
  /** Short help shown under the edit field (user-facing, so it comes from the locale files). */
  editHint?: string;
}

export interface Overlay {
  readonly video: HTMLVideoElement;
  /** Replace any of the options in place (e.g. the translated cue list) and redraw. */
  update(opts: Partial<OverlayOptions>): void;
  /** Show or hide; returns the new visibility. Also bound to the keyboard shortcut (see `isToggleShortcut`). */
  toggle(visible?: boolean): boolean;
  /**
   * Turns the line on screen into an edit field and pauses the video (B-06). Enter saves, Esc cancels; then the video
   * plays again if it was playing. Returns false when no line is showing. Also bound to `E` (see `isEditShortcut`)
   * and to a click on the line.
   */
  edit(): boolean;
  /** True while the edit field is open. */
  readonly editing: boolean;
  /**
   * Where the overlay lives (B-08, lib/overlay-host.ts): on the page, or inside the fullscreen element that holds the
   * video. 'fullscreen-video' means the video element itself is fullscreen, where nothing can be drawn over it.
   */
  readonly spot: HostSpot;
  /** The cue list drawn, sorted, with the user's edits (read by the dubbing driver, B-11). A new array on change. */
  readonly cues: readonly Cue[];
  readonly cueLeadSeconds: number;
  /**
   * Show a short message in place of the line (B-11: dubbing on or off, no voice, blocked by Chrome), even while the
   * translation is hidden. Gone after `ms` (0: until replaced or cleared with null) or on a click.
   */
  notice(text: string | null, ms?: number): void;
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

/** Edit shortcut: E alone. Matched by physical key, so it works whatever the keyboard layout or input method. */
export function isEditShortcut(e: KeyboardEvent): boolean {
  return e.code === 'KeyE' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat && !isComposingKey(e);
}

/** A key that belongs to an input method composition (Vietnamese Telex/VNI, Chinese pinyin...), not to us. */
export function isComposingKey(e: KeyboardEvent): boolean {
  // 229: what Chrome reports for keys an input method takes, sometimes without isComposing set.
  return e.isComposing || e.keyCode === 229;
}

const NOT_TYPING_INPUTS = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/**
 * True when the key goes to a field the user types in (input, textarea, select, contenteditable), anywhere on the
 * event's path, open shadow roots included. Shortcuts must then leave the key alone.
 */
export function isTypingTarget(e: Event): boolean {
  for (const node of e.composedPath()) {
    const el = node as Partial<HTMLElement> & { tagName?: string; type?: string };
    if (typeof el.tagName !== 'string') continue;
    if (el.isContentEditable) return true;
    const tag = el.tagName.toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT' && !NOT_TYPING_INPUTS.has(String(el.type).toLowerCase())) return true;
  }
  return false;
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
  pointer-events: auto;
  cursor: pointer;
}
.box.editing { cursor: auto; }
.box.notice { font-style: italic; font-size: 0.75em !important; }
.edit {
  box-sizing: border-box;
  display: block;
  width: 100%;
  margin: 0;
  padding: 0.1em 0.3em;
  border: 1px solid rgba(255, 255, 255, 0.7);
  border-radius: 0.2em;
  background: rgba(0, 0, 0, 0.5);
  color: #fff;
  font: inherit;
  text-align: center;
  outline: none;
}
.hint { display: block; margin-top: 0.2em; font-size: 0.55em; opacity: 0.8; }
`;

export function createOverlay(video: HTMLVideoElement, initial: OverlayOptions, hooks: OverlayEditHooks = {}): Overlay {
  const doc = video.ownerDocument;
  const win = doc.defaultView ?? window;
  let cues = prepareCues(initial.cues);
  let region = initial.region;
  let lead = initial.cueLeadSeconds;
  let visible = true;
  let dead = false;
  let current = -2; // index of the cue last looked up; -2 forces a lookup
  let text = '';
  /** Message shown in place of the line (`notice`), or ''. */
  let notice = '';
  let noticeTimer = 0;
  /** The open edit: the cue as it was, and whether the video was playing before we paused it. */
  let editing: { cue: Cue; wasPlaying: boolean; input: HTMLInputElement } | null = null;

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
  const moveTo = fixedPlacer(host);

  const place = () => {
    if (dead || !(notice || editing || (visible && text))) return;
    const v = video.getBoundingClientRect();
    const fontPx = Math.round(Math.min(32, Math.max(14, v.height * 0.045)));
    box.style.fontSize = `${fontPx}px`;
    box.style.maxWidth = `${Math.max(100, Math.floor(v.width * 0.9))}px`;
    const size = { width: box.offsetWidth, height: box.offsetHeight };
    const p = placeOverlay(v, regionToViewport(v, region), size);
    moveTo(p.left, p.top);
  };

  const render = () => {
    const show = !!notice || (visible && (!!text || !!editing));
    host.style.display = show ? 'block' : 'none';
    if (show) place();
  };

  /** Read the clock and touch the DOM only when the cue changes. */
  const update = () => {
    if (editing) return; // the edit field stays put until Enter or Esc
    const i = cueIndexAt(cues, video.currentTime + lead);
    if (i === current) return;
    current = i;
    const next = i >= 0 ? (cues[i]!.text ?? '') : '';
    if (next === text) return;
    text = next;
    paint();
  };

  /** Put the notice or the line into the box (not while the edit field is in it). */
  const paint = () => {
    if (editing) return;
    box.classList.toggle('notice', !!notice);
    box.textContent = notice || text;
    render();
  };

  const setNotice = (message: string | null, ms = 3000) => {
    if (dead) return;
    if (noticeTimer) win.clearTimeout(noticeTimer);
    noticeTimer = 0;
    notice = message ?? '';
    if (notice && ms > 0) noticeTimer = win.setTimeout(() => setNotice(null), ms);
    paint();
  };

  // Frame loop: one read per presented frame, or per animation frame where requestVideoFrameCallback is missing.
  // While paused no frame is presented, so the text stays as it is.
  const rvfc = 'requestVideoFrameCallback' in video;
  let handle = 0;
  const onFrame = () => {
    if (dead) return;
    // Catches what no fullscreen event announces: a page script that rebuilt the player and dropped our element.
    tracker.sync();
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
  const fromEditor = (e: Event) => !!editing && e.composedPath().includes(editing.input);
  const onKey = (e: KeyboardEvent) => {
    if (fromEditor(e)) {
      // Keys typed in the edit field are ours: keep page shortcuts (space, arrows, F...) from acting on them. The
      // default action (typing) still happens. Enter and Esc that end an input method composition are left alone.
      e.stopImmediatePropagation();
      if (isComposingKey(e)) return;
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        // Its keyup comes after the field is gone: keep that from the page too.
        pendingKeyUp = e.code;
        finishEdit(e.key === 'Enter');
      }
      return;
    }
    if (isToggleShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      toggle();
      return;
    }
    if (isEditShortcut(e) && !isTypingTarget(e) && startEdit()) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  /** The key whose keydown closed the editor, until its keyup. */
  let pendingKeyUp: string | null = null;
  /** keyup and keypress from the edit field (and the keyup of the key that closed it), kept from the page. */
  const onEditorKey = (e: KeyboardEvent) => {
    if (fromEditor(e)) e.stopImmediatePropagation();
    else if (e.type === 'keyup' && pendingKeyUp !== null) {
      if (e.code === pendingKeyUp) e.stopImmediatePropagation();
      pendingKeyUp = null;
    }
  };
  /** Clicks on the line: open the editor. Pointer events stop here, so the page does not also act on them. */
  const onBoxPointer = (e: Event) => {
    e.stopPropagation();
    if (e.type !== 'click' || editing) return;
    if (notice) setNotice(null);
    else startEdit();
  };
  const BOX_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick'] as const;
  for (const type of BOX_EVENTS) box.addEventListener(type, onBoxPointer);
  const resizeObs = new ResizeObserver(queuePlace);
  resizeObs.observe(video);
  win.addEventListener('resize', queuePlace);
  doc.addEventListener('scroll', queuePlace, { capture: true, passive: true });
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('keyup', onEditorKey, true);
  win.addEventListener('keypress', onEditorKey, true);
  // A seek while paused may not present a frame right away; read the clock on these too.
  video.addEventListener('seeked', update);
  video.addEventListener('seeking', update);

  const startEdit = (): boolean => {
    if (dead || editing || !visible || !text || current < 0) return false;
    if (notice) setNotice(null);
    const cue = cues[current]!;
    const wasPlaying = !video.paused && !video.ended;
    const width = box.offsetWidth;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'edit';
    input.value = cue.text ?? '';
    input.spellcheck = false;
    input.autocomplete = 'off';
    if (hooks.editHint) input.setAttribute('aria-label', hooks.editHint);
    const v = video.getBoundingClientRect();
    input.style.width = `${Math.round(Math.min(Math.max(100, v.width * 0.9), Math.max(width + 40, v.width * 0.6)))}px`;
    const parts: Node[] = [input];
    if (hooks.editHint) {
      const hint = doc.createElement('span');
      hint.className = 'hint';
      hint.textContent = hooks.editHint;
      parts.push(hint);
    }
    editing = { cue, wasPlaying, input };
    if (wasPlaying) video.pause();
    box.classList.add('editing');
    box.replaceChildren(...parts);
    render();
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
    return true;
  };

  /**
   * The overlay moved into or out of a fullscreen element (B-08). Moving the node blurs the edit field: where it can
   * still be seen, give the focus and the caret back so the user keeps typing; where it cannot (the video element
   * itself is fullscreen, or another element is), close it without saving, or keys would go to an invisible field.
   */
  const onMoved = (spot: HostSpot) => {
    if (editing) {
      if (spot === 'page' || spot === 'fullscreen') {
        const { input } = editing;
        const { selectionStart, selectionEnd, selectionDirection } = input;
        input.focus({ preventScroll: true });
        if (selectionStart !== null && selectionEnd !== null)
          input.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
      } else finishEdit(false);
    }
    if (spot === 'fullscreen-video')
      console.info('overlay: the video element itself is fullscreen, so the translation cannot be shown over it');
    render();
  };

  /** Closes the editor; with `save`, keeps a changed, non-empty line. `resume` plays the video again if we paused it. */
  const finishEdit = (save: boolean, resume = true) => {
    if (!editing) return;
    const { cue, wasPlaying, input } = editing;
    const value = input.value.trim();
    editing = null;
    box.classList.remove('editing');
    box.replaceChildren();
    // An empty line would hide the cue for good (nothing left to click), so it counts as a cancel.
    if (save && value && value !== cue.text) {
      const edit: CueEdit = { start: cue.start, end: cue.end, source: cue.source, text: value };
      const next = applyCueEdit(cues, edit);
      if (next) {
        cues = next;
        const undo = () => {
          const i = findEditedCue(cues, edit);
          if (dead || i < 0 || cues[i]!.text !== value) return;
          cues = cues.slice();
          cues[i] = cue;
          current = -2;
          update();
        };
        Promise.resolve()
          .then(() => hooks.onEdit?.(edit) ?? true)
          .then((ok) => ok || undo(), undo);
      }
    }
    // Draw the line again from the (possibly edited) list.
    text = '';
    current = -2;
    update();
    paint();
    if (resume && wasPlaying && video.paused) void video.play().catch(() => {});
  };

  const toggle = (want?: boolean) => {
    if (dead) return false;
    finishEdit(false);
    visible = want ?? !visible;
    render();
    return visible;
  };

  const destroy = () => {
    if (dead) return;
    finishEdit(false, false);
    if (noticeTimer) win.clearTimeout(noticeTimer);
    dead = true;
    for (const type of BOX_EVENTS) box.removeEventListener(type, onBoxPointer);
    if (rvfc) (video as any).cancelVideoFrameCallback?.(handle);
    else win.cancelAnimationFrame(handle);
    if (placeQueued) win.cancelAnimationFrame(placeQueued);
    resizeObs.disconnect();
    win.removeEventListener('resize', queuePlace);
    doc.removeEventListener('scroll', queuePlace, { capture: true });
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('keyup', onEditorKey, true);
    win.removeEventListener('keypress', onEditorKey, true);
    video.removeEventListener('seeked', update);
    video.removeEventListener('seeking', update);
    tracker.destroy();
  };

  // Attach last: a move calls onMoved, which uses everything above.
  const tracker = trackHost(video, host, onMoved);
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
    edit: startEdit,
    get editing() {
      return !!editing;
    },
    get spot() {
      return tracker.spot;
    },
    get cues() {
      return cues;
    },
    get cueLeadSeconds() {
      return lead;
    },
    notice: setNotice,
    destroy,
  };
}

/**
 * Turns overlay messages into overlay actions. One overlay at a time; a new `overlay-cues` updates it in place.
 * The content script entrypoint feeds it from `runtime.onMessage`; the e2e tests call `handle` directly.
 */
export function createOverlayController(doc: Document = document, hooks: OverlayEditHooks = {}) {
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
      overlay = createOverlay(target.video, opts, hooks);
      return { ok: true };
    },
    dispose: remove,
  };
}
