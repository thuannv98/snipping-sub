import type { CaptionFont, CaptionStyle, RegionFrac } from './types';

/**
 * Layout of the translated caption (C-11): from a caption style, the size of the video frame and the text, where the
 * box and each line go, in frame pixels (0,0 is the top-left corner of the picture). Pure and DOM-free: text width
 * comes from an injected `measure`, so the overlay (canvas `measureText`), the tests (a fake) and a future video export
 * (the export canvas) all get the same lines from the same numbers.
 *
 * Every size scales with the frame: the same style at 640x360 and at 1920x1080 gives the same layout, scaled by 3
 * (give or take the measurement's own rounding).
 */

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Width in pixels of `text` drawn in `font`, a CSS font shorthand such as `500 26px system-ui, sans-serif`. In a page:
 * a canvas 2D context's `measureText`. Must be the same function for the overlay and anything that redraws it.
 */
export type TextMeasure = (text: string, font: string) => number;

export interface CaptionLayoutInput {
  style: CaptionStyle;
  /** The video frame (the picture), in pixels. */
  frame: Size;
  text: string;
  measure: TextMeasure;
  /** Subtitle region as fractions of the frame; used when `style.position` is absent (place next to it). */
  region?: RegionFrac;
  /** Multiplies the font size (the overlay's short notices are smaller). Default 1. */
  scale?: number;
}

export interface CaptionLine {
  text: string;
  /** Where the line comes from in the input text: `text.slice(start, end)` is it, before trimming. */
  start: number;
  end: number;
  /** Left edge of the text and top of the line box, in frame pixels. */
  x: number;
  y: number;
  width: number;
  /** Line box height (font size times LINE_HEIGHT); the text is centred in it vertically. */
  height: number;
}

export interface CaptionLayout {
  /** The background box, padding included. */
  box: Rect;
  lines: CaptionLine[];
  fontPx: number;
  /** CSS font shorthand the lines were measured with. */
  font: string;
  /** Outline thickness in pixels on each side of a glyph's edge (a stroke of twice this, under the fill). */
  outlinePx: number;
  /** Horizontal and vertical padding inside the box, and its corner radius, in pixels. */
  padX: number;
  padY: number;
  radius: number;
}

/** Line box height, as a multiple of the font size. */
export const LINE_HEIGHT = 1.35;
/** Padding inside the box and its corner radius, as multiples of the font size (the look from before C-11). */
export const PAD_X = 0.6;
export const PAD_Y = 0.2;
export const RADIUS = 0.3;
/** Space between the caption and the subtitle region or the frame edge, as a fraction of the frame height. */
export const GAP = 0.01;

/** Local font stacks for each `CaptionFont`. Nothing is downloaded: a missing font falls to the next one. */
export const FONT_STACKS: Readonly<Record<CaptionFont, string>> = Object.freeze({
  system: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  sans: "Arial, 'Helvetica Neue', Helvetica, 'Liberation Sans', sans-serif",
  serif: "Georgia, 'Times New Roman', Times, 'Liberation Serif', serif",
  rounded: "ui-rounded, 'SF Pro Rounded', 'Arial Rounded MT Bold', system-ui, sans-serif",
  mono: "ui-monospace, Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace",
});

export const CAPTION_FONTS = Object.keys(FONT_STACKS) as CaptionFont[];

/** Bounds of the numeric style fields, also used by the overlay's style panel. */
export const STYLE_BOUNDS = Object.freeze({
  maxWidth: { min: 0.2, max: 1 },
  fontSize: { min: 0.02, max: 0.12 },
  outline: { min: 0, max: 0.2 },
  backgroundOpacity: { min: 0, max: 1 },
});

/** The CSS font shorthand for a style at `fontPx`. */
export function fontOf(style: Pick<CaptionStyle, 'font' | 'bold'>, fontPx: number): string {
  return `${style.bold ? 700 : 500} ${round2(fontPx)}px ${FONT_STACKS[style.font] ?? FONT_STACKS.system}`;
}

/**
 * The caption cannot be read on a busy picture: no box and no outline. The overlay warns once when the user gets
 * there (C-11).
 */
export function isHardToRead(style: CaptionStyle): boolean {
  return style.outline <= 0 && style.backgroundOpacity <= 0;
}

