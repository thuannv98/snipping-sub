/**
 * Videos inside iframes. The probe (`pageScan`, lib/page-scan.ts) reports a video's box in its own frame's viewport,
 * but the tab capture records the top-level viewport. This file finds where a frame's viewport sits in the top-level
 * viewport and moves the box there, so the OCR crop lands on the video.
 *
 * `pageFrameOffset` runs in the page (injected with `chrome.scripting.executeScript`), so like the functions in
 * lib/page-scan.ts it must be fully self-contained. Each hop adds the iframe element's content box origin (its border
 * box minus border and padding) in its parent's viewport, so nested frames add up:
 *
 * - Same-origin parents are read directly through `window.frameElement`.
 * - A cross-origin parent cannot be read. The frame posts a request to its parent; the parent's copy of this function
 *   (installed beforehand by injecting it into every frame with `measure = false`) finds the iframe whose
 *   `contentWindow` sent it, adds its own offset (the same two ways, recursively) and answers. A frame the extension
 *   cannot inject into (no host permission for its origin) never answers: the measure times out and the caller keeps
 *   the old behaviour, with a note in the diagnostic line.
 *
 * Not handled: CSS transforms or zoom on an iframe or its ancestors, and the part of a video an iframe clips off.
 */

/** Where a frame's viewport sits in the top-level viewport, plus the top-level viewport size, in CSS pixels. */
export interface FrameOffset {
  x: number;
  y: number;
  viewWidth: number;
  viewHeight: number;
  /** How many iframe boundaries were crossed, and how many of them by message (cross-origin). */
  hops: number;
  messaged: number;
}

/** A box in some viewport's CSS pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** True when `o` is a usable offset (finite numbers, a real top-level viewport). */
export function isFrameOffset(o: unknown): o is FrameOffset {
  if (!o || typeof o !== 'object') return false;
  const f = o as Record<string, unknown>;
  return (
    [f.x, f.y, f.viewWidth, f.viewHeight].every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    (f.viewWidth as number) > 0 &&
    (f.viewHeight as number) > 0
  );
}

/** A box measured in a frame's viewport, moved into the top-level viewport. Size does not change. */
export function frameBoxToTop<B extends Box>(box: B, offset: Pick<FrameOffset, 'x' | 'y'>): B {
  return { ...box, left: box.left + offset.x, top: box.top + offset.y };
}

/**
 * Where an iframe's content (its viewport) starts inside its parent's viewport: the element's border box moved in by
 * the border (`clientLeft`, `clientTop`) and the padding. Same sum as inside `pageFrameOffset`, kept here so it can
 * be tested.
 */
export function iframeContentOrigin(
  rect: { left: number; top: number },
  border: { left: number; top: number },
  padding: { left: number; top: number },
): { x: number; y: number } {
  return { x: rect.left + border.left + padding.left, y: rect.top + border.top + padding.top };
}

/** Sum of per-hop origins, innermost first: the frame's offset in the top-level viewport. */
export function sumOffsets(hops: ReadonlyArray<{ x: number; y: number }>): { x: number; y: number } {
  return hops.reduce((a, h) => ({ x: a.x + h.x, y: a.y + h.y }), { x: 0, y: 0 });
}

/**
 * Runs in the page. With `measure = false` it only installs this frame's answerer for its child frames (idempotent)
 * and returns null. With `measure = true` it also returns this frame's offset in the top-level viewport, or
 * `{ error }` when a cross-origin ancestor did not answer within `timeoutMs`.
 */
export async function pageFrameOffset(
  measure: boolean,
  timeoutMs = 1500,
): Promise<FrameOffset | { error: string } | null> {
  const TAG = '__hardsubFrameOffset';
  type Acc = { x: number; y: number; viewWidth: number; viewHeight: number; hops: number; messaged: number };
  const origin = (el: Element) => {
    const win = el.ownerDocument.defaultView ?? window;
    const r = el.getBoundingClientRect();
    const cs = win.getComputedStyle(el);
    return {
      x: r.left + el.clientLeft + (parseFloat(cs.paddingLeft) || 0),
      y: r.top + el.clientTop + (parseFloat(cs.paddingTop) || 0),
    };
  };
  const ask = (): Promise<Acc> =>
    new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        window.removeEventListener('message', onAnswer);
        reject(new Error(`the parent frame did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
      const onAnswer = (e: MessageEvent) => {
        const d = e.data as Record<string, unknown> | null;
        if (e.source !== window.parent || !d || d[TAG] !== 'answer' || d.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener('message', onAnswer);
        if (typeof d.error === 'string') reject(new Error(d.error));
        else resolve(d.offset as Acc);
      };
      window.addEventListener('message', onAnswer);
      window.parent.postMessage({ [TAG]: 'ask', id }, '*');
    });
  // This frame's offset: climb same-origin parents directly, ask across the first cross-origin boundary.
  const offsetOf = async (): Promise<Acc> => {
    let x = 0;
    let y = 0;
    let hops = 0;
    let win: Window = window;
    for (;;) {
      if (win.top === win) return { x, y, viewWidth: win.innerWidth, viewHeight: win.innerHeight, hops, messaged: 0 };
      let el: Element | null;
      try {
        el = win.frameElement;
      } catch {
        el = null;
      }
      if (!el) break;
      const o = origin(el);
      x += o.x;
      y += o.y;
      hops++;
      win = win.parent;
    }
    // Only this frame can post as itself: a cross-origin boundary further up cannot be crossed from here.
    if (win !== window) throw new Error('a cross-origin frame sits between this frame and the top');
    const up = await ask();
    return { ...up, x: x + up.x, y: y + up.y, hops: up.hops + 1, messaged: up.messaged + 1 };
  };
  const w = window as unknown as Record<string, unknown>;
  if (!w[TAG]) {
    w[TAG] = true;
    window.addEventListener('message', (e: MessageEvent) => {
      const d = e.data as Record<string, unknown> | null;
      if (!d || d[TAG] !== 'ask' || typeof d.id !== 'string' || !e.source) return;
      const frame = [...document.querySelectorAll('iframe, frame')].find(
        (f) => (f as HTMLIFrameElement).contentWindow === e.source,
      );
      if (!frame) return;
      const reply = (body: Record<string, unknown>) =>
        (e.source as Window).postMessage({ [TAG]: 'answer', id: d.id, ...body }, '*');
      const o = origin(frame);
      offsetOf().then(
        (mine) => reply({ offset: { ...mine, x: mine.x + o.x, y: mine.y + o.y } }),
        (err: unknown) => reply({ error: err instanceof Error ? err.message : String(err) }),
      );
    });
  }
  if (!measure) return null;
  try {
    return await offsetOf();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
