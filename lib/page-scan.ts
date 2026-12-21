/**
 * Four functions that run inside the video page, injected by the background via `chrome.scripting.executeScript`.
 *
 * RULE: each function must be fully self-contained. Chrome copies only the function body into the page, so it must
 * not reference any import, variable or function outside its own body (including other functions in this file).
 * TypeScript types are fine because they are erased at build time. The e2e tests in `tests/e2e/` inject these exact
 * functions into a mock page the same way (`fn.toString()`), so an outside reference makes the tests fail.
 */

/** Where the chosen video sits, reported by the probe so the background can map the region onto the capture frame. */
export interface PageVideoBox {
  /** Video element box in CSS pixels of this frame's viewport. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** This frame's viewport size in CSS pixels. */
  viewWidth: number;
  viewHeight: number;
  /** This frame's devicePixelRatio (screen scaling times page zoom), for the diagnostic line (C-02). */
  dpr?: number;
  /** False inside an iframe: the box is then relative to the iframe, not to the tab. */
  isTop: boolean;
  /** Video clock and duration (NaN-safe: duration is -1 when unknown or infinite). */
  currentTime: number;
  duration: number;
}

/**
 * Runs in the video page. Finds the video element under the selected subtitle region (fx, fy are the region's
 * centre as a fraction of the viewport). When `region` (fractions of the video box) is given, it replaces fx, fy:
 * each candidate is scored at the region's centre laid on its own box, like `findVideoTarget({ region })`. A page can hold several video elements, for example the next video
 * preloaded but hidden, so simply taking the largest one does not work.
 * Every answer carries the frame's `location.href`: the driver compares the top frame's with the run's URL.
 * With start = false it only scores and describes the candidates, without touching any video, unless `mark` is true:
 * then it puts the scan mark (`data-hardsub-scan`, see `SCAN_MARK_ATTR` in lib/overlay.ts) on the chosen video and
 * nothing else. The scan driver does this before it opens the tab capture, so the translation overlay of a "Quét lại"
 * is already hidden when the first frame is recorded; `pageScanUnmark` takes the mark off again if the scan never gets
 * to drive the video.
 *
 * KEEP IN SYNC with `findVideoTarget` in `lib/video-target.ts`, which content scripts use. This function cannot import
 * it (see the rule above), so the candidate filter and the score are duplicated; `tests/e2e/video-target.spec.ts`
 * checks that both pick the same element.
 */
