/**
 * Where a page-level UI element of ours (the translation overlay, later the dubbing controls of B-11) has to live so
 * the user can see it, and how to put it at a viewport position from there. No extension API; used by lib/overlay.ts.
 *
 * Normally the element hangs off `<html>`. When the page goes fullscreen, only the fullscreen element and what is
 * inside it are rendered (it sits in the browser's top layer), so the element must move inside it, and back out on
 * exit. Cases (`HostSpot`):
 *   - 'page': nothing is fullscreen; parent is `<html>`.
 *   - 'fullscreen': the fullscreen element contains the video (the usual case: the site's player container);
 *     parent is that element.
 *   - 'fullscreen-video': the `<video>` itself is fullscreen. A video cannot render children, so there is nowhere to
 *     draw: the element stays on `<html>` and is not seen until fullscreen ends.
 *   - 'fullscreen-other': something fullscreen that does not hold our video (another player). Not moved: the user is
 *     not watching our video.
 */

export type HostSpot = 'page' | 'fullscreen' | 'fullscreen-video' | 'fullscreen-other';

/** The document's fullscreen element, prefixed API included (older WebKit-based pages still call it). */
export function fullscreenElementOf(doc: Document): Element | null {
  return doc.fullscreenElement ?? (doc as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? null;
}

/** Where an element for `video` should hang, given what is fullscreen. Pure apart from reading the document. */
export function hostSpotFor(video: Element): { spot: HostSpot; parent: Element } {
  const doc = video.ownerDocument;
  const fs = fullscreenElementOf(doc);
  if (!fs) return { spot: 'page', parent: doc.documentElement };
  if (fs === video) return { spot: 'fullscreen-video', parent: doc.documentElement };
  if (fs.contains(video)) return { spot: 'fullscreen', parent: fs };
  return { spot: 'fullscreen-other', parent: doc.documentElement };
}

const FULLSCREEN_EVENTS = ['fullscreenchange', 'webkitfullscreenchange'] as const;

export interface HostTracker {
  readonly spot: HostSpot;
  /**
   * Put the element where it belongs now (also re-attaches it if a page script removed it, e.g. by rebuilding the
   * player). Cheap when nothing changed. Returns true when the element was moved or the spot changed.
   */
  sync(): boolean;
  /** Remove the element and the listeners. Safe to call twice. */
  destroy(): void;
}

/**
 * Attach `node` for `video` and keep it in the right parent as fullscreen starts and ends. `onMove` runs after every
 * move (not on the first attach), including a re-attach after a page script removed it, and on every change of spot
 * even without a move (page to 'fullscreen-video' keeps the parent). Moving a node resets its layout and blurs a
 * focused field inside it, so the owner has to react.
 */
export function trackHost(video: Element, node: Element, onMove: (spot: HostSpot) => void = () => {}): HostTracker {
  const doc = video.ownerDocument;
  let spot: HostSpot = 'page';
  let dead = false;

  const sync = (): boolean => {
    if (dead) return false;
    const next = hostSpotFor(video);
    const changed = next.spot !== spot;
    spot = next.spot;
    if (node.parentNode === next.parent) return changed;
    // Appended last, so siblings with the same z-index do not cover it.
    next.parent.append(node);
    return true;
  };
  const onChange = () => {
    if (sync()) onMove(spot);
  };

  sync(); // first attach: not a move
  for (const type of FULLSCREEN_EVENTS) doc.addEventListener(type, onChange);

  return {
    get spot() {
      return spot;
    },
    sync: () => {
      const moved = sync();
      if (moved) onMove(spot);
      return moved;
    },
    destroy() {
      if (dead) return;
      dead = true;
      for (const type of FULLSCREEN_EVENTS) doc.removeEventListener(type, onChange);
      node.remove();
    },
  };
}

/**
 * Moves a `position: fixed; left: 0; top: 0` element to a viewport position with `transform: translate`.
 *
 * `position: fixed` is relative to the viewport only when no ancestor has a transform, filter, `will-change`,
 * `contain: paint` or the like; otherwise it is relative to that ancestor. A site's player container (our parent in
 * fullscreen) may well have one. So the containing block's offset is measured from where the element actually ends
 * up, rather than assumed to be 0,0. Scaled containing blocks are not handled (positions would be off by the scale).
 */
export function fixedPlacer(el: HTMLElement): (left: number, top: number) => void {
  let x = 0;
  let y = 0;
  return (left, top) => {
    // Where the containing block's origin is, in viewport pixels: the element's box minus our own translation.
    const r = el.getBoundingClientRect();
    const ox = r.left - x;
    const oy = r.top - y;
    x = Math.round(left - ox);
    y = Math.round(top - oy);
    el.style.transform = `translate(${x}px, ${y}px)`;
  };
}
