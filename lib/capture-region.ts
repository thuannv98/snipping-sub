import type { Region } from './messages';
import type { RegionFrac } from './types';

/**
 * Maps the stored subtitle region (fractions of the video box) onto the tab capture frame, which the offscreen
 * crop reads as percent (0..100) of the frame. Pure, unit-tested.
 *
 * Assumes the capture frame shows exactly the tab viewport at the viewport's aspect ratio (only max width and height
 * are constrained when the stream is opened, so Chrome scales without letterboxing). Page zoom and device pixel ratio
 * cancel out because everything is a fraction of the viewport in CSS pixels.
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
 * The region as percent of the capture frame, clipped to the viewport (the part of a video scrolled out of view is
 * not captured). Returns null when nothing of the region is visible or the inputs are unusable.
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

function clamp(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** Fraction to percent, rounded to 0.01 so float noise does not leak into logs. */
function pct(v: number): number {
  return Math.round(v * 10000) / 100;
}