/** `#rrggbb` and an opacity as a CSS colour. */
export function rgba(hex: string, opacity = 1): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${round2(opacity)})`;
}

/**
 * A full, valid style from anything stored: fields missing or invalid take `fallback`'s, except the position (no
 * valid position means "next to the subtitle region"). Numbers are clamped to STYLE_BOUNDS, a position to 0..1.
 */
export function sanitizeCaptionStyle(v: unknown, fallback: CaptionStyle): CaptionStyle {
  const o = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const num = (k: keyof typeof STYLE_BOUNDS) => {
    const x = o[k];
    const b = STYLE_BOUNDS[k];
    return typeof x === 'number' && Number.isFinite(x) ? clamp(x, b.min, b.max) : fallback[k];
  };
  const color = (k: 'color' | 'outlineColor' | 'background') => {
    const x = o[k];
    return typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? x.toLowerCase() : fallback[k];
  };
  const out: CaptionStyle = {
    maxWidth: num('maxWidth'),
    fontSize: num('fontSize'),
    font: CAPTION_FONTS.includes(o.font as CaptionFont) ? (o.font as CaptionFont) : fallback.font,
    bold: typeof o.bold === 'boolean' ? o.bold : fallback.bold,
    color: color('color'),
    outlineColor: color('outlineColor'),
    outline: num('outline'),
    background: color('background'),
    backgroundOpacity: num('backgroundOpacity'),
    align: o.align === 'left' || o.align === 'center' || o.align === 'right' ? o.align : fallback.align,
  };
  const p = o.position as { x?: unknown; y?: unknown } | undefined;
  if (typeof p === 'object' && p !== null && Number.isFinite(p.x) && Number.isFinite(p.y))
    out.position = { x: clamp(p.x as number, 0, 1), y: clamp(p.y as number, 0, 1) };
  return out;
}

/**
 * Breaks `text` into lines no wider than `maxWidth`: at newlines, then between words, and inside a word only when
 * the word alone is too wide (as CSS `overflow-wrap: anywhere`). Returned lines are trimmed; `start`/`end` index into
 * `text`.
 */
export function wrapText(
  text: string,
  maxWidth: number,
  width: (s: string) => number,
): Array<{ text: string; start: number; end: number; width: number }> {
  const out: Array<{ text: string; start: number; end: number; width: number }> = [];
  const push = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const s = raw.trim();
    out.push({ text: s, start: start + lead, end: start + lead + s.length, width: s ? width(s) : 0 });
  };
  let p0 = 0;
  for (const para of text.split('\n')) {
    const base = p0;
    p0 += para.length + 1;
    // Words with their positions; runs of spaces separate them.
    const words = [...para.matchAll(/\S+/g)].map((m) => ({ s: m[0], at: base + m.index }));
    if (!words.length) {
      push(base, base + para.length);
      continue;
    }
    let lineStart = -1;
    let lineEnd = -1;
    for (const w of words) {
      if (lineStart >= 0 && width(text.slice(lineStart, w.at + w.s.length)) <= maxWidth) {
        lineEnd = w.at + w.s.length;
        continue;
      }
      if (lineStart >= 0) push(lineStart, lineEnd);
      lineStart = w.at;
      lineEnd = w.at + w.s.length;
      // A word wider than a line on its own: cut it, keeping at least one character per line.
      while (width(text.slice(lineStart, lineEnd)) > maxWidth && lineEnd - lineStart > 1) {
        let cut = lineStart + 1;
        while (cut < lineEnd && width(text.slice(lineStart, cut + 1)) <= maxWidth) cut++;
        push(lineStart, cut);
        lineStart = cut;
      }
    }
    push(lineStart, lineEnd);
  }
  return out;
}

/**
 * Where a block of `size` goes in `frame`: centred on the region, just above it if there is room, else just below,
 * else on the side with more room; kept inside the frame when it fits. The placement from before C-11, used when the
 * style has no position. Pure; any pixel space, as long as all boxes share it.
 */
export function placeOverlay(video: Rect, region: Rect, size: Size, gap = 6): { left: number; top: number } {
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

/** Default subtitle region when none is given: the bottom fifth of the frame. */
const FALLBACK_REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.15 };

/**
 * Top-left corner of a block of `size` in `frame` for `style`: at its position (centre-bottom anchor), or next to the
 * subtitle region when it has none. Always kept inside the frame (a block larger than the frame starts at its edge).
 */
export function placeBlock(
  style: Pick<CaptionStyle, 'position'>,
  frame: Size,
  size: Size,
  region: RegionFrac = FALLBACK_REGION,
): { left: number; top: number } {
  if (!style.position) {
    const f = { left: 0, top: 0, width: frame.width, height: frame.height };
    const r = {
      left: region.x * frame.width,
      top: region.y * frame.height,
      width: region.w * frame.width,
      height: region.h * frame.height,
    };
    const p = placeOverlay(f, r, size, GAP * frame.height);
    return { left: Math.max(0, p.left), top: Math.max(0, p.top) };
  }
  const left = style.position.x * frame.width - size.width / 2;
  const top = style.position.y * frame.height - size.height;
  return {
    left: clamp(left, 0, Math.max(0, frame.width - size.width)),
    top: clamp(top, 0, Math.max(0, frame.height - size.height)),
  };
}

/** The anchor (`CaptionStyle.position`) of a block at `box` in `frame`: its centre-bottom, as fractions. */
export function anchorOf(box: Rect, frame: Size): { x: number; y: number } {
  return {
    x: clamp((box.left + box.width / 2) / frame.width, 0, 1),
    y: clamp((box.top + box.height) / frame.height, 0, 1),
  };
}

/** Lays out `text` in `style` on `frame`. Empty text gives no lines and an empty box at the anchor. */
export function layoutCaption(input: CaptionLayoutInput): CaptionLayout {
  const { style, frame, text, measure } = input;
  const fontPx = Math.max(1, style.fontSize * frame.height * (input.scale ?? 1));
  const font = fontOf(style, fontPx);
  const outlinePx = style.outline * fontPx;
  const padX = PAD_X * fontPx;
  const padY = PAD_Y * fontPx;
  const lineH = LINE_HEIGHT * fontPx;
  // The box may not be wider than the frame, whatever maxWidth says.
  const boxMax = Math.min(frame.width, style.maxWidth * frame.width);
  const textMax = Math.max(fontPx, boxMax - 2 * padX - 2 * outlinePx);
  const wrapped = text ? wrapText(text, textMax, (s) => measure(s, font)) : [];
  const widest = wrapped.reduce((m, l) => Math.max(m, l.width), 0);
  const inner = Math.min(widest, textMax);
  const size = {
    width: wrapped.length ? Math.min(frame.width, inner + 2 * padX + 2 * outlinePx) : 0,
    height: wrapped.length ? Math.min(frame.height, wrapped.length * lineH + 2 * padY) : 0,
  };
  const at = placeBlock(style, frame, size, input.region);
  const box = { left: at.left, top: at.top, width: size.width, height: size.height };
  const lines = wrapped.map((l, i) => {
    const free = size.width - 2 * padX - 2 * outlinePx - l.width;
    const offset = style.align === 'left' ? 0 : style.align === 'right' ? free : free / 2;
    return {
      text: l.text,
      start: l.start,
      end: l.end,
      x: box.left + padX + outlinePx + Math.max(0, offset),
      y: box.top + padY + i * lineH,
      width: l.width,
      height: lineH,
    };
  });
  return { box, lines, fontPx, font, outlinePx, padX, padY, radius: RADIUS * fontPx };
}

/**
 * The picture inside a `<video>` element's box: `object-fit: contain` (the default) and `scale-down` leave bars when
 * the picture's shape differs from the box's; anything else, or an unknown picture size, fills the box.
 */
export function videoFrameRect(box: Rect, videoWidth: number, videoHeight: number, objectFit = 'contain'): Rect {
  // Copied field by field: `box` is usually a DOMRect, whose fields are getters on its prototype, so `{ ...box }` is an
  // empty object. YouTube's player (object-fit: cover) took this path, and every caption was placed at NaN, off screen.
  const whole = { left: box.left, top: box.top, width: box.width, height: box.height };
  if (!(videoWidth > 0 && videoHeight > 0 && box.width > 0 && box.height > 0)) return whole;
  if (objectFit !== 'contain' && objectFit !== 'scale-down') return whole;
  let scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  if (objectFit === 'scale-down') scale = Math.min(1, scale);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/** A region given as fractions of the element box, as fractions of the picture `frame` inside it. */
export function regionInFrame(box: Rect, frame: Rect, region: RegionFrac): RegionFrac {
  return {
    x: (box.left + region.x * box.width - frame.left) / frame.width,
    y: (box.top + region.y * box.height - frame.top) / frame.height,
    w: (region.w * box.width) / frame.width,
    h: (region.h * box.height) / frame.height,
  };
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
