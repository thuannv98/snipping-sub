import {
  anchorOf,
  CAPTION_FONTS,
  fontOf,
  isHardToRead,
  layoutCaption,
  placeBlock,
  regionInFrame,
  rgba,
  STYLE_BOUNDS,
  videoFrameRect,
  type CaptionLayout,
  type Rect,
  type TextMeasure,
} from './caption-layout';
import { applyCueEdit, findEditedCue, type CueEdit } from './cue-edit';
import { cueIndexAt, prepareCues } from './cue-lookup';
import { fixedPlacer, trackHost, type HostSpot } from './overlay-host';
import { isOverlayMsg, type OverlayReply, type OverlayStyleMsg, type OverlayStyleReply } from './overlay-protocol';
import { DEFAULT_CAPTION_STYLE } from './store';
import type { CaptionFont, CaptionStyle, Cue, RegionFrac } from './types';
import { findVideoTarget } from './video-target';

export { placeOverlay } from './caption-layout';

/**
 * Translation overlay drawn over a video page, following the video clock. Used by `entrypoints/overlay.content/`;
 * no extension API is used here, so the e2e tests can run it on a plain mock page.
 */

export interface OverlayOptions {
  cues: Cue[];
  region: RegionFrac;
  cueLeadSeconds: number;
  /** Position and look of the caption (C-11). Default: DEFAULT_CAPTION_STYLE. */
  style?: CaptionStyle;
}

/** User-facing text of the caption style mode (C-11), from the locale files. Missing keys show the key name. */
export type CaptionStyleLabel =
  | 'captionSample'
  | 'captionPanelTitle'
  | 'captionSize'
  | 'captionFont'
  | 'captionFontSystem'
  | 'captionFontSans'
  | 'captionFontSerif'
  | 'captionFontRounded'
  | 'captionFontMono'
  | 'captionBold'
  | 'captionColor'
  | 'captionOutline'
  | 'captionBackground'
  | 'captionAlign'
  | 'captionAlignLeft'
  | 'captionAlignCenter'
  | 'captionAlignRight'
  | 'captionReset'
  | 'captionDone'
  | 'captionHardToRead';

/** What the overlay does with a line the user edited (B-06). Passed once, at creation. */
export interface OverlayEditHooks {
  /**
   * Called after the user saved a changed line; the overlay already shows it. Resolve false (or reject) when it could
   * not be saved: the overlay then goes back to the old text.
   */
  onEdit?(edit: CueEdit): Promise<boolean> | boolean;
  /** Short help shown under the edit field (user-facing, so it comes from the locale files). */
  editHint?: string;
  /**
   * Called when the user changed the caption style in the style mode (C-11): after a drag, or a change in the panel.
   * null: back to the default. The overlay already shows it.
   */
  onStyle?(style: CaptionStyle | null): void;
  /** Text of the style mode (sample line, panel). */
  styleText?(label: CaptionStyleLabel): string;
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
   * Caption style mode (C-11): a sample line to drag (position) with edges to drag (width), and a small panel for the
   * rest. Separate from editing: while it is on, a click on the line drags, `E` does nothing. Esc or the panel's
   * button leaves it. Returns the new state.
   */
  styleMode(on?: boolean): boolean;
  readonly styling: boolean;
  /** The caption style in use. */
  readonly style: CaptionStyle;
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

/** Attribute on the overlay's host element. */
export const OVERLAY_HOST_ATTR = 'data-hardsub-overlay';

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
 * The host covers the video frame (the picture); the caption box and the style mode's parts are placed inside it in
 * frame pixels, from lib/caption-layout.ts. Colours, font and sizes come from the caption style, set inline.
 */
const STYLE = `
:host { all: initial; }
.box {
  position: absolute;
  box-sizing: border-box;
  margin: 0;
  pointer-events: auto;
  cursor: pointer;
  white-space: pre;
}
.line { position: absolute; display: block; white-space: pre; }
.box.notice { font-style: italic; }
.box.editing {
  cursor: auto;
  height: auto !important;
  width: auto !important;
  padding: 0.2em 0.6em;
  line-height: 1.35;
  text-align: center;
}
.box.styling { cursor: move; outline: 1px dashed rgba(255, 255, 255, 0.9); outline-offset: 2px; touch-action: none; }
.measure { position: absolute; left: 0; top: 0; visibility: hidden; white-space: pre; pointer-events: none; }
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
.guide {
  position: absolute;
  box-sizing: border-box;
  border-left: 2px dashed rgba(255, 255, 255, 0.8);
  border-right: 2px dashed rgba(255, 255, 255, 0.8);
  pointer-events: none;
}
.handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 14px;
  pointer-events: auto;
  cursor: ew-resize;
  touch-action: none;
}
.handle.left { left: -8px; }
.handle.right { right: -8px; }
.panel {
  position: absolute;
  left: 8px;
  top: 8px;
  box-sizing: border-box;
  width: 230px;
  max-height: calc(100% - 16px);
  overflow: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(20, 20, 20, 0.92);
  color: #eee;
  font: 12px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
  pointer-events: auto;
  cursor: auto;
}
.panel h2 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
.panel label { display: flex; align-items: center; gap: 6px; margin: 4px 0; }
.panel label > span { flex: 0 0 72px; }
.panel input[type='range'] { flex: 1; min-width: 0; }
.panel input[type='color'] { width: 28px; height: 20px; padding: 0; border: 0; background: none; }
.panel select { flex: 1; min-width: 0; font: inherit; }
.panel .warn { margin: 6px 0 0; color: #ffcf66; }
.panel .buttons { display: flex; gap: 6px; margin-top: 8px; }
.panel button { flex: 1; font: inherit; padding: 3px 6px; cursor: pointer; }
`;

const FONT_LABELS: Record<CaptionFont, CaptionStyleLabel> = {
  system: 'captionFontSystem',
  sans: 'captionFontSans',
  serif: 'captionFontSerif',
  rounded: 'captionFontRounded',
  mono: 'captionFontMono',
};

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
  /** Caption style (C-11), and whether the style mode is on. */
  let style: CaptionStyle = initial.style ?? { ...DEFAULT_CAPTION_STYLE };
  let styling = false;
  /** The "hard to read" warning was shown once already. */
  let warned = false;
  /** Last layout drawn, in frame pixels, and the frame it was drawn on, in viewport pixels. */
  let laid: { layout: CaptionLayout; frame: Rect } | null = null;
  /** A drag of the style mode: the line (move) or an edge (width). */
  let drag: { kind: 'move' | 'width'; id: number; x0: number; y0: number; box: Rect; moved: boolean } | null = null;
  const label = (k: CaptionStyleLabel) => hooks.styleText?.(k) ?? k;

