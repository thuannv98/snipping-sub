import type { RegionFrac } from './types';

/**
 * Picks the video element the user is watching, for content scripts (overlay A-06, region picker A-07).
 *
 * KEEP IN SYNC with `pageScan` in `lib/page-scan.ts`. `pageScan` is injected into the page as a self-contained
 * function and cannot import this module, so the candidate filter and the score are duplicated there on purpose.
 * `tests/e2e/video-target.spec.ts` checks that both pick the same element on the same mock page.
 */

/** Where the subtitle region is, so the video under it can win. */
export type VideoTargetHint =
  /** Centre of the subtitle region as a fraction of the viewport (what `pageScan` receives). */
  | { point: { fx: number; fy: number } }
  /** Subtitle region as fractions of the video box: each candidate is scored at the region's centre on its own box. */
  | { region: RegionFrac };

export interface VideoTarget {
  video: HTMLVideoElement;
  score: number;
}

/** Viewport rectangle (CSS pixels) of `region` laid on a video whose box is `box`. */
export function regionToViewport(
  box: { left: number; top: number; width: number; height: number },
  region: RegionFrac,
): { left: number; top: number; width: number; height: number } {
  return {
    left: box.left + region.x * box.width,
    top: box.top + region.y * box.height,
    width: region.w * box.width,
    height: region.h * box.height,
  };
}

/**
 * Same rule as `pageScan`: keep the videos that are shown, in view and have metadata, then score them.
 * The topmost video at the subtitle point wins; a playing video and a video past second 1 also score, because
 * preloaded videos usually sit paused at second 0. Returns null when no video qualifies.
 *
 * Self-contained (references nothing outside its body, like `pageScan`), so the e2e test can inject its source into a
 * mock page and compare its pick with `pageScan`'s. Keep it that way.
 */
export function findVideoTarget(hint: VideoTargetHint, doc: Document = document): VideoTarget | null {
  const win = doc.defaultView ?? window;
  const isTop = win.top === win;
  // A region hint is laid on each video's own box, so it means the same in any frame (same rule as `pageScan`).
  const local = isTop || 'region' in hint;
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  const cands = [...doc.querySelectorAll('video')]
    .map((v) => {
      const r = v.getBoundingClientRect();
      const cs = win.getComputedStyle(v);
      const shown =
        r.width > 50 &&
        r.height > 50 &&
        cs.visibility !== 'hidden' &&
        cs.display !== 'none' &&
        Number(cs.opacity) > 0.01;
      const inView =
        Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      let px: number;
      let py: number;
      if ('point' in hint) {
        px = hint.point.fx * vw;
        py = hint.point.fy * vh;
      } else {
        // Same as the centre of regionToViewport(r, region), inlined to keep this function self-contained.
        px = r.left + (hint.region.x + hint.region.w / 2) * r.width;
        py = r.top + (hint.region.y + hint.region.h / 2) * r.height;
      }
      const contains = local && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      return { v, px, py, shown, inView, contains, playing: !v.paused };
    })
    .filter((c) => c.shown && c.inView > 0 && c.v.readyState >= 1);
  if (!cands.length) return null;
  const stacks = new Map<string, Element[]>();
  const stackAt = (x: number, y: number) => {
    const k = `${x},${y}`;
    let s = stacks.get(k);
    if (!s) stacks.set(k, (s = local ? doc.elementsFromPoint(x, y) : []));
    return s;
  };
  const scoreOf = (c: (typeof cands)[number]) => {
    const depth = stackAt(c.px, c.py).indexOf(c.v);
    return (
      (c.contains ? 1e9 : 0) +
      (c.playing ? 4e8 : 0) +
      (c.v.currentTime > 1 ? 2e8 : 0) +
      (depth >= 0 ? 1e8 / (depth + 1) : 0) +
      c.inView
    );
  };
  const scored = cands.map((c) => ({ video: c.v, score: scoreOf(c) })).sort((a, b) => b.score - a.score);
  return scored[0]!;
}

/**
 * The `shown` filter of `findVideoTarget` on one video: big enough, not `visibility: hidden`, not `display: none`
 * (a hidden ancestor gives a zero box), not transparent. Being out of view or without metadata does not matter here.
 * Used by the overlay to notice that its video was hidden. Keep the rule the same as in `findVideoTarget`.
 */
export function isVideoShown(v: HTMLVideoElement): boolean {
  const win = v.ownerDocument.defaultView ?? window;
  const r = v.getBoundingClientRect();
  const cs = win.getComputedStyle(v);
  return (
    r.width > 50 && r.height > 50 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.01
  );
}

/**
 * Why no video qualified, for the diagnostic line when the overlay has to wait for one. Counts the page's `<video>`
 * elements against each of `findVideoTarget`'s filters on its own, plus the page's visibility. Diagnostic only: it
 * never picks anything, so it can differ from `findVideoTarget` without harm, but keep the filters the same.
 */
export interface VideoCensus {
  videos: number;
  shown: number;
  inView: number;
  /** readyState >= 1 (metadata loaded). */
  metadata: number;
  /** All three: what `findVideoTarget` would keep. */
  qualified: number;
  visibility: DocumentVisibilityState;
}

export function videoCensus(doc: Document = document): VideoCensus {
  const win = doc.defaultView ?? window;
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  const c: VideoCensus = { videos: 0, shown: 0, inView: 0, metadata: 0, qualified: 0, visibility: doc.visibilityState };
  for (const v of doc.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    const cs = win.getComputedStyle(v);
    const shown =
      r.width > 50 && r.height > 50 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.01;
    const inView =
      Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0)) >
      0;
    const metadata = v.readyState >= 1;
    c.videos++;
    if (shown) c.shown++;
    if (inView) c.inView++;
    if (metadata) c.metadata++;
    if (shown && inView && metadata) c.qualified++;
  }
  return c;
}

/** One English phrase for the diagnostic line, e.g. "3 video elements: 1 shown, 1 in view, 0 with metadata; page hidden". */
export function formatVideoCensus(c: VideoCensus): string {
  return (
    `${c.videos} video element${c.videos === 1 ? '' : 's'}: ${c.shown} shown, ${c.inView} in view, ` +
    `${c.metadata} with metadata (readyState >= 1), ${c.qualified} all three; page ${c.visibility}`
  );
}
