import type { Region } from './messages';
import type { Rect, Size } from './scan-diag';
import type { RegionFrac } from './types';

/**
 * Maps the stored subtitle region (fractions of the video box) onto the tab capture frame. Pure, unit-tested.
 *
 * Two steps. `regionToCapturePercent` (service worker) turns the region into percent (0..100) of the tab viewport.
 * `cropInStream` (offscreen document) turns that into stream pixels, through the rectangle the tab content really
 * occupies in the stream (`contentRectInStream`).
 *
 * The capture stream does not always have the viewport's aspect ratio. On Windows at 150% scaling a 1272x554 viewport
 * came as a 1920x1080 stream: Chrome scales the tab to fit and centres it with black bars (C-03). Page zoom and device
 * pixel ratio cancel out because the region is a fraction of the viewport in CSS pixels.
 */

/** Video element box in CSS pixels, relative to the viewport. */
export interface ViewportBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * The region as percent of the tab viewport, clipped to it (the part of a video scrolled out of view is not
 * captured). Returns null when nothing of the region is visible or the inputs are unusable.
 */
export function regionToCapturePercent(region: RegionFrac, box: ViewportBox, view: ViewportSize): Region | null {
  const nums = [region.x, region.y, region.w, region.h, box.left, box.top, box.width, box.height];
  if (!nums.every(Number.isFinite) || !(view.width > 0) || !(view.height > 0)) return null;
  const left = box.left + region.x * box.width;
  const top = box.top + region.y * box.height;
  const right = left + region.w * box.width;
  const bottom = top + region.h * box.height;
  const x0 = clamp(left / view.width);
  const y0 = clamp(top / view.height);
  const x1 = clamp(right / view.width);
  const y1 = clamp(bottom / view.height);
  if (x1 - x0 <= 0 || y1 - y0 <= 0) return null;
  return { x: pct(x0), y: pct(y0), w: pct(x1 - x0), h: pct(y1 - y0) };
}

/** Bars thinner than this many stream pixels in total are rounding, not letterboxing: the content fills that axis. */
const BAR_TOLERANCE_PX = 2;

const usable = (s: Size | undefined): s is Size =>
  !!s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0 && s.height > 0;

/**
 * Where the tab content sits in the capture stream, in stream pixels: the viewport scaled to fit the stream (contain)
 * and centred, so a stream wider than the viewport has bars left and right, a taller one bars top and bottom. When
 * both have the same aspect ratio (within rounding) the content fills the stream exactly. Without a usable viewport
 * the content is assumed to fill the stream, which is what the scan did before C-03.
 */
export function contentRectInStream(stream: Size, view: Size | undefined): Rect {
  const full: Rect = { x: 0, y: 0, width: stream.width, height: stream.height };
  if (!usable(stream) || !usable(view)) return full;
  const scale = Math.min(stream.width / view.width, stream.height / view.height);
  let width = view.width * scale;
  let height = view.height * scale;
  if (stream.width - width < BAR_TOLERANCE_PX) width = stream.width;
  if (stream.height - height < BAR_TOLERANCE_PX) height = stream.height;
  return { x: (stream.width - width) / 2, y: (stream.height - height) / 2, width, height };
}

/** Smallest crop side in stream pixels, so OCR always gets an image. */
const MIN_CROP_PX = 8;

/**
 * The crop in whole stream pixels for a region given as percent of the viewport (`regionToCapturePercent`). With the
 * content filling the stream this is exactly the crop the scan used before C-03, except that a crop raised to
 * MIN_CROP_PX at the edge, or one a rounding pixel too far, is moved back inside: x + width and y + height never pass
 * the stream's size.
 */
export function cropInStream(region: Region, stream: Size, view: Size | undefined): Rect {
  const c = contentRectInStream(stream, view);
  const [x, width] = span(c.x, c.width, region.x, region.w, stream.width);
  const [y, height] = span(c.y, c.height, region.y, region.h, stream.height);
  return { x, y, width, height };
}

/** One axis of `cropInStream`: start and size in whole pixels, at least MIN_CROP_PX, inside [0, limit]. */
function span(origin: number, extent: number, startPct: number, sizePct: number, limit: number): [number, number] {
  const max = Math.floor(limit);
  const size = Math.min(max, Math.max(MIN_CROP_PX, Math.round((sizePct / 100) * extent)));
  const start = Math.round(origin + (startPct / 100) * extent);
  return [Math.max(0, Math.min(start, max - size)), size];
}

/**
 * Size limit to ask for when opening the capture: the largest size at the viewport's aspect ratio that fits in `max`
 * (1080p), in even pixels. If Chrome honours it the stream has no bars at all; `contentRectInStream` stays as the
 * safety net when it does not. Without a usable viewport, `max` itself.
 */
export function streamLimit(view: Size | undefined, max: Size = { width: 1920, height: 1080 }): Size {
  if (!usable(view)) return max;
  const scale = Math.min(max.width / view.width, max.height / view.height);
  const even = (v: number, cap: number) => Math.min(cap, Math.max(2, Math.round(v / 2) * 2));
  return { width: even(view.width * scale, max.width), height: even(view.height * scale, max.height) };
}

function clamp(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** Fraction to percent, rounded to 0.01 so float noise does not leak into logs. */
function pct(v: number): number {
  return Math.round(v * 10000) / 100;
}