  const host = doc.createElement('div');
  host.setAttribute(OVERLAY_HOST_ATTR, '');
  // Inline host styles: the page's CSS can still target the host element, so pin what matters. The host covers the
  // video frame; its size is set on every placement.
  host.style.cssText =
    'all:initial;position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;contain:layout style;overflow:visible';
  const root = host.attachShadow({ mode: 'open' });
  const styleEl = doc.createElement('style');
  styleEl.textContent = STYLE;
  const box = doc.createElement('div');
  box.className = 'box';
  // Text is measured in the page with the same font, so measured and drawn widths agree.
  const measureEl = doc.createElement('span');
  measureEl.className = 'measure';
  const guide = doc.createElement('div');
  guide.className = 'guide';
  const handles = (['left', 'right'] as const).map((side) => {
    const h = doc.createElement('div');
    h.className = `handle ${side}`;
    h.dataset.edge = side;
    return h;
  });
  guide.append(...handles);
  guide.hidden = true;
  root.append(styleEl, measureEl, guide, box);
  const moveTo = fixedPlacer(host);

  const measure: TextMeasure = (s, font) => {
    measureEl.style.font = font;
    measureEl.textContent = s;
    return measureEl.getBoundingClientRect().width;
  };

  /** The picture inside the video element, in viewport pixels. */
  const frameRect = (): { frame: Rect; box: Rect } => {
    const v = video.getBoundingClientRect();
    const fit = win.getComputedStyle(video).objectFit || 'contain';
    return { box: v, frame: videoFrameRect(v, video.videoWidth, video.videoHeight, fit) };
  };

  const shownText = () => notice || (styling ? label('captionSample') : text);

  const place = () => {
    if (dead || !(notice || editing || styling || (visible && text))) return;
    const { frame: f, box: v } = frameRect();
    host.style.width = `${f.width}px`;
    host.style.height = `${f.height}px`;
    moveTo(f.left, f.top);
    const frame = { width: f.width, height: f.height };
    const reg = f.width > 0 && f.height > 0 ? regionInFrame(v, f, region) : region;
    if (editing) {
      // The field sizes itself; only its place comes from the style.
      box.style.font = fontOf(style, Math.max(1, style.fontSize * f.height));
      const size = { width: box.offsetWidth, height: box.offsetHeight };
      const at = placeBlock(style, frame, size, reg);
      box.style.left = `${at.left}px`;
      box.style.top = `${at.top}px`;
      return;
    }
    const content = shownText();
    const layout = layoutCaption({ style, frame, text: content, measure, region: reg, scale: notice ? 0.75 : 1 });
    laid = { layout, frame: f };
    drawLayout(layout, content);
    drawGuide(layout, frame);
  };

