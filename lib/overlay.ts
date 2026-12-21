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
import { cuesAt, prepareCues } from './cue-lookup';
import { fixedPlacer, trackHost, type HostSpot } from './overlay-host';
import {
  isOverlayMsg,
  type OverlayReply,
  type OverlayStyleMsg,
  type OverlayStyleReply,
  type OverlayToggleReply,
} from './overlay-protocol';
import { DEFAULT_CAPTION_STYLE } from './store';
import type { CaptionFont, CaptionStyle, Cue, RegionFrac } from './types';
import { findVideoTarget, isVideoShown } from './video-target';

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
  | 'captionOutlineColor'
  | 'captionOutlineWidth'
  | 'captionBackground'
  | 'captionBackgroundColor'
  | 'captionBackgroundOpacity'
  | 'captionAlign'
  | 'captionAlignLeft'
  | 'captionAlignCenter'
  | 'captionAlignRight'
  | 'captionReset'
  | 'captionDone'
  | 'captionHardToRead';

/**
 * Where an edit belongs: the page and the episode of the cues drawn when the edit field opened. Captured at that
 * moment (see `OverlayEditHooks.editScope`), so an edit saved later, while the page is already on another video, still
 * goes to the episode its line came from.
 */
export interface EditScope {
  url: string;
  episodeKey?: string;
}

/** What the overlay does with a line the user edited (B-06). Passed once, at creation. */
export interface OverlayEditHooks {
  /**
   * Called after the user saved a changed line; the overlay already shows it. Resolve false (or reject) when it could
   * not be saved: the overlay then goes back to the old text. `scope` is what `editScope` returned when the edit field
   * opened (undefined without that hook).
   */
  onEdit?(edit: CueEdit, scope?: EditScope): Promise<boolean> | boolean;
  /** Where the line about to be edited belongs, asked when the edit field opens and handed back to `onEdit`. */
  editScope?(): EditScope;
  /** Short help shown under the edit field (user-facing, so it comes from the locale files). */
  editHint?: string;
  /**
   * Called when the user changed the caption style in the style mode (C-11): after a drag, or a change in the panel.
   * null: back to the default. The overlay already shows it.
   */
  onStyle?(style: CaptionStyle | null): void;
  /** Text of the style mode (sample line, panel). */
  styleText?(label: CaptionStyleLabel): string;
  /**
   * The page started (true) or stopped (false) being scanned (see `SCAN_MARK_ATTR`). Called right after the overlay
   * hid or showed itself, so the dubbing can stop in the same task.
   */
  onScanning?(scanning: boolean): void;
}

