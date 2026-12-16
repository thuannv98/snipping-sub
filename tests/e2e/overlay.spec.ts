import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import type { OverlayCuesMsg, OverlayMsg, OverlayReply } from '../../lib/overlay-protocol';
import type { Cue, RegionFrac } from '../../lib/types';
import { startServer, type MockServer } from './helpers';

/**
 * The overlay content script as shipped: the built `content-scripts/overlay.js` (see global-setup.ts) is added to a
 * mock page with a stub `chrome.runtime`, and messages are delivered to its `onMessage` listener the way
 * `chrome.tabs.sendMessage` would.
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/overlay.js', import.meta.url));

/** `v` is the watched video, with a paused preloaded `decoy` underneath it (like Douyin). */
const PAGE = `<!doctype html><style>
body { margin: 0; height: 3000px; }
#wrap { position: relative; width: 80vw; margin: 40px auto; }
video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
#decoy { position: absolute; left: 0; top: 0; }
#v { position: relative; z-index: 1; }
</style>
<div id=wrap><video id=decoy src=/v.mp4?d muted preload=auto></video><video id=v src=/v.mp4 muted></video></div>`;

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

/** Cue k covers [2k + 0.5, 2k + 1.7), leaving 0.8 s gaps. 20 cues over the 40 s test video. */
const CUES: Cue[] = Array.from({ length: 20 }, (_, k) => ({
  start: 2 * k + 0.5,
  end: 2 * k + 1.7,
  source: `source ${k}`,
  text: `line ${k}`,
}));

/** What the overlay should show at time `t` (linear scan, independent of the code under test). */
function expected(t: number, cues: Cue[] = CUES, lead = 0): string {
  return cues.find((c) => c.start <= t + lead && t + lead < c.end)?.text ?? '';
}

/**
 * Record listeners, resize observers and pending frame callbacks, so the teardown test can check nothing is left.
 * Installed before any page script runs.
 */
function instrument(): void {
  const w = window as any;
  const listeners: { target: EventTarget; type: string; fn: unknown; capture: boolean }[] = [];
  const cap = (o: unknown) => (typeof o === 'boolean' ? o : !!(o as { capture?: boolean } | undefined)?.capture);
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, fn: any, o?: any) {
    if (fn && !listeners.some((l) => l.target === this && l.type === type && l.fn === fn && l.capture === cap(o)))
      listeners.push({ target: this, type, fn, capture: cap(o) });
    return add.call(this, type, fn, o);
  };
  EventTarget.prototype.removeEventListener = function (this: EventTarget, type: string, fn: any, o?: any) {
    const i = listeners.findIndex((l) => l.target === this && l.type === type && l.fn === fn && l.capture === cap(o));
    if (i >= 0) listeners.splice(i, 1);
    return remove.call(this, type, fn, o);
  };
  const observing = new Set<ResizeObserver>();
  const RO = window.ResizeObserver;
  w.ResizeObserver = class extends RO {
    override observe(t: Element, o?: ResizeObserverOptions) {
      observing.add(this);
      super.observe(t, o);
    }
    override disconnect() {
      observing.delete(this);
      super.disconnect();
    }
  };
  const pending = new Set<string>();
  const proto = HTMLVideoElement.prototype as any;
  const rvfc = proto.requestVideoFrameCallback;
  const cvfc = proto.cancelVideoFrameCallback;
  if (rvfc)
    proto.requestVideoFrameCallback = function (cb: (...a: unknown[]) => void) {
      const id: number = rvfc.call(this, (...a: unknown[]) => {
        pending.delete(`v${id}`);
        cb(...a);
      });
      pending.add(`v${id}`);
      return id;
    };
  if (cvfc)
    proto.cancelVideoFrameCallback = function (id: number) {
      pending.delete(`v${id}`);
      return cvfc.call(this, id);
    };
  const raf = window.requestAnimationFrame;
  const caf = window.cancelAnimationFrame;
  window.requestAnimationFrame = (cb) => {
    const id = raf((t) => {
      pending.delete(`a${id}`);
      cb(t);
    });
    pending.add(`a${id}`);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    pending.delete(`a${id}`);
    caf(id);
  };
  w.__leaks = () => ({
    listeners: listeners.map((l) => `${(l.target as any).constructor?.name}:${l.type}`).sort(),
    observers: observing.size,
    pendingFrames: pending.size,
  });
}