  /** Put the box and its lines where the layout says. Lines keep the text between them, so the box reads as the text. */
  const drawLayout = (l: CaptionLayout, content: string) => {
    const b = l.box;
    const bs = box.style;
    bs.left = `${b.left}px`;
    bs.top = `${b.top}px`;
    bs.width = `${b.width}px`;
    bs.height = `${b.height}px`;
    bs.font = l.font;
    bs.borderRadius = `${l.radius}px`;
    bs.background = style.backgroundOpacity > 0 ? rgba(style.background, style.backgroundOpacity) : 'transparent';
    bs.color = style.color;
    const stroke = l.outlinePx > 0 ? `${2 * l.outlinePx}px ${style.outlineColor}` : '';
    box.replaceChildren(
      ...l.lines.map((line, i) => {
        const span = doc.createElement('span');
        span.className = 'line';
        const next = l.lines[i + 1];
        span.textContent = line.text + (next ? content.slice(line.end, next.start) : '');
        const ss = span.style;
        ss.left = `${line.x - b.left}px`;
        ss.top = `${line.y - b.top}px`;
        ss.height = ss.lineHeight = `${line.height}px`;
        if (stroke) {
          ss.setProperty('-webkit-text-stroke', stroke);
          ss.setProperty('paint-order', 'stroke fill');
        }
        return span;
      }),
    );
  };

  /** Style mode: dashed edges at the maximum width, which the user drags. */
  const drawGuide = (l: CaptionLayout, frame: { width: number; height: number }) => {
    guide.hidden = !styling || !!notice;
    if (guide.hidden) return;
    const w = Math.min(frame.width, style.maxWidth * frame.width);
    const centre = l.box.left + l.box.width / 2;
    const left = Math.min(Math.max(0, centre - w / 2), Math.max(0, frame.width - w));
    Object.assign(guide.style, {
      left: `${left}px`,
      top: `${l.box.top}px`,
      width: `${w}px`,
      height: `${Math.max(l.box.height, 24)}px`,
    });
  };