export function pageScan(
  rate: number,
  seconds: number,
  fx: number,
  fy: number,
  start: boolean,
  region?: { x: number; y: number; w: number; h: number } | null,
  mark?: boolean,
): { score: number; info: string; box?: PageVideoBox; href: string } {
  const w = window as any;
  // This frame's address, so the scan driver can tell that the page moved to another video while OCR started.
  const href = location.href;
  const isTop = window.top === window;
  // The region hint is laid on each video's own box, so it means the same in any frame; the point hint (fx, fy) is a
  // fraction of the top-level viewport and only means something in the top frame.
  const local = isTop || !!region;
  const cands = [...document.querySelectorAll('video')]
    .map((v) => {
      const r = v.getBoundingClientRect();
      const px = region ? r.left + (region.x + region.w / 2) * r.width : fx * innerWidth;
      const py = region ? r.top + (region.y + region.h / 2) * r.height : fy * innerHeight;
      const cs = getComputedStyle(v);
      const shown =
        r.width > 50 &&
        r.height > 50 &&
        cs.visibility !== 'hidden' &&
        cs.display !== 'none' &&
        Number(cs.opacity) > 0.01;
      const inView =
        Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const contains = local && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      return { v, r, px, py, shown, inView, contains, playing: !v.paused };
    })
    .filter((c) => c.shown && c.inView > 0 && c.v.readyState >= 1);
  const total = document.querySelectorAll('video').length;
  if (!cands.length) return { score: 0, info: `${total} video elements, none visible`, href };
  // The topmost element at that point wins. Preloaded videos usually sit at second 0, so a video past 1 second also scores.
  const stacks = new Map<string, Element[]>();
  const stackOf = (c: (typeof cands)[number]) => {
    const k = `${c.px},${c.py}`;
    let s = stacks.get(k);
    if (!s) stacks.set(k, (s = local ? document.elementsFromPoint(c.px, c.py) : []));
    return s;
  };
  const scoreOf = (c: (typeof cands)[number]) => {
    const depth = stackOf(c).indexOf(c.v);
    return (
      (c.contains ? 1e9 : 0) +
      (c.playing ? 4e8 : 0) +
      (c.v.currentTime > 1 ? 2e8 : 0) +
      (depth >= 0 ? 1e8 / (depth + 1) : 0) +
      c.inView
    );
  };
  cands.sort((a, b) => scoreOf(b) - scoreOf(a));
  const best = cands[0]!;
  const describe = (c: (typeof cands)[number]) =>
    `${Math.round(c.r.width)}x${Math.round(c.r.height)} at (${Math.round(c.r.left)}, ${Math.round(c.r.top)}), ${c.contains ? 'under the subtitle region' : 'outside the subtitle region'}, ${c.playing ? 'playing' : 'paused'}, second ${c.v.currentTime.toFixed(1)}/${Number.isFinite(c.v.duration) ? c.v.duration.toFixed(0) : '?'}, layer ${stackOf(c).indexOf(c.v)}`;
  const info = `${total} video elements, ${cands.length} visible${isTop ? '' : ' (in an iframe)'}. Chosen: ${describe(best)}.${cands.length > 1 ? ` Others: ${cands.slice(1, 4).map(describe).join(' | ')}` : ''}`;
  const box: PageVideoBox = {
    left: best.r.left,
    top: best.r.top,
    width: best.r.width,
    height: best.r.height,
    viewWidth: innerWidth,
    viewHeight: innerHeight,
    dpr: devicePixelRatio,
    isTop,
    currentTime: best.v.currentTime,
    duration: Number.isFinite(best.v.duration) ? best.v.duration : -1,
  };
  if (!start) {
    if (mark) best.v.setAttribute('data-hardsub-scan', 'pending');
    return { score: scoreOf(best), info, box, href };
  }

  w.__hardsubScan?.stop();
  const send = (t: number, r: number, done: boolean, note?: string, holes?: Array<[number, number]>, moved?: boolean) =>
    (globalThis as any).chrome.runtime
      .sendMessage({ to: 'bg', type: 'vt', t, rate: r, req: rate, done, note, holes, ...(moved ? { moved } : {}) })
      .catch(() => {});
  // Try candidates in score order. One that does not start moving within 1.5 seconds is restored and the next is tried.
  const drive = (idx: number): void => {
    const el = cands[idx]!.v;
    const startAt = el.currentTime;
    const endAt = Math.min(startAt + seconds, Number.isFinite(el.duration) ? el.duration - 0.2 : Infinity);
    const wasMuted = el.muted;
    const wasPaused = el.paused;
    const wasRate = el.playbackRate;
    // What the element is playing and where the page is, to notice the page moving to another video mid-scan
    // (YouTube autoplay loads the next video into the same element and changes the URL without a reload, C-10).
    const startSrc = el.currentSrc;
    const startHref = location.href;
    const began = performance.now();
    let last = startAt;
    let moving = false;
    // Diagnostics that explain why the video did not run as fast as requested.
    let ticks = 0;
    let resets = 0;
    let waits = 0;
    let bufSum = 0;
    let lastT = startAt;
    let lastWall = performance.now();
    let why = 'the user pressed stop';
    const waitAt: string[] = [];
    const onWaiting = () => {
      waits++;
      if (waitAt.length < 12) waitAt.push(el.currentTime.toFixed(0));
    };
    // Current rate. Lowered when the buffered video ahead is running out, so the player does not stall, and when the
    // scan driver caps it because the OCR queue is getting long (C-04, `pageScanCap`).
    let cur = rate;
    let slowTicks = 0;
    let ocrCap = rate;
    let lowestCap = rate;
    let ocrSlowTicks = 0;
    // Track every frame actually painted on screen. If two consecutive frames are too far apart on the video clock,
    // the stretch between them was never shown, so OCR had no chance to read it.
    const holes: string[] = [];
    // The same spans as numbers, for the saved episode (capped so the message stays small).
    const holeSpans: Array<[number, number]> = [];
    let holeSeconds = 0;
    let shown = 0;
    let prevMedia = -1;
    let alive = true;
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      if (!alive) return;
      shown++;
      const gap = meta.mediaTime - prevMedia;
      if (prevMedia >= 0 && gap > Math.max(1, cur * 0.2)) {
        holeSeconds += gap;
        if (holes.length < 12) holes.push(`${prevMedia.toFixed(1)}-${meta.mediaTime.toFixed(1)}`);
        if (holeSpans.length < 1000) holeSpans.push([prevMedia, meta.mediaTime]);
      }
      prevMedia = meta.mediaTime;
      (el as any).requestVideoFrameCallback(onFrame);
    };
    if ('requestVideoFrameCallback' in el) (el as any).requestVideoFrameCallback(onFrame);
    el.addEventListener('waiting', onWaiting);
    // Mark the element so the code running in the page's main world can find it and pin its rate. A mark the driver put
    // before the capture (`mark` above) on another element goes, in the same task, so the overlay never sees the page
    // unmarked and `pagePin` finds this element.
    document.querySelectorAll('video[data-hardsub-scan]').forEach((m) => {
      if (m !== el) m.removeAttribute('data-hardsub-scan');
    });
    el.setAttribute('data-hardsub-scan', '1');
    const note = () => {
      const wall = (performance.now() - began) / 1000;
      return `stopped because ${why}; requested ${rate}x, real ${((last - startAt) / Math.max(0.1, wall)).toFixed(1)}x; page reset the rate on ${resets}/${ticks} ticks; video waited for data ${waits} times; average buffer ahead ${(bufSum / Math.max(1, ticks)).toFixed(1)} s${waitAt.length ? ` (waited at second ${waitAt.join(', ')})` : ''}; slowed down for a thin buffer on ${slowTicks}/${ticks} ticks; slowed down for the OCR queue on ${ocrSlowTicks}/${ticks} ticks${lowestCap < rate ? ` (down to ${lowestCap}x)` : ''}; frames painted by the player: ${shown}; video spans never painted on screen: ${holes.length ? `${holes.join(', ')} (total ${holeSeconds.toFixed(0)} s)` : 'none'}`;
    };
    /**
     * Puts the element back (rule 7). `toStart` seeks back to where the scan began. When the page has moved to another
     * video (`moved`), the element now holds that other video: rate, sound and the pin are put back and it is paused,
     * but it is not seeked to the scanned video's start position, which means nothing for this video.
     */
    const restore = (toStart: boolean) => {
      clearInterval(timer);
      alive = false;
      el.removeEventListener('waiting', onWaiting);
      el.removeAttribute('data-hardsub-scan');
      el.dispatchEvent(new CustomEvent('hardsub-unpin'));
      el.pause();
      el.playbackRate = wasRate;
      el.muted = wasMuted;
      if (toStart) el.currentTime = startAt;
      w.__hardsubScan = null;
    };
    el.muted = true;
    el.playbackRate = rate;
    void el.play().catch(() => {});
    const timer = setInterval(() => {
      // Some pages reset the rate or pause on their own: force it back on every tick.
      ticks++;
      if (el.playbackRate !== cur) {
        resets++;
        el.playbackRate = cur;
      }
      if (el.paused && !el.ended) void el.play().catch(() => {});
      let ahead = 0;
      for (let i = 0; i < el.buffered.length; i++) {
        if (el.buffered.start(i) <= el.currentTime && el.buffered.end(i) >= el.currentTime)
          ahead = el.buffered.end(i) - el.currentTime;
      }
      bufSum += ahead;
      // Keep at least 1.5 real seconds of buffered video ahead. If the buffer already reaches the end, run at full rate.
      const bufferWant =
        el.currentTime + ahead >= endAt - 0.3 ? rate : Math.max(1, Math.min(rate, Math.floor((ahead / 1.5) * 2) / 2));
      if (bufferWant < rate) slowTicks++;
      // The OCR cap applies the same way, on top: whichever is lower wins.
      const want = Math.min(bufferWant, ocrCap);
      if (ocrCap < bufferWant) ocrSlowTicks++;
      if (want !== cur) {
        cur = want;
        el.playbackRate = cur;
      }
      if (!moving) {
        if (el.currentTime - startAt > 0.05) moving = true;
        else if (performance.now() - began > 1500) {
          // This element is not moving: most likely a preloaded or hidden video.
          restore(false);
          if (wasPaused === false) void el.play().catch(() => {});
          if (idx + 1 < cands.length) drive(idx + 1);
          return;
        } else return; // do not report the clock until the video has moved
      }
      // The video looped back to the start, or reached the end.
      const wrapped = el.currentTime + 1 < last;
      // The page moved to another video: the element left the page, or it plays another source at another URL (both
      // must change, so a player swapping its source for the same video, say after a stall, does not end the scan).
      // A clock that jumps back at the same address is not a move, even with a new source (a mid-roll ad, a rebuilt
      // MediaSource): it ends the scan as a wrap, and the video is seeked back to where the user was (rule 7).
      const srcChanged = el.currentSrc !== startSrc;
      const hrefChanged = location.href !== startHref;
      const detached = !el.isConnected;
      const moved = detached || (srcChanged && hrefChanged) || (wrapped && hrefChanged);
      const done = moved || wrapped || el.currentTime >= endAt || el.ended;
      if (done)
        why = moved
          ? `the page moved to another video (${detached ? 'the video element left the page' : [srcChanged && 'the video source changed', hrefChanged && 'the page address changed', wrapped && `the clock jumped back from second ${last.toFixed(1)} to second ${el.currentTime.toFixed(1)}`].filter(Boolean).join(', ')}); the scan ends at second ${last.toFixed(1)}`
          : wrapped
            ? `the video clock jumped back from second ${last.toFixed(1)} to second ${el.currentTime.toFixed(1)} (the page reloaded or looped the video${srcChanged ? ', or played another source such as an ad' : ''})`
            : el.ended
              ? 'the video ended'
              : 'the requested seconds were scanned';
      const nowWall = performance.now();
      const realRate =
        nowWall > lastWall ? Math.max(0, (el.currentTime - lastT) / ((nowWall - lastWall) / 1000)) : rate;
      // After a move the clock belongs to the other video: it must not extend the scanned span.
      if (!moved) {
        lastT = el.currentTime;
        lastWall = nowWall;
        last = Math.max(last, el.currentTime);
      }
      void send(
        last,
        moved ? 0 : Math.min(cur, realRate),
        done,
        done ? note() : undefined,
        done ? holeSpans : undefined,
        moved,
      );
      if (done) restore(!moved);
    }, 50);
    w.__hardsubScan = {
      stop: () => {
        void send(last, 0, true, note(), holeSpans);
        restore(true);
      },
      // C-04: the most this scan may run at, between 1x and the requested rate. Takes effect on the next tick.
      cap: (c: number) => {
        if (!Number.isFinite(c)) return;
        ocrCap = Math.max(Math.min(1, rate), Math.min(rate, c));
        lowestCap = Math.min(lowestCap, ocrCap);
      },
    };
  };
  drive(0);
  return { score: scoreOf(best), info, href };
}