/** Open the page, wait for both videos, then load the built content script with a stub `chrome.runtime`. */
async function openWithOverlay(page: Page, server: MockServer, noFrameCallback = false): Promise<void> {
  if (noFrameCallback)
    await page.addInitScript(() => {
      // A browser without requestVideoFrameCallback: the overlay falls back to requestAnimationFrame.
      delete (HTMLVideoElement.prototype as any).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as any).cancelVideoFrameCallback;
    });
  await page.addInitScript(instrument);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.url);
  await page.waitForFunction(() =>
    ['v', 'decoy'].every((id) => (document.getElementById(id) as HTMLVideoElement).readyState >= 2),
  );
  await page.evaluate(() => {
    const w = window as any;
    const listeners: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown)[] = [];
    w.chrome = {
      runtime: {
        id: 'test-extension',
        // The service worker's answer to overlay-lookup: tests set `__saved` (URL -> cues message).
        sendMessage: async (m: { type?: string; url?: string }) =>
          m.type === 'overlay-lookup' ? (w.__saved?.[m.url!] ?? null) : undefined,
        onMessage: {
          addListener: (fn: any) => listeners.push(fn),
          removeListener: (fn: any) => listeners.splice(listeners.indexOf(fn), 1),
        },
      },
    };
    w.__deliver = (msg: unknown) => {
      let reply: unknown;
      for (const fn of listeners) fn(msg, {}, (r) => (reply = r));
      return reply;
    };
  });
  await page.addScriptTag({ path: SCRIPT });
}

function send(page: Page, msg: OverlayMsg): Promise<OverlayReply> {
  return page.evaluate((m) => (window as any).__deliver(m), msg);
}

/** Text the user sees: empty when the overlay is missing or hidden. */
function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return '';
    return host.shadowRoot?.querySelector('.box')?.textContent ?? '';
  });
}

/** Pause `v` at `t` and wait for the seek to finish. */
async function seekPaused(page: Page, t: number): Promise<void> {
  await page.evaluate(async (t) => {
    const v = document.getElementById('v') as HTMLVideoElement;
    v.pause();
    // Removed explicitly (not `once`) so the listener tracker of the teardown tests sees it go.
    let onSeeked = () => {};
    const done = new Promise<void>((r) => (onSeeked = r));
    v.addEventListener('seeked', onSeeked);
    v.currentTime = t;
    await done;
    v.removeEventListener('seeked', onSeeked);
  }, t);
}

function play(page: Page, from: number, rate = 1): Promise<void> {
  return page.evaluate(
    async ([from, rate]) => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.currentTime = from;
      v.playbackRate = rate;
      await v.play();
    },
    [from, rate] as const,
  );
}

/** Boxes in viewport pixels: the video, the subtitle region on it, and the visible overlay box. */
function boxes(page: Page, region: RegionFrac) {
  return page.evaluate((region) => {
    const v = document.getElementById('v')!.getBoundingClientRect();
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
    const o = host.shadowRoot!.querySelector('.box')!.getBoundingClientRect();
    const r = { top: v.top + region.y * v.height, bottom: v.top + (region.y + region.h) * v.height };
    const pick = (b: DOMRect) => ({ left: b.left, top: b.top, right: b.right, bottom: b.bottom });
    return { video: pick(v), overlay: pick(o), region: r };
  }, region);
}

const cuesMsg = (cueLeadSeconds = 0, cues = CUES): OverlayCuesMsg => ({
  type: 'overlay-cues',
  cues,
  region: REGION,
  cueLeadSeconds,
});