  const render = () => {
    const show = !!notice || styling || (visible && (!!text || !!editing));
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
    if (!(notice || styling || (visible && text))) box.replaceChildren();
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
  const fromPanel = (e: Event) => !!panel && styling && e.composedPath().includes(panel.root);
  const onKey = (e: KeyboardEvent) => {
    if (fromPanel(e)) {
      // Keys in the style panel (arrows on a slider, typing in the colour picker) are ours, as in the edit field.
      e.stopImmediatePropagation();
      if (e.key === 'Escape' && !isComposingKey(e)) {
        e.preventDefault();
        pendingKeyUp = e.code;
        setStyling(false);
      }
      return;
    }
    if (styling && e.key === 'Escape' && !isTypingTarget(e)) {
      e.preventDefault();
      e.stopPropagation();
      pendingKeyUp = e.code;
      setStyling(false);
      return;
    }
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
    if (!styling && isEditShortcut(e) && !isTypingTarget(e) && startEdit()) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  /** The key whose keydown closed the editor, until its keyup. */
  let pendingKeyUp: string | null = null;
  /** keyup and keypress from the edit field (and the keyup of the key that closed it), kept from the page. */
  const onEditorKey = (e: KeyboardEvent) => {
    if (fromEditor(e) || fromPanel(e)) e.stopImmediatePropagation();
    else if (e.type === 'keyup' && pendingKeyUp !== null) {
      if (e.code === pendingKeyUp) e.stopImmediatePropagation();
      pendingKeyUp = null;
    }
  };
  /**
   * Clicks on the line: open the editor; in the style mode, drag it instead. Pointer events stop here, so the page
   * does not also act on them.
   */
  const onBoxPointer = (e: Event) => {
    e.stopPropagation();
    if (styling) return void onDrag(e as PointerEvent, 'move');
    if (e.type !== 'click' || editing) return;
    if (notice) setNotice(null);
    else startEdit();
  };
  const onHandlePointer = (e: Event) => {
    e.stopPropagation();
    if (styling) onDrag(e as PointerEvent, 'width');
  };
  /** Drags of the style mode: pointerdown starts one (the pointer is captured), pointermove follows, pointerup saves. */
  const onDrag = (e: PointerEvent, kind: 'move' | 'width') => {
    if (e.type === 'pointerdown') {
      if (e.button !== 0 || !laid) return;
      e.preventDefault();
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      drag = { kind, id: e.pointerId, x0: e.clientX, y0: e.clientY, box: { ...laid.layout.box }, moved: false };
      return;
    }
    if (!drag || e.pointerId !== drag.id || !laid) return;
    // A click that does not move changes nothing (it would turn "next to the region" into a fixed position).
    if (!drag.moved && Math.abs(e.clientX - drag.x0) + Math.abs(e.clientY - drag.y0) >= 2) drag.moved = true;
    if (drag.moved && (e.type === 'pointermove' || e.type === 'pointerup')) {
      const f = laid.frame;
      if (drag.kind === 'move') {
        const b = drag.box;
        const left = Math.min(Math.max(0, b.left + e.clientX - drag.x0), Math.max(0, f.width - b.width));
        const top = Math.min(Math.max(0, b.top + e.clientY - drag.y0), Math.max(0, f.height - b.height));
        const position = anchorOf({ left, top, width: b.width, height: b.height }, f);
        style = { ...style, position: { x: round4(position.x), y: round4(position.y) } };
      } else {
        const centre = f.left + drag.box.left + drag.box.width / 2;
        const { min, max } = STYLE_BOUNDS.maxWidth;
        const w = (2 * Math.abs(e.clientX - centre)) / f.width;
        style = { ...style, maxWidth: round4(Math.min(max, Math.max(min, w))) };
      }
      render();
    }
    if (e.type === 'pointerup' || e.type === 'pointercancel') {
      const { moved } = drag;
      drag = null;
      if (moved) changed();
    }
  };
  const BOX_EVENTS = [
    'pointerdown',
    'pointermove',
    'pointerup',
    'pointercancel',
    'mousedown',
    'mouseup',
    'click',
    'dblclick',
  ] as const;
  for (const type of BOX_EVENTS) box.addEventListener(type, onBoxPointer);
  for (const h of handles) for (const type of BOX_EVENTS) h.addEventListener(type, onHandlePointer);

  /** The style changed by the user: redraw, keep the panel in step, warn once if it got hard to read, report it. */
  const changed = (reset = false) => {
    render();
    panel?.sync();
    if (panel) {
      const bad = isHardToRead(style);
      if (bad && !warned) {
        warned = true;
        panel.warn.hidden = false;
      } else if (!bad) panel.warn.hidden = true;
    }
    hooks.onStyle?.(reset ? null : style);
  };

  /** The style panel, made on first use. */
  let panel: ReturnType<typeof makePanel> | null = null;
  const makePanel = () => {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text) e.textContent = text;
      return e;
    };
    const root = el('div', 'panel');
    root.dataset.panel = '';
    const syncs: Array<() => void> = [];
    const row = (name: CaptionStyleLabel, ...controls: HTMLElement[]) => {
      const l = el('label');
      l.append(el('span', '', label(name)), ...controls);
      root.append(l);
    };
    /** A slider for a numeric field: live while it moves, saved when it is let go. */
    const range = (k: 'fontSize' | 'outline' | 'backgroundOpacity', step: number) => {
      const input = el('input');
      input.type = 'range';
      input.dataset.k = k;
      input.min = String(STYLE_BOUNDS[k].min);
      input.max = String(STYLE_BOUNDS[k].max);
      input.step = String(step);
      input.addEventListener('input', () => {
        style = { ...style, [k]: Number(input.value) };
        render();
      });
      input.addEventListener('change', () => changed());
      syncs.push(() => (input.value = String(style[k])));
      return input;
    };
    const color = (k: 'color' | 'outlineColor' | 'background') => {
      const input = el('input');
      input.type = 'color';
      input.dataset.k = k;
      input.addEventListener('input', () => {
        style = { ...style, [k]: input.value };
        render();
      });
      input.addEventListener('change', () => changed());
      syncs.push(() => (input.value = style[k]));
      return input;
    };
    const select = <K extends 'font' | 'align'>(k: K, options: Array<[CaptionStyle[K], CaptionStyleLabel]>) => {
      const sel = el('select');
      sel.dataset.k = k;
      for (const [value, name] of options) {
        const o = el('option', '', label(name));
        o.value = value;
        sel.append(o);
      }
      sel.addEventListener('change', () => {
        style = { ...style, [k]: sel.value };
        changed();
      });
      syncs.push(() => (sel.value = style[k]));
      return sel;
    };
    root.append(el('h2', '', label('captionPanelTitle')));
    row('captionSize', range('fontSize', 0.0025));
    row(
      'captionFont',
      select(
        'font',
        CAPTION_FONTS.map((f) => [f, FONT_LABELS[f]]),
      ),
    );
    const bold = el('input');
    bold.type = 'checkbox';
    bold.dataset.k = 'bold';
    bold.addEventListener('change', () => {
      style = { ...style, bold: bold.checked };
      changed();
    });
    syncs.push(() => (bold.checked = style.bold));
    row('captionBold', bold);
    row('captionColor', color('color'));
    row('captionOutline', color('outlineColor'), range('outline', 0.01));
    row('captionBackground', color('background'), range('backgroundOpacity', 0.05));
    row(
      'captionAlign',
      select('align', [
        ['left', 'captionAlignLeft'],
        ['center', 'captionAlignCenter'],
        ['right', 'captionAlignRight'],
      ]),
    );
    const warn = el('p', 'warn', label('captionHardToRead'));
    warn.hidden = true;
    warn.setAttribute('role', 'alert');
    const reset = el('button', 'reset', label('captionReset'));
    reset.type = 'button';
    reset.addEventListener('click', () => {
      style = { ...DEFAULT_CAPTION_STYLE };
      changed(true);
    });
    const done = el('button', 'done', label('captionDone'));
    done.type = 'button';
    done.addEventListener('click', () => setStyling(false));
    const buttons = el('div', 'buttons');
    buttons.append(reset, done);
    root.append(warn, buttons);
    // Keep the page from acting on clicks and drags in the panel (a player that pauses on click, say).
    for (const type of BOX_EVENTS) root.addEventListener(type, (e) => e.stopPropagation());
    root.addEventListener('wheel', (e) => e.stopPropagation());
    const sync = () => syncs.forEach((f) => f());
    return { root, warn, sync };
  };