/**
 * Runs in the video page's own JavaScript world. Many players reset the rate to 1x whenever it changes.
 * This sets the rate with the browser's native setter, then shadows playbackRate on that element so the
 * page's own rate changes are ignored until the scan finishes.
 */
export function pagePin(rate: number): string {
  const v = document.querySelector('video[data-hardsub-scan]') as HTMLVideoElement | null;
  if (!v) return 'no marked video element';
  const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  if (!d?.set || !d.get) return 'native playbackRate setter unavailable';
  d.set.call(v, rate);
  Object.defineProperty(v, 'playbackRate', { configurable: true, get: () => d.get!.call(v), set: () => {} });
  v.addEventListener(
    'hardsub-unpin',
    () => {
      delete (v as any).playbackRate;
      d.set!.call(v, 1);
    },
    { once: true },
  );
  return 'rate pinned';
}

/**
 * Runs in the video page, in the same world as `pageScan`. Caps the running scan's rate (C-04): the scan driver lowers
 * it while the OCR queue is long and raises it when the queue is short. Returns what happened, for the diagnostic line.
 */
export function pageScanCap(cap: number): string {
  const s = (window as any).__hardsubScan;
  if (typeof s?.cap !== 'function') return 'no scan running';
  s.cap(cap);
  return 'capped';
}

/**
 * Runs in the video page, in the same world as `pageScan`. Takes the scan mark off every video of the frame unless a
 * scan is driving one (that scan takes its own mark off when it puts the video back). The scan driver calls it on every
 * exit, so a mark put before the capture never outlives the scan, even when the scan failed before the page started.
 */
export function pageScanUnmark(): string {
  if ((window as any).__hardsubScan) return 'scan running';
  const marked = document.querySelectorAll('video[data-hardsub-scan]');
  marked.forEach((m) => m.removeAttribute('data-hardsub-scan'));
  return `unmarked ${marked.length}`;
}

export function pageScanStop(): void {
  (window as any).__hardsubScan?.stop();
}