test.describe('translation overlay', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test.beforeEach(async ({ page }) => {
    await openWithOverlay(page, server);
  });

  test('shows the right cue at preset times and nothing in the gaps', async ({ page }) => {
    await seekPaused(page, 0.6);
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    for (const t of [0.6, 0.2, 1.8, 2.6, 15.0, 15.69, 15.75, 27.4, 39.9, 38.6]) {
      await seekPaused(page, t);
      await expect.poll(() => shown(page), { message: `at ${t} s` }).toBe(expected(t));
    }
    // cueLeadSeconds shows the next cue that much earlier.
    expect(await send(page, cuesMsg(0.2))).toEqual({ ok: true });
    for (const t of [0.35, 1.45, 2.32]) {
      await seekPaused(page, t);
      await expect.poll(() => shown(page), { message: `at ${t} s with 0.2 s lead` }).toBe(expected(t, CUES, 0.2));
    }
    // Placed on the watched video, just above the subtitle region, not over it.
    await seekPaused(page, 0.6);
    const b = await boxes(page, REGION);
    expect(b.overlay.bottom).toBeLessThanOrEqual(b.region.top + 0.5);
    expect(b.overlay.top).toBeGreaterThanOrEqual(b.video.top - 0.5);
  });

  test('after a seek the right cue shows within 100 ms', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 3);
    for (const target of [20.9, 6.9, 33.1, 1.0, 11.2]) {
      const ms = await page.evaluate(
        ([target, want]) =>
          new Promise<number>((resolve) => {
            const v = document.getElementById('v') as HTMLVideoElement;
            const read = () => {
              const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
              return host && host.style.display !== 'none'
                ? (host.shadowRoot?.querySelector('.box')?.textContent ?? '')
                : '';
            };
            const t0 = performance.now();
            v.currentTime = target;
            const check = () => {
              if (read() === want) resolve(performance.now() - t0);
              else if (performance.now() - t0 > 2000) resolve(Infinity);
              else setTimeout(check, 2);
            };
            check();
          }),
        [target, expected(target)] as const,
      );
      expect(ms, `seek to ${target} s`).toBeLessThan(100);
    }
  });

  test('stays on the right cue at 2x playback', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 0, 2);
    // Sample on every animation frame for 4 s of wall time, comparing with the cue list in the page.
    const r = await page.evaluate(
      (cues) =>
        new Promise<{ samples: number; bad: string[]; maxT: number }>((resolve) => {
          const v = document.getElementById('v') as HTMLVideoElement;
          const host = () => document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
          const bad: string[] = [];
          let samples = 0;
          const t0 = performance.now();
          const step = () => {
            const t = v.currentTime;
            const h = host();
            const text =
              h && h.style.display !== 'none' ? (h.shadowRoot?.querySelector('.box')?.textContent ?? '') : '';
            // Skip frames within 0.1 s of a cue edge: the clock moves between the overlay's read and this one.
            const nearEdge = cues.some((c) => Math.abs(t - c.start) < 0.1 || Math.abs(t - c.end) < 0.1);
            if (!nearEdge) {
              samples++;
              const want = cues.find((c) => c.start <= t && t < c.end)?.text ?? '';
              if (text !== want) bad.push(`${t.toFixed(3)}: "${text}" instead of "${want}"`);
            }
            if (performance.now() - t0 < 4000) requestAnimationFrame(step);
            else resolve({ samples, bad, maxT: t });
          };
          requestAnimationFrame(step);
        }),
      CUES,
    );
    expect(await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).playbackRate)).toBe(2);
    expect(r.maxT).toBeGreaterThan(6); // really ran at about 2x
    expect(r.samples).toBeGreaterThan(60);
    expect(r.bad).toEqual([]);
  });

  test('keeps the text while paused', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 20.55);
    await expect.poll(() => shown(page)).toBe('line 10');
    await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).pause());
    const t = await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).currentTime);
    await page.waitForTimeout(1000);
    expect(await shown(page)).toBe(expected(t));
    expect(await shown(page)).toBe('line 10');
  });

  test('stays inside the video box after window resizes and scrolling', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 0.6);
    await expect.poll(() => shown(page)).toBe('line 0');
    const inside = async (label: string) => {
      // Placement runs on the next animation frame after the resize or scroll event.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const b = await boxes(page, REGION);
      const msg = `${label}: ${JSON.stringify(b)}`;
      expect(b.overlay.left, msg).toBeGreaterThanOrEqual(b.video.left - 0.5);
      expect(b.overlay.right, msg).toBeLessThanOrEqual(b.video.right + 0.5);
      expect(b.overlay.top, msg).toBeGreaterThanOrEqual(b.video.top - 0.5);
      expect(b.overlay.bottom, msg).toBeLessThanOrEqual(b.video.bottom + 0.5);
      expect(b.overlay.bottom, msg).toBeLessThanOrEqual(b.region.top + 0.5);
    };
    await inside('initial');
    for (const [width, height] of [
      [800, 600],
      [480, 800],
      [1600, 900],
      [1024, 700],
    ] as const) {
      await page.setViewportSize({ width, height });
      await inside(`${width}x${height}`);
    }
    await page.evaluate(() => window.scrollBy(0, 150));
    await inside('scrolled 150 px');
  });

  test('takes a new cue list without a reload, and the shortcut toggles it', async ({ page }) => {
    const scanned = CUES.map(({ start, end, source }) => ({ start, end, source }));
    await seekPaused(page, 4.6);
    expect(await send(page, cuesMsg(0, scanned))).toEqual({ ok: true });
    expect(await shown(page)).toBe(''); // no translation yet
    const translated = CUES.map((c) => ({ ...c, text: `translated ${c.source}` }));
    expect(await send(page, cuesMsg(0, translated))).toEqual({ ok: true });
    await expect.poll(() => shown(page)).toBe('translated source 2');
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);

    await page.keyboard.press('Alt+Shift+KeyT');
    expect(await shown(page)).toBe('');
    await seekPaused(page, 6.6);
    expect(await shown(page)).toBe('');
    await page.keyboard.press('Alt+Shift+KeyT');
    await expect.poll(() => shown(page)).toBe('translated source 3');
  });

  test('teardown leaves no element or listener behind', async ({ page }) => {
    const before = await page.evaluate(() => (window as any).__leaks());
    for (let round = 0; round < 2; round++) {
      expect(await send(page, cuesMsg())).toEqual({ ok: true });
      await play(page, 0.6);
      await expect.poll(() => shown(page)).not.toBe('');
      const during = await page.evaluate(() => (window as any).__leaks());
      expect(during.listeners.length).toBeGreaterThan(before.listeners.length);
      expect(during.observers).toBeGreaterThan(0);

      expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true });
      // Let any frame callback already queued run out.
      await page.waitForTimeout(100);
      const after = await page.evaluate(() => (window as any).__leaks());
      expect(after).toEqual(before);
      expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
    }
    expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true }); // removing twice is harmless
  });

  test('follows the page to another video and back without a reload', async ({ page }) => {
    const home = new URL(server.url);
    const key = home.origin + home.pathname;
    await seekPaused(page, 4.6);
    expect(await send(page, { ...cuesMsg(), episodeKey: key })).toEqual({ ok: true });
    await expect.poll(() => shown(page)).toBe('line 2');

    // Another video, nothing saved for it: the old cues go away.
    await page.evaluate(() => history.pushState(null, '', '/other-video'));
    await expect.poll(() => shown(page), { timeout: 3000 }).toBe('');
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);

    // Back on the first video: its saved translation comes back from the service worker.
    await page.evaluate(([url, msg]) => ((window as any).__saved = { [url]: msg }), [
      home.href,
      {
        ...cuesMsg(
          0,
          CUES.map((c) => ({ ...c, text: `saved ${c.source}` })),
        ),
        episodeKey: key,
      },
    ] as const);
    await page.evaluate((path) => history.pushState(null, '', path), home.pathname);
    await expect.poll(() => shown(page), { timeout: 3000 }).toBe('saved source 2');
  });

  test('reports when there is no video to draw on', async ({ page }) => {
    await page.evaluate(() => document.querySelectorAll('video').forEach((v) => v.remove()));
    expect(await send(page, cuesMsg())).toEqual({ ok: false, reason: 'no-video' });
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
  });
});

test.describe('translation overlay without requestVideoFrameCallback', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('follows the clock with requestAnimationFrame and tears down cleanly', async ({ page }) => {
    await openWithOverlay(page, server, true);
    expect(await page.evaluate(() => 'requestVideoFrameCallback' in HTMLVideoElement.prototype)).toBe(false);
    const before = await page.evaluate(() => (window as any).__leaks());
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    for (const t of [0.6, 1.8, 15.0, 39.9]) {
      await seekPaused(page, t);
      await expect.poll(() => shown(page), { message: `at ${t} s` }).toBe(expected(t));
    }
    await play(page, 8.3);
    await expect.poll(() => shown(page)).toBe('line 4');
    expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => (window as any).__leaks())).toEqual(before);
  });
});