export interface Overlay {
  readonly video: HTMLVideoElement;
  /** Replace any of the options in place (e.g. the translated cue list) and redraw. */
  update(opts: Partial<OverlayOptions>): void;
  /**
   * Show or hide; returns the new visibility. Bound to the `toggle-overlay` command (lib/commands.ts), which Chrome
   * owns: the page itself listens to no toggle key, so one press toggles once whatever the user binds.
   */
  toggle(visible?: boolean): boolean;
  /**
   * Turns the line on screen into an edit field and pauses the video (B-06). Enter saves, Esc cancels; then the video
   * plays again if it was playing. Returns false when no line is showing. Only Esc throws the typed text away: every
   * other way the field closes (Tab, focus leaving the field, style mode, hide, the overlay leaving the video or being
   * removed, a scan starting, the video element itself going fullscreen) saves it as Enter would. Also bound to `E` (see `isEditShortcut`)
   * and to a click on the line.
   *
   * When cues overlap (imported files), several lines are stacked in the box, earliest start on top: `line` picks one
   * of them (0, the top one, by default; past the last, the last). `E` edits the top line; a click edits the line
   * clicked.
   */
  edit(line?: number): boolean;
  /** True while the edit field is open. */
  readonly editing: boolean;
  /**
   * Closes an open edit field keeping what was typed, as Enter would (the edit is sent to `onEdit`), without playing
   * the video again. Returns the edit sent, or null when nothing was open or changed. The controller calls it before
   * it rebuilds the overlay on another video, so a line being typed is not thrown away.
   */
  commitEdit(): CueEdit | null;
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
  /**
   * The cue list drawn, sorted by start, with the user's edits (read by the dubbing driver, B-11). A new array on
   * change. Overlapping cues are all shown, stacked.
   */
  readonly cues: readonly Cue[];
  readonly cueLeadSeconds: number;
  /**
   * True while a video of the page carries the scan marker (`SCAN_MARK_ATTR`): a scan or rescan is recording the tab.
   * Nothing is drawn then (line, notice, edit field, style mode), so OCR does not read the overlay; it all comes back
   * when the marker goes.
   */
  readonly scanning: boolean;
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

/**
 * Attribute `pageScan` (lib/page-scan.ts) puts on the video it fast-forwards, from the start of the scan until the
 * video is put back (end, stop, or the page moving to another video). The tab capture records everything drawn on
 * the page meanwhile, so the overlay stays out of the picture while any video carries it. Must match page-scan.ts.
 */
export const SCAN_MARK_ATTR = 'data-hardsub-scan';

/** True when a video of `doc` is being scanned. */
export function pageIsScanning(doc: Document): boolean {
  return !!doc.querySelector(`video[${SCAN_MARK_ATTR}]`);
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

/** Tests only (unit tests, whose events are all synthetic): accept events not made by the user. */
let acceptSynthetic = false;

/**
 * Unit tests only: make the overlay act on synthetic events (`dispatchEvent`), which it otherwise ignores. Module
 * scope in the content script's isolated world: no page script can call it.
 */
export function acceptSyntheticEventsForTests(on = true): void {
  acceptSynthetic = on;
}

/**
 * An event the user made (a real key, click or drag), not one a page script dispatched. Whatever writes (an edit
 * saved, a style changed) or opens the editor checks it, so a page cannot drive the overlay to store text for it.
 */
function trusted(e: Event): boolean {
  return e.isTrusted || acceptSynthetic;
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
  /** Each cue's index in the list as sent (the stored episode's order), for edits (see `CueEdit.index`). */
  let stored = storedIndex(initial.cues);
  let region = initial.region;
  let lead = initial.cueLeadSeconds;
  let visible = true;
  let dead = false;
  /** The cues last looked up, as a key; FORCE forces a lookup. */
  let current = FORCE;
  /** The text shown: the lines on screen joined by newlines, and where each one is in it. */
  let text = '';
  let segs: Seg[] = [];
  /** Message shown in place of the line (`notice`), or ''. */
  let notice = '';
  let noticeTimer = 0;
  /**
   * The open edit: the cue as it was (an object of `cues`), its stored index (see `CueEdit.index`), and whether the
   * video was playing before we paused it. New cues coming in while it is open point `cue` and `index` at the same
   * line of the new list (see `update`), so the edit still names its line when Enter is pressed.
   */
  let editing: {
    cue: Cue;
    index: number | undefined;
    wasPlaying: boolean;
    input: HTMLInputElement;
    scope: EditScope | undefined;
  } | null = null;
  /** Caption style (C-11), and whether the style mode is on. */
  let style: CaptionStyle = initial.style ?? { ...DEFAULT_CAPTION_STYLE };
  let styling = false;
  /** A video of the page is being scanned: draw nothing (see `Overlay.scanning`). */
  let scanning = pageIsScanning(doc);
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
  // Open, on purpose: the built-extension journeys (tests/e2e/extension-*.spec.ts) read the line through
  // `host.shadowRoot` from the page, and a closed root cannot be reached there. What a page could do with the open
  // root is limited by the `isTrusted` checks on every handler that writes; the text itself is on screen anyway.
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
    // Pointer-only (the width is a drag); hidden from screen readers, which have no use for it.
    h.setAttribute('aria-hidden', 'true');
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
    if (dead || scanning || !(notice || editing || styling || (visible && text))) return;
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
    drawLayout(layout, content, content === text && !notice && !styling ? segs : []);
    drawGuide(layout, frame);
  };

  /**
   * Put the box and its lines where the layout says. Lines keep the text between them, so the box reads as the text.
   * Each line drawn from a cue's text is tagged with that cue's place in `segs` (`data-seg`), so a click edits it.
   */
  const drawLayout = (l: CaptionLayout, content: string, parts: readonly Seg[]) => {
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
        const seg = parts.findIndex((p) => line.start >= p.start && line.start <= p.end);
        if (seg >= 0) span.dataset.seg = String(seg);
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
    const show = !scanning && (!!notice || styling || (visible && (!!text || !!editing)));
    host.style.display = show ? 'block' : 'none';
    if (show) place();
  };

  /** Read the clock and touch the DOM only when the cues on screen change. */
  const update = () => {
    if (editing) return; // the edit field stays put until it closes
    const on = cuesAt(cues, video.currentTime + lead);
    const key = on.join(',');
    if (key === current) return;
    current = key;
    // Overlapping cues (imported files) are stacked, earliest start on top; cues without a translation show nothing.
    let next = '';
    const parts: Seg[] = [];
    for (const i of on) {
      const s = cues[i]!.text ?? '';
      if (!s) continue;
      if (next) next += '\n';
      parts.push({ at: i, start: next.length, end: next.length + s.length });
      next += s;
    }
    segs = parts;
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
  /**
   * A key event from the edit field or the style panel. The shadow root is closed, so a listener on the window sees
   * the path stop at the host (or at a page shadow host above it, in a fullscreen player), not at the node inside:
   * what has the focus in the shadow root says where the key went.
   */
  const focusedIn = (e: Event, el: Element) => e.composedPath().includes(host) && el.contains(root.activeElement);
  const fromEditor = (e: Event) => !!editing && focusedIn(e, editing.input);
  const fromPanel = (e: Event) => !!panel && styling && focusedIn(e, panel.root);
  const onKey = (e: KeyboardEvent) => {
    // Keys made up by page scripts open, save and close nothing.
    if (!trusted(e)) return;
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
      // Tab (either way) saves like Enter: focus leaving the field saves it anyway (see `onEditFocusOut`), and doing it
      // here keeps the focus from landing on whatever the page has next.
      if (e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        // Its keyup comes after the field is gone: keep that from the page too.
        pendingKeyUp = e.code;
        finishEdit(e.key !== 'Escape');
      }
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
    if (!trusted(e)) return;
    if (styling) return void onDrag(e as PointerEvent, 'move');
    // A press on the editor around the field (its hint, its padding) keeps the focus in the field, so it does not
    // count as focus leaving it (which saves and closes, see `onEditFocusOut`).
    if (editing && e.type === 'mousedown' && !e.composedPath().includes(editing.input)) e.preventDefault();
    if (e.type !== 'click' || editing) return;
    if (notice) setNotice(null);
    else startEdit(segAt(e));
  };
  /** The stacked line an event hit (`data-seg` of a line span), or 0 (the top one) off the lines. */
  const segAt = (e: Event): number => {
    for (const node of e.composedPath()) {
      const seg = (node as Partial<HTMLElement>).dataset?.seg;
      if (seg !== undefined) return Number(seg) || 0;
      if (node === box) break;
    }
    return 0;
  };
  const onHandlePointer = (e: Event) => {
    e.stopPropagation();
    if (styling && trusted(e)) onDrag(e as PointerEvent, 'width');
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
  /** What had the focus when the style panel opened, to give it back when it closes. */
  let focusBack: HTMLElement | null = null;
  const makePanel = () => {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text) e.textContent = text;
      return e;
    };
    /** A listener for what the user does in the panel: events made by page scripts change nothing (see `trusted`). */
    const onUser = (target: EventTarget, type: string, fn: () => void) =>
      target.addEventListener(type, (e) => {
        if (trusted(e)) fn();
      });
    const root = el('div', 'panel');
    root.dataset.panel = '';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', label('captionPanelTitle'));
    const syncs: Array<() => void> = [];
    const row = (name: CaptionStyleLabel, ...controls: HTMLElement[]) => {
      const l = el('label');
      l.append(el('span', '', label(name)), ...controls);
      root.append(l);
    };
    /**
     * A slider for a numeric field: live while it moves, saved when it is let go. `name`: its own accessible name, for
     * a slider that shares its row (its label names the row's first control).
     */
    const range = (k: 'fontSize' | 'outline' | 'backgroundOpacity', step: number, name?: CaptionStyleLabel) => {
      const input = el('input');
      input.type = 'range';
      if (name) input.setAttribute('aria-label', label(name));
      input.dataset.k = k;
      input.min = String(STYLE_BOUNDS[k].min);
      input.max = String(STYLE_BOUNDS[k].max);
      input.step = String(step);
      onUser(input, 'input', () => {
        style = { ...style, [k]: Number(input.value) };
        render();
      });
      onUser(input, 'change', () => changed());
      syncs.push(() => (input.value = String(style[k])));
      return input;
    };
    const color = (k: 'color' | 'outlineColor' | 'background', name?: CaptionStyleLabel) => {
      const input = el('input');
      input.type = 'color';
      if (name) input.setAttribute('aria-label', label(name));
      input.dataset.k = k;
      onUser(input, 'input', () => {
        style = { ...style, [k]: input.value };
        render();
      });
      onUser(input, 'change', () => changed());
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
      onUser(sel, 'change', () => {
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
    onUser(bold, 'change', () => {
      style = { ...style, bold: bold.checked };
      changed();
    });
    syncs.push(() => (bold.checked = style.bold));
    row('captionBold', bold);
    row('captionColor', color('color'));
    row('captionOutline', color('outlineColor', 'captionOutlineColor'), range('outline', 0.01, 'captionOutlineWidth'));
    row(
      'captionBackground',
      color('background', 'captionBackgroundColor'),
      range('backgroundOpacity', 0.05, 'captionBackgroundOpacity'),
    );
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
    onUser(reset, 'click', () => {
      style = { ...DEFAULT_CAPTION_STYLE };
      changed(true);
    });
    const done = el('button', 'done', label('captionDone'));
    done.type = 'button';
    onUser(done, 'click', () => setStyling(false));
    const buttons = el('div', 'buttons');
    buttons.append(reset, done);
    root.append(warn, buttons);
    // Keep the page from acting on clicks and drags in the panel (a player that pauses on click, say).
    for (const type of BOX_EVENTS) root.addEventListener(type, (e) => e.stopPropagation());
    root.addEventListener('wheel', (e) => e.stopPropagation());
    const sync = () => syncs.forEach((f) => f());
    const first = root.querySelector('input, select, button') as HTMLElement;
    return { root, warn, sync, first };
  };

  const setStyling = (on: boolean): boolean => {
    if (dead) return false;
    if (on === styling) return styling;
    if (on) {
      finishEdit(true);
      if (notice) setNotice(null);
      panel ??= makePanel();
      panel.sync();
      panel.warn.hidden = true;
      root.append(panel.root);
      // Keyboard users land in the panel; Esc or Done gives the focus back where it was.
      focusBack = deepActive(doc);
      panel.first.focus({ preventScroll: true });
    } else {
      drag = null;
      const hadFocus = !!panel && panel.root.contains(root.activeElement);
      panel?.root.remove();
      const back = focusBack;
      focusBack = null;
      if (hadFocus && back?.isConnected) back.focus({ preventScroll: true });
    }
    styling = on;
    box.classList.toggle('styling', on);
    paint();
    return styling;
  };
  /**
   * Scan marker watch. The observer reacts in the microtask after `pageScan` marks the video, before the page paints
   * again, so the first frames the capture records are already clean. A marked video that leaves the page changes no
   * attribute the observer sees, so while scanning a slow timer checks too.
   */
  let scanTimer = 0;
  const checkScan = () => {
    if (dead) return;
    const now = pageIsScanning(doc);
    if (now === scanning) return;
    scanning = now;
    if (scanTimer) win.clearInterval(scanTimer);
    scanTimer = scanning ? win.setInterval(checkScan, SCAN_RECHECK_MS) : 0;
    if (scanning) drag = null;
    // A scan starting hides everything for its whole length (and a rescan replaces the cues): the line being typed is
    // saved now, as Enter would, into the episode it came from. The scan drives the video, so it is not played again.
    if (scanning) finishEdit(true, false);
    render();
    hooks.onScanning?.(scanning);
  };
  const scanObs = new MutationObserver(checkScan);
  scanObs.observe(doc.documentElement, { subtree: true, attributes: true, attributeFilter: [SCAN_MARK_ATTR] });
  if (scanning) scanTimer = win.setInterval(checkScan, SCAN_RECHECK_MS);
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

  const startEdit = (line = 0): boolean => {
    if (dead || scanning || editing || styling || !visible || !text || !segs.length) return false;
    if (notice) setNotice(null);
    const seg = segs[Math.min(Math.max(0, Math.trunc(line) || 0), segs.length - 1)]!;
    const cue = cues[seg.at]!;
    const wasPlaying = !video.paused && !video.ended;
    const width = box.offsetWidth;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'edit';
    input.value = cue.text ?? '';
    input.spellcheck = false;
    input.autocomplete = 'off';
    if (hooks.editHint) input.setAttribute('aria-label', hooks.editHint);
    input.addEventListener('focusout', onEditFocusOut);
    const v = video.getBoundingClientRect();
    input.style.width = `${Math.round(Math.min(Math.max(100, v.width * 0.9), Math.max(width + 40, v.width * 0.6)))}px`;
    const parts: Node[] = [input];
    if (hooks.editHint) {
      const hint = doc.createElement('span');
      hint.className = 'hint';
      hint.textContent = hooks.editHint;
      parts.push(hint);
    }
    editing = { cue, index: stored.get(cue), wasPlaying, input, scope: hooks.editScope?.() };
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
   * Focus left the edit field (a click elsewhere on the page, the page taking the focus): save and close it, as Enter
   * would, so the field never stays open with the video paused while keys go to the page. Checked a task later, once
   * the focus has settled: the field still focused then means it was not really left (the window lost the focus, to
   * another app or tab, and gets it back with the field focused; or the overlay moved and `onMoved` focused it again).
   */
  const onEditFocusOut = (e: FocusEvent) => {
    const input = e.currentTarget;
    win.setTimeout(() => {
      if (!editing || editing.input !== input || root.activeElement === input) return;
      finishEdit(true);
    }, 0);
  };

  /**
   * The overlay moved into or out of a fullscreen element (B-08). Moving the node blurs the edit field: where it can
   * still be seen, give the focus and the caret back so the user keeps typing; where it cannot (the video element
   * itself is fullscreen, or another element is), close it, saving what was typed, or keys would go to an invisible
   * field.
   */
  const onMoved = (spot: HostSpot) => {
    if (editing) {
      if (spot === 'page' || spot === 'fullscreen') {
        const { input } = editing;
        const { selectionStart, selectionEnd, selectionDirection } = input;
        input.focus({ preventScroll: true });
        if (selectionStart !== null && selectionEnd !== null)
          input.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
      } else finishEdit(true);
    }
    if (spot === 'fullscreen-video')
      console.info('overlay: the video element itself is fullscreen, so the translation cannot be shown over it');
    render();
  };

  /**
   * Closes the editor; with `save`, keeps a changed, non-empty line and returns the edit sent. `resume` plays the
   * video again if we paused it.
   */
  const finishEdit = (save: boolean, resume = true): CueEdit | null => {
    if (!editing) return null;
    const { cue, index, wasPlaying, input, scope } = editing;
    const value = input.value.trim();
    editing = null;
    box.classList.remove('editing');
    box.replaceChildren();
    let sent: CueEdit | null = null;
    // An empty line would hide the cue for good (nothing left to click), so it counts as a cancel.
    if (save && value && value !== cue.text) {
      // The cue is found by identity: two cues may share start, end and source (an imported file). `update` keeps the
      // identity across new cue lists; should it still be gone, the search by times and source finds the line.
      let p = cues.indexOf(cue);
      if (p < 0) p = findEditedCue(cues, cue);
      const was = p >= 0 ? cues[p]! : cue;
      const k = (p >= 0 ? stored.get(was) : undefined) ?? index;
      const edit: CueEdit = { start: was.start, end: was.end, source: was.source, text: value };
      if (k !== undefined) edit.index = k;
      sent = edit;
      let undo = () => {};
      if (p >= 0) {
        const changedCue: Cue = { ...was, text: value, edited: true };
        cues = cues.slice();
        cues[p] = changedCue;
        if (k !== undefined) stored.set(changedCue, k);
        undo = () => {
          const i = cues.indexOf(changedCue);
          if (dead || i < 0) return;
          cues = cues.slice();
          cues[i] = was;
          current = FORCE;
          update();
        };
      }
      // Sent even when the line is no longer in the list drawn: the service worker finds it in the stored episode.
      Promise.resolve()
        .then(() => hooks.onEdit?.(edit, scope) ?? true)
        .then((ok) => ok || undo(), undo);
    }
    // Draw the line again from the (possibly edited) list.
    text = '';
    current = FORCE;
    update();
    paint();
    if (resume && wasPlaying && video.paused) void video.play().catch(() => {});
    return sent;
  };

  const toggle = (want?: boolean) => {
    if (dead) return false;
    finishEdit(true);
    visible = want ?? !visible;
    render();
    return visible;
  };

  const destroy = () => {
    if (dead) return;
    // Removed for any reason (the page moved to another video, the overlay was turned off, the page is going away):
    // the line being typed is saved, as Enter would. Only Esc cancels an edit.
    finishEdit(true, false);
    if (noticeTimer) win.clearTimeout(noticeTimer);
    dead = true;
    for (const type of BOX_EVENTS) box.removeEventListener(type, onBoxPointer);
    for (const h of handles) for (const type of BOX_EVENTS) h.removeEventListener(type, onHandlePointer);
    if (rvfc) (video as any).cancelVideoFrameCallback?.(handle);
    else win.cancelAnimationFrame(handle);
    if (placeQueued) win.cancelAnimationFrame(placeQueued);
    scanObs.disconnect();
    if (scanTimer) win.clearInterval(scanTimer);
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
      if (opts.cues) {
        cues = prepareCues(opts.cues);
        stored = storedIndex(opts.cues);
        // An edit field is open: point it at the same line of the new list (the list as sent, so the index is the
        // stored one), or the edit would name a cue no longer drawn. Not found: kept as is, the search in
        // `finishEdit` and in the service worker have the times, source and old index to go on.
        if (editing) {
          const { cue, index } = editing;
          const k = findEditedCue(opts.cues, { start: cue.start, end: cue.end, source: cue.source, index });
          const next = k >= 0 ? opts.cues[k]! : undefined;
          if (next && stored.get(next) === k) editing = { ...editing, cue: next, index: k };
        }
      }
      if (opts.region) region = opts.region;
      if (opts.cueLeadSeconds !== undefined) lead = opts.cueLeadSeconds;
      // While the user is styling, their live style wins over a stored one coming in.
      if (opts.style && !styling) style = opts.style;
      current = FORCE;
      update();
      if (opts.region || opts.style) render();
    },
    toggle,
    edit: startEdit,
    commitEdit: () => (dead ? null : finishEdit(true, false)),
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
    get scanning() {
      return scanning;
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
  /** Region of the last cues drawn, to find the video under it again. */
  let region: RegionFrac = DEFAULT_REGION;
  const remove = () => {
    overlay?.destroy();
    overlay = null;
  };
  /**
   * The video the overlay should move to: the overlay's video is still on the page but no longer shown (hidden,
   * display none, zero size, transparent; the `shown` rule of lib/video-target.ts), while another video qualifies.
   * Null otherwise. Being out of view (scrolled away) does not count, and neither does a second shown video: the
   * overlay only leaves a video the user can no longer see, so it never flips between two visible ones.
   */
  const replacement = (): HTMLVideoElement | null => {
    if (!overlay?.video.isConnected || isVideoShown(overlay.video)) return null;
    const target = findVideoTarget({ region }, doc);
    return target && target.video !== overlay.video ? target.video : null;
  };
  return {
    get overlay() {
      return overlay;
    },
    /**
     * True when the overlay's video is still on the page but hidden while another video qualifies: the next
     * `overlay-cues` moves the overlay there. The follower (lib/overlay-follow.ts) checks it on its ticks.
     */
    videoReplaced(): boolean {
      return !!replacement();
    },
    /** The `overlay-toggle` message: hide or show the translation, when one is drawn (cues on a video of the page). */
    toggle(): OverlayToggleReply {
      if (!overlay?.video.isConnected || !overlay.cues.length) return { ok: false, reason: 'no-overlay' };
      return { ok: true, visible: overlay.toggle() };
    },
    handle(msg: unknown): OverlayReply {
      if (!isOverlayMsg(msg)) return { ok: false, reason: 'bad-message' };
      if (msg.type === 'overlay-remove') {
        remove();
        return { ok: true };
      }
      const opts: OverlayOptions = { cues: msg.cues, region: msg.region, cueLeadSeconds: msg.cueLeadSeconds };
      if (msg.style) opts.style = msg.style;
      region = msg.region;
      const other = replacement();
      if (overlay?.video.isConnected && !other) {
        overlay.update(opts);
        return { ok: true };
      }
      // Keep the caption style the user may have changed live on the old overlay.
      if (!opts.style && overlay) opts.style = overlay.style;
      // A line being typed on the old overlay is saved (as Enter would) rather than lost, and drawn on the new one.
      const carried = overlay?.commitEdit() ?? null;
      if (carried) opts.cues = applyCueEdit(opts.cues, carried) ?? opts.cues;
      remove();
      const video = other ?? findVideoTarget({ region: msg.region }, doc)?.video;
      if (!video) return { ok: false, reason: 'no-video' };
      overlay = createOverlay(video, opts, hooks);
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

/** While a scan runs, how often the overlay checks that the marked video is still on the page. */
const SCAN_RECHECK_MS = 500;

/** Where the subtitles usually are, to find the video when no region was picked yet. */
const DEFAULT_REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.15 };

/** A key no lookup gives (lookups give comma-separated indices, or ''): forces the next lookup to redraw. */
const FORCE = '-';

/** A line stacked in the box: the cue at `at` in the prepared list, and where its text is in the box's text. */
interface Seg {
  at: number;
  start: number;
  end: number;
}

/** The element that has the focus, inside open shadow roots too; null when it is the body or nothing. */
function deepActive(doc: Document): HTMLElement | null {
  let a: Element | null = doc.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a && a !== doc.body && 'focus' in a ? (a as HTMLElement) : null;
}

/** Each cue object of `list` with its index there: the stored episode's order, which edits name (`CueEdit.index`). */
function storedIndex(list: readonly Cue[]): Map<Cue, number> {
  const m = new Map<Cue, number>();
  list.forEach((c, i) => m.set(c, i));
  return m;
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}