  const setStyling = (on: boolean): boolean => {
    if (dead) return false;
    if (on === styling) return styling;
    if (on) {
      finishEdit(false);
      if (notice) setNotice(null);
      panel ??= makePanel();
      panel.sync();
      panel.warn.hidden = true;
      root.append(panel.root);
    } else {
      drag = null;
      panel?.root.remove();
    }
    styling = on;
    box.classList.toggle('styling', on);
    paint();
    return styling;
  };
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
  // The picture's size becomes known (or changes): the frame inside the element moves.
  video.addEventListener('resize', queuePlace);

  const startEdit = (): boolean => {
    if (dead || editing || styling || !visible || !text || current < 0) return false;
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
    for (const h of handles) for (const type of BOX_EVENTS) h.removeEventListener(type, onHandlePointer);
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
    video.removeEventListener('resize', queuePlace);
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
      // While the user is styling, their live style wins over a stored one coming in.
      if (opts.style && !styling) style = opts.style;
      current = -2;
      update();
      if (opts.region || opts.style) render();
    },
    toggle,
    edit: startEdit,
    get editing() {
      return !!editing;
    },
    styleMode: (on?: boolean) => setStyling(on ?? !styling),
    get styling() {
      return styling;
    },
    get style() {
      return style;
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
      if (msg.style) opts.style = msg.style;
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
    /**
     * Caption style mode (C-11). Without an overlay (nothing translated shown yet), one with no cues is made on the
     * video under the region, or the most likely video, just to show the sample line.
     */
    styleMode(msg: OverlayStyleMsg): OverlayStyleReply {
      if (!overlay?.video.isConnected) {
        if (msg.on === false) return { ok: true, on: false };
        remove();
        const region = msg.region ?? DEFAULT_REGION;
        const target = findVideoTarget({ region }, doc);
        if (!target) return { ok: false, reason: 'no-video' };
        overlay = createOverlay(target.video, { cues: [], region, cueLeadSeconds: 0, style: msg.style }, hooks);
      } else if (!overlay.styling) overlay.update({ style: msg.style });
      return { ok: true, on: overlay.styleMode(msg.on) };
    },
    dispose: remove,
  };
}

/** Where the subtitles usually are, to find the video when no region was picked yet. */
const DEFAULT_REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.15 };

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}
