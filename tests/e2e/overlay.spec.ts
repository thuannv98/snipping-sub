import { expect, test, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createEditSaver } from '../../lib/cue-edit';
import { createJob } from '../../lib/job';
import type {
  OverlayCuesMsg,
  OverlayMsg,
  OverlayReply,
  OverlayToggleMsg,
  OverlayToggleReply,
} from '../../lib/overlay-protocol';
import { createStore, DEFAULT_CAPTION_STYLE, episodeKey, MemoryStorage } from '../../lib/store';
import { changeEpisodeOffset, leadWithOffset, type EpisodeOffsetMsg } from '../../lib/timing-offset';
import { translateCues } from '../../lib/translate';
import type { Cue, Episode, JobState, RegionFrac } from '../../lib/types';
import { openShadowRoots, startServer, type MockServer } from './helpers';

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
        // The service worker's answer to overlay-lookup: tests set `__saved` (URL -> cues message). Edits are
        // recorded in `__edits` and answered with `__editReply` (default: saved).
        sendMessage: async (m: { type?: string; url?: string }) => {
          if (m.type === 'overlay-lookup') return w.__saved?.[m.url!] ?? null;
          if (m.type === 'overlay-diag') return void (w.__diag ??= []).push((m as { line: string }).line);
          if (m.type === 'overlay-edit') {
            (w.__edits ??= []).push(m);
            return w.__editReply ?? { ok: true };
          }
          return undefined;
        },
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
  await openShadowRoots(page);
  await page.addScriptTag({ path: SCRIPT });
}

function send(page: Page, msg: OverlayMsg): Promise<OverlayReply> {
  return page.evaluate((m) => (window as any).__deliver(m), msg);
}

/** Sends `overlay-toggle`, as the service worker does for the `toggle-overlay` command. */
function toggleMsg(page: Page): Promise<OverlayToggleReply> {
  const msg: OverlayToggleMsg = { type: 'overlay-toggle' };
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

  test('takes a new cue list without a reload, and the toggle command hides and shows it', async ({ page }) => {
    const scanned = CUES.map(({ start, end, source }) => ({ start, end, source }));
    await seekPaused(page, 4.6);
    expect(await send(page, cuesMsg(0, scanned))).toEqual({ ok: true });
    expect(await shown(page)).toBe(''); // no translation yet
    const translated = CUES.map((c) => ({ ...c, text: `translated ${c.source}` }));
    expect(await send(page, cuesMsg(0, translated))).toEqual({ ok: true });
    await expect.poll(() => shown(page)).toBe('translated source 2');
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);

    // The `toggle-overlay` command, as the service worker relays it (lib/commands.ts).
    expect(await toggleMsg(page)).toEqual({ ok: true, visible: false });
    expect(await shown(page)).toBe('');
    await seekPaused(page, 6.6);
    expect(await shown(page)).toBe('');
    expect(await toggleMsg(page)).toEqual({ ok: true, visible: true });
    await expect.poll(() => shown(page)).toBe('translated source 3');
  });

  test('the toggle command with nothing drawn says so, and the old page key does nothing', async ({ page }) => {
    expect(await toggleMsg(page)).toEqual({ ok: false, reason: 'no-overlay' });
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    // Alt+Shift+T used to be caught here. The key now belongs to Chrome (manifest `commands`), so the page gets it
    // untouched and the line stays.
    await page.evaluate(() => {
      const w = window as any;
      w.__pageKeys = [];
      window.addEventListener('keydown', (e) => {
        if (e.code === 'KeyT') w.__pageKeys.push(`${e.code}:${e.defaultPrevented}`);
      });
    });
    await page.keyboard.press('Alt+Shift+KeyT');
    expect(await page.evaluate(() => (window as any).__pageKeys)).toEqual(['KeyT:false']);
    expect(await shown(page)).toBe('line 2');
  });

  test('a timing offset changed in the popup moves the line on screen without a reload', async ({ page }) => {
    // The service worker's side as shipped (lib/timing-offset.ts): stored through updateEpisode, then the saved cues
    // are sent again with the offset folded into the lead, the way `lookupOverlay` in entrypoints/background.ts does.
    const url = 'https://www.douyin.com/video/7412345678901234567';
    const key = episodeKey(url);
    const store = createStore(new MemoryStorage());
    await store.putEpisode({
      key,
      url,
      site: 'https://www.douyin.com',
      scannedAt: 1,
      videoSeconds: 40,
      scanRate: 8,
      holes: [],
      cues: CUES,
    });
    const refresh = async () => {
      const episode = (await store.getEpisode(key))!;
      const msg: OverlayCuesMsg = {
        type: 'overlay-cues',
        cues: episode.cues,
        region: REGION,
        cueLeadSeconds: leadWithOffset(0, episode),
      };
      expect(await send(page, msg)).toEqual({ ok: true });
    };
    const offset = async (change: Partial<EpisodeOffsetMsg>) => {
      const msg: EpisodeOffsetMsg = { to: 'bg', type: 'episode-offset', tabId: 1, ...change };
      return changeEpisodeOffset(msg, { store, tabUrl: async () => url, keyOf: episodeKey, refresh });
    };

    await seekPaused(page, 4.6);
    await refresh();
    await expect.poll(() => shown(page)).toBe('line 2');
    // Later by 0.5 s: line 2 now starts at 5.0 s, so 4.6 s falls in the gap.
    expect(await offset({ deltaMs: 500 })).toEqual({ result: 'ok', offsetMs: 500 });
    await expect.poll(() => shown(page)).toBe('');
    // Later by 1.0 s: the line before is still up.
    expect(await offset({ deltaMs: 500 })).toEqual({ result: 'ok', offsetMs: 1000 });
    await expect.poll(() => shown(page)).toBe('line 1');
    expect(await offset({ reset: true })).toEqual({ result: 'ok', offsetMs: 0 });
    await expect.poll(() => shown(page)).toBe('line 2');
    // Earlier by 2.0 s: the next line is up.
    for (let i = 0; i < 4; i++) await offset({ deltaMs: -500 });
    await expect.poll(() => shown(page)).toBe('line 3');
    expect((await store.getEpisode(key))!.offsetMs).toBe(-2000);
    // Stored times untouched, one overlay, and the clock still drives it: playing on shows the following line.
    expect((await store.getEpisode(key))!.cues[3]!.start).toBe(6.5);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 4');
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

  test('with no video on the page, keeps the cues pending and says why', async ({ page }) => {
    await page.evaluate(() => document.querySelectorAll('video').forEach((v) => v.remove()));
    expect(await send(page, cuesMsg())).toEqual({
      ok: true,
      pending: true,
      videos: '0 video elements: 0 shown, 0 in view, 0 with metadata (readyState >= 1), 0 all three; page visible',
    });
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
  });
});

/** Diagnostic lines the content script sent (`overlay-diag`). */
function diagLines(page: Page): Promise<string[]> {
  return page.evaluate(() => ((window as any).__diag as string[] | undefined) ?? []);
}

/**
 * The first M3 run on Douyin: the cues came when no video qualified (the cause is unknown: unloaded, no metadata,
 * hidden). The overlay must wait for the video and the run must still end ready.
 */
test.describe('overlay waits for a video that is not there yet', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test.beforeEach(async ({ page }) => {
    await openWithOverlay(page, server);
    // Only `v` counts: the decoy is hidden. `v` loses its source, so it has no metadata (readyState 0).
    await page.evaluate(() => {
      (document.getElementById('decoy') as HTMLVideoElement).style.display = 'none';
      const v = document.getElementById('v') as HTMLVideoElement;
      v.removeAttribute('src');
      v.load();
    });
    expect(await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).readyState)).toBe(0);
  });

  test('a video without metadata: the run ends ready, the overlay attaches once it loads', async ({ page }) => {
    const before = await page.evaluate(() => (window as any).__leaks());
    const store = createStore(new MemoryStorage());
    const key = episodeKey(server.url);
    await store.putEpisode({
      key,
      url: server.url,
      site: new URL(server.url).origin,
      scannedAt: 1,
      videoSeconds: 40,
      scanRate: 8,
      holes: [],
      cues: CUES,
      translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
    });
    await store.putRegion(server.url, REGION);
    await store.putSettings({ cueLeadSeconds: 0 });
    const replies: OverlayReply[] = [];
    const states: JobState[] = [];
    // The service worker's part as in entrypoints/background.ts: a pending reply is not an error.
    const job = createJob({
      store,
      session: { load: async () => undefined, save: async () => {} },
      broadcast: (st) => void states.push(st),
      scan: async () => {
        throw new Error('no scan expected');
      },
      cleanupScan: async () => {},
      translate: async () => {
        throw new Error('no translation expected');
      },
      showOverlay: async (_tab, msg) => {
        const reply = await send(page, msg);
        replies.push(reply);
        if (!reply.ok) throw new Error(reply.reason);
        return { pending: !!reply.pending };
      },
    });
    await job.start({ tabId: 1, url: server.url });
    await job.settled();
    expect(replies).toEqual([
      {
        ok: true,
        pending: true,
        videos: '2 video elements: 1 shown, 1 in view, 1 with metadata (readyState >= 1), 0 all three; page visible',
      },
    ]);
    expect(states.at(-1)).toMatchObject({ phase: 'ready', overlayPending: true });
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
    // Waiting: the page's media events are watched.
    const during = await page.evaluate(() => (window as any).__leaks());
    expect(during.listeners.length).toBeGreaterThan(before.listeners.length);

    // The video loads a few seconds later.
    await page.waitForTimeout(2000);
    await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.src = '/v.mp4';
      v.load();
    });
    await expect.poll(() => page.locator('[data-hardsub-overlay]').count(), { timeout: 5000 }).toBe(1);
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    const lines = await diagLines(page);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^Overlay: no video qualified when the cues came \(2 video elements: .*0 all three; page visible\); attached after [2-6]\.\d s/,
    );
  });

  test('a hidden video: attaches when it is shown, at the next tick', async ({ page }) => {
    await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.style.display = 'none';
      v.src = '/v.mp4';
      v.load();
    });
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 1);
    const reply = await send(page, cuesMsg());
    expect(reply).toMatchObject({ ok: true, pending: true });
    expect((reply as { videos: string }).videos).toContain('0 shown');
    await page.waitForTimeout(1500);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
    await page.evaluate(() => ((document.getElementById('v') as HTMLVideoElement).style.display = ''));
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page), { timeout: 3000 }).toBe('line 3');
    expect((await diagLines(page))[0]).toMatch(/attached after/);
  });

  test('a video that never comes: gives up after the bound, leaving no listener behind', async ({ page }) => {
    const before = await page.evaluate(() => (window as any).__leaks());
    // Fake the clock from here on (the follower reads Date.now; its tick keeps running on the real timer).
    await page.clock.install();
    expect(await send(page, cuesMsg())).toMatchObject({ ok: true, pending: true });
    const during = await page.evaluate(() => (window as any).__leaks());
    expect(during.listeners.length).toBeGreaterThan(before.listeners.length);
    await page.waitForTimeout(1200);
    expect(await diagLines(page)).toEqual([]);

    await page.clock.fastForward(61_000);
    await expect.poll(() => diagLines(page), { timeout: 3000 }).toHaveLength(1);
    expect((await diagLines(page))[0]).toMatch(
      /^Overlay: no video qualified when the cues came \(.*\); gave up after 6\d\.\d s \(6\d\.\d s visible, \d+ tries\); at the end: 2 video elements: .*0 all three; page visible\.$/,
    );
    const after = await page.evaluate(() => (window as any).__leaks());
    expect(after).toEqual(before);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);

    // Given up: a video that loads now is not drawn on (the popup's button shows the translation again).
    await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.src = '/v.mp4';
      v.load();
    });
    await page.waitForTimeout(1500);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
    expect(await diagLines(page)).toHaveLength(1);
    // A new push draws at once.
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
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

/** The edit field inside the overlay, as the test sees it. */
function editor(page: Page) {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    const input = host?.shadowRoot?.querySelector('input.edit') as HTMLInputElement | null;
    return input ? { value: input.value, focused: host!.shadowRoot!.activeElement === input } : null;
  });
}

function paused(page: Page): Promise<boolean> {
  return page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).paused);
}

function edits(page: Page): Promise<Array<{ type: string; url: string; episodeKey?: string; edit: unknown }>> {
  return page.evaluate(() => (window as any).__edits ?? []);
}

/** Records the keys page scripts see (listeners on window and document, both phases), like a site's shortcuts. */
function watchPageKeys(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as any;
    w.__pageKeys = [];
    const rec = (e: KeyboardEvent) => w.__pageKeys.push(`${e.type}:${e.key}`);
    for (const type of ['keydown', 'keyup', 'keypress']) {
      document.addEventListener(type, rec as EventListener);
      window.addEventListener(type, rec as EventListener);
    }
  });
}

/** Replaces the text of the open edit field the way a user would: select all, then type. */
async function retype(page: Page, text: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+KeyA');
  await page.keyboard.type(text);
}

/**
 * Fake OpenAI-style provider: answers every numbered line `N. <source>` with `N. mới N`, streamed. Records the user
 * message of each request.
 */
async function startFakeProvider(): Promise<{ baseUrl: string; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const user: string = JSON.parse(raw).messages[1].content;
      asked.push(user);
      const lines = [...user.matchAll(/^(\d+)\. /gm)].map((m) => `${m[1]}. mới ${m[1]}`).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: lines } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  return {
    baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`,
    asked,
    close: () => new Promise<void>((ok) => srv.close(() => ok())),
  };
}

test.describe('editing a translated line (B-06)', () => {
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

  test('E opens the line on screen, Enter saves it, and seeking away and back shows the edit', async ({ page }) => {
    const key = episodeKey(server.url);
    expect(await send(page, { ...cuesMsg(), episodeKey: key })).toEqual({ ok: true });
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await watchPageKeys(page);

    await page.keyboard.press('e');
    expect(await editor(page)).toEqual({ value: 'line 2', focused: true });
    expect(await paused(page)).toBe(true);
    await retype(page, 'Đã sửa dòng hai');
    expect((await editor(page))?.value).toBe('Đã sửa dòng hai');
    await page.keyboard.press('Enter');

    expect(await editor(page)).toBeNull();
    expect(await shown(page)).toBe('Đã sửa dòng hai');
    expect(await paused(page)).toBe(false); // it was playing, so it plays again
    expect(await edits(page)).toEqual([
      {
        to: 'bg',
        type: 'overlay-edit',
        url: server.url,
        episodeKey: key,
        edit: { start: 4.5, end: 5.7, source: 'source 2', text: 'Đã sửa dòng hai', index: 2 },
      },
    ]);
    // No key typed into the field, nor the E that opened it, reached the page's own key handlers.
    expect(await page.evaluate(() => (window as any).__pageKeys)).toEqual([]);

    await seekPaused(page, 10.6);
    await expect.poll(() => shown(page)).toBe('line 5');
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('Đã sửa dòng hai');
  });

  test('Esc saves nothing and playback resumes', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    await page.keyboard.press('e');
    expect(await paused(page)).toBe(true);
    await retype(page, 'không lưu');
    await page.keyboard.press('Escape');
    expect(await editor(page)).toBeNull();
    expect(await paused(page)).toBe(false);
    expect(await edits(page)).toEqual([]);
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    // Enter without a change, and an emptied line, save nothing either.
    await page.keyboard.press('e');
    await page.keyboard.press('Enter');
    await page.keyboard.press('e');
    await retype(page, ' ');
    await page.keyboard.press('Enter');
    expect(await edits(page)).toEqual([]);
    expect(await shown(page)).toBe('line 3');
  });

  test('Tab or a click elsewhere saves and closes the field; a press on the editor itself keeps it', async ({
    page,
  }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button id=elsewhere>x</button>'));
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await watchPageKeys(page);

    await page.keyboard.press('e');
    await retype(page, 'qua Tab');
    await page.keyboard.press('Tab');
    expect(await editor(page)).toBeNull();
    expect(await shown(page)).toBe('qua Tab');
    expect(await paused(page)).toBe(false);
    // The Tab, like Enter, never reached the page.
    expect(await page.evaluate(() => (window as any).__pageKeys)).toEqual([]);

    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    await page.keyboard.press('e');
    await retype(page, 'qua click');
    // A press on the editor's hint, around the field, keeps the focus in the field.
    await page.locator('[data-hardsub-overlay] .hint').click();
    expect(await editor(page)).toEqual({ value: 'qua click', focused: true });
    await page.locator('#elsewhere').click();
    await expect.poll(() => editor(page)).toBeNull();
    expect(await shown(page)).toBe('qua click');
    expect((await edits(page)).map((e) => (e.edit as { text: string }).text)).toEqual(['qua Tab', 'qua click']);
    // A Space typed now is the page's: the field is gone, so it is not typed into it.
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => (window as any).__pageKeys)).toContain('keydown: ');
  });

  test('keys and clicks made up by a page script open and save nothing', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true }));
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      host.shadowRoot!.querySelector('.box')!.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    });
    expect(await editor(page)).toBeNull();
    // Opened by the user, the field ignores a scripted Enter; the user's own Enter still saves.
    await page.keyboard.press('e');
    await retype(page, 'của người dùng');
    await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      const input = host.shadowRoot!.querySelector('input.edit') as HTMLInputElement;
      input.value = 'của trang';
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, composed: true, cancelable: true }),
      );
    });
    expect((await editor(page))?.value).toBe('của trang');
    await retype(page, 'của người dùng');
    await page.keyboard.press('Enter');
    expect((await edits(page)).map((e) => (e.edit as { text: string }).text)).toEqual(['của người dùng']);
  });

  test('typing E in a field of the page does not open the editor', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await page.evaluate(() => {
      const shadowHost = document.createElement('div');
      shadowHost.attachShadow({ mode: 'open' }).innerHTML = '<input id=inner>';
      document.body.insertAdjacentHTML(
        'afterbegin',
        '<input id=search><textarea id=comment></textarea><div id=rich contenteditable></div>',
      );
      document.body.prepend(shadowHost);
    });
    for (const sel of ['#search', '#comment', '#rich', '#inner']) {
      await page.locator(sel).click();
      await page.keyboard.type('Ee');
      expect(await editor(page), sel).toBeNull();
      expect(await paused(page), sel).toBe(false);
    }
    expect(await page.locator('#search').inputValue()).toBe('Ee');
    expect(await page.locator('#comment').inputValue()).toBe('Ee');
    expect(await page.locator('#rich').textContent()).toBe('Ee');
    expect(await page.locator('#inner').inputValue()).toBe('Ee');
    // Modified E is not the shortcut either.
    await page.locator('#search').blur();
    await page.keyboard.press('Shift+KeyE');
    await page.keyboard.press('ControlOrMeta+KeyE');
    expect(await editor(page)).toBeNull();
  });

  test('a click on the line opens it; Enter inside an input method composition does not save', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 0.6);
    await expect.poll(() => shown(page)).toBe('line 0');
    await page.locator('[data-hardsub-overlay] .box').click();
    expect(await editor(page)).toEqual({ value: 'line 0', focused: true });
    await retype(page, 'Dòng đầu tiên');
    // What a Vietnamese or Chinese input method sends when Enter commits the composed word.
    const stillOpen = await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      const input = host.shadowRoot!.querySelector('input.edit')!;
      const opts = { key: 'Enter', code: 'Enter', bubbles: true, composed: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown', { ...opts, isComposing: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { ...opts, keyCode: 229 } as KeyboardEventInit));
      return !!host.shadowRoot!.querySelector('input.edit');
    });
    expect(stillOpen).toBe(true);
    expect(await edits(page)).toEqual([]);
    await page.keyboard.press('Enter');
    expect(await shown(page)).toBe('Dòng đầu tiên');
    expect(await edits(page)).toHaveLength(1);
    expect(await paused(page)).toBe(true); // it was paused before, so it stays paused
  });

  test('a save the service worker refuses goes back to the old text', async ({ page }) => {
    await page.evaluate(() => ((window as any).__editReply = { ok: false, reason: 'no-episode' }));
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 0.6);
    await expect.poll(() => shown(page)).toBe('line 0');
    await page.keyboard.press('e');
    await retype(page, 'không lưu được');
    await page.keyboard.press('Enter');
    await expect.poll(() => shown(page)).toBe('line 0');
    expect(await edits(page)).toHaveLength(1);
  });

  test('the edit is kept in the store and survives Retranslate; other lines change', async ({ page }) => {
    const provider = await startFakeProvider();
    try {
      const store = createStore(new MemoryStorage());
      const key = episodeKey(server.url);
      const episode: Episode = {
        key,
        url: server.url,
        site: new URL(server.url).origin,
        scannedAt: 1,
        videoSeconds: 40,
        scanRate: 8,
        holes: [],
        cues: CUES,
        translation: { provider: 'openai-compatible', model: 'fake', at: 1, complete: true },
      };
      await store.putEpisode(episode);
      await store.putRegion(server.url, REGION);
      await store.putSettings({
        provider: 'openai-compatible',
        model: 'fake',
        baseUrl: provider.baseUrl,
        cueLeadSeconds: 0,
      });
      await store.putKey('openai-compatible', 'sk-fake');
      const fromStore = async (): Promise<OverlayCuesMsg> => ({
        ...cuesMsg(0, (await store.getEpisode(key))!.cues),
        episodeKey: key,
      });

      // Edit line 2 on the page; the service worker's part (lib/cue-edit.ts) saves it.
      expect(await send(page, await fromStore())).toEqual({ ok: true });
      await seekPaused(page, 4.6);
      await page.keyboard.press('e');
      await retype(page, 'Câu đã sửa');
      await page.keyboard.press('Enter');
      const [msg] = await edits(page);
      const saveEdit = createEditSaver(store);
      const m = msg as unknown as { episodeKey: string; edit: Parameters<typeof saveEdit>[1] };
      expect(await saveEdit(m.episodeKey, m.edit)).toEqual({ ok: true });

      // Reload the page and the cues from the store: the edit is there.
      await openWithOverlay(page, server);
      expect(await send(page, await fromStore())).toEqual({ ok: true });
      await seekPaused(page, 4.6);
      await expect.poll(() => shown(page)).toBe('Câu đã sửa');

      // Retranslate through the real job and translator against the fake provider.
      const states: JobState[] = [];
      const job = createJob({
        store,
        session: { load: async () => undefined, save: async () => {} },
        broadcast: (s) => void states.push(s),
        scan: async () => {
          throw new Error('no scan expected');
        },
        cleanupScan: async () => {},
        translate: (cues, settings, options) => translateCues(cues, settings, { ...options, sleep: async () => {} }),
        showOverlay: async (_tab, msg) => {
          const reply = await send(page, msg);
          if (!reply.ok) throw new Error(reply.reason);
        },
      });
      await job.start({ tabId: 1, url: server.url, mode: 'retranslate' });
      await job.settled();
      expect(states.at(-1)?.phase).toBe('ready');
      expect(provider.asked.length).toBeGreaterThan(0);
      expect(provider.asked.join('\n')).not.toMatch(/^3\. /m); // the edited line (number 3) was not sent

      const saved = (await store.getEpisode(key))!;
      expect(saved.cues[2]).toMatchObject({ text: 'Câu đã sửa', edited: true });
      expect(saved.cues.filter((c, i) => i !== 2).every((c) => /^mới \d+$/.test(c.text ?? ''))).toBe(true);
      await seekPaused(page, 4.6);
      await expect.poll(() => shown(page)).toBe('Câu đã sửa');
      await seekPaused(page, 6.6);
      await expect.poll(() => shown(page)).toBe('mới 4');
    } finally {
      await provider.close();
    }
  });
});

test.describe('an edit left open when the overlay goes away is saved to its own line and episode', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  const EDIT = { start: 4.5, end: 5.7, source: 'source 2', text: 'đang gõ dở', index: 2 };

  /** Shows the cues of the page's episode at 4.6 s, opens line 2 and types without pressing Enter. */
  async function typing(page: Page): Promise<string> {
    await openWithOverlay(page, server);
    const key = episodeKey(server.url);
    expect(await send(page, { ...cuesMsg(), episodeKey: key })).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await page.keyboard.press('e');
    await retype(page, EDIT.text);
    expect(await edits(page)).toEqual([]);
    return key;
  }

  test('the page moves to another video (single-page app): saved with the old URL and episode', async ({ page }) => {
    const key = await typing(page);
    await page.evaluate(() => history.pushState(null, '', '/other-video'));
    await expect.poll(() => edits(page), { timeout: 3000 }).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
  });

  test('cues of the next video arrive before the page tick: saved to the old episode, not carried over', async ({
    page,
  }) => {
    const key = await typing(page);
    await page.evaluate(() => history.pushState(null, '', '/other-video'));
    const other = new URL('/other-video', server.url).href;
    const next = CUES.map((c) => ({ ...c, text: `next ${c.source}` }));
    expect(await send(page, { ...cuesMsg(0, next), episodeKey: episodeKey(other) })).toEqual({ ok: true });
    await expect.poll(() => edits(page)).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
    // The new video shows its own line, untouched by the edit.
    expect(await editor(page)).toBeNull();
    await expect.poll(() => shown(page)).toBe('next source 2');
  });

  test('a scan starts: saved, and the video is not played again', async ({ page }) => {
    const key = await typing(page);
    await page.evaluate(() => document.getElementById('v')!.setAttribute('data-hardsub-scan', '1'));
    await expect.poll(() => edits(page)).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
    expect(await editor(page)).toBeNull();
    expect(await paused(page)).toBe(true);
    // The scan ends: the saved line is drawn, no edit field comes back.
    await page.evaluate(() => document.getElementById('v')!.removeAttribute('data-hardsub-scan'));
    await expect.poll(() => shown(page)).toBe(EDIT.text);
    expect(await editor(page)).toBeNull();
  });

  test('the overlay is removed: saved', async ({ page }) => {
    const key = await typing(page);
    expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true });
    await expect.poll(() => edits(page)).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
  });

  test('the page hides its video and shows another: saved, and drawn on the other video', async ({ page }) => {
    const key = await typing(page);
    await page.evaluate(() => {
      const decoy = document.getElementById('decoy') as HTMLVideoElement;
      decoy.currentTime = 4.6;
      document.getElementById('v')!.style.display = 'none';
    });
    await expect.poll(() => edits(page), { timeout: 3000 }).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
    await expect.poll(() => shown(page)).toBe(EDIT.text);
  });

  test('the tab closes or navigates away (pagehide): saved', async ({ page }) => {
    const key = await typing(page);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await expect.poll(() => edits(page)).toHaveLength(1);
    expect(await edits(page)).toEqual([
      { to: 'bg', type: 'overlay-edit', url: server.url, episodeKey: key, edit: EDIT },
    ]);
    expect(await editor(page)).toBeNull();
  });

  test('Esc still throws it away, and nothing is sent when the overlay goes later', async ({ page }) => {
    await typing(page);
    await page.keyboard.press('Escape');
    expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await page.waitForTimeout(100);
    expect(await edits(page)).toEqual([]);
  });
});

/**
 * Fullscreen (B-08). `element.requestFullscreen()` needs a user activation; Playwright's `page.evaluate` runs with
 * one (CDP `Runtime.evaluate` with `userGesture`), so headless Chromium enters fullscreen from `evaluate` without extra
 * flags. The viewport keeps its emulated size, and the fullscreen element is laid out over all of it.
 * Not like a real browser: a synthetic Esc reaches the page and does not leave fullscreen, so tests exit with
 * `document.exitFullscreen()`.
 */
test.describe('fullscreen (B-08)', () => {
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

  /** Make `#id` (or the document, with null) the fullscreen element, or leave fullscreen; waits for the change. */
  async function fullscreen(page: Page, id: string | null): Promise<void> {
    await page.evaluate(async (id) => {
      // Removed explicitly (not `once`) so the listener tracker of the teardown test sees it go.
      let onChange = () => {};
      const changed = new Promise<void>((r) => (onChange = r));
      document.addEventListener('fullscreenchange', onChange);
      if (id) await document.getElementById(id)!.requestFullscreen();
      else await document.exitFullscreen();
      await changed;
      document.removeEventListener('fullscreenchange', onChange);
      // Placement follows on the next animation frames (resize observer, then our queued frame).
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, id);
    expect(await page.evaluate(() => document.fullscreenElement?.id ?? null)).toBe(id);
  }

  /** Id (or tag) of the element the overlay hangs off, or null when there is no overlay. */
  function hostParent(page: Page): Promise<string | null> {
    return page.evaluate(() => {
      const p = document.querySelector('[data-hardsub-overlay]')?.parentElement;
      return p ? p.id || p.tagName.toLowerCase() : null;
    });
  }

  /** The overlay is inside the video box, centred on the subtitle region and just above it. */
  async function placedRight(page: Page, label: string): Promise<void> {
    const b = await boxes(page, REGION);
    const msg = `${label}: ${JSON.stringify(b)}`;
    expect(b.overlay.left, msg).toBeGreaterThanOrEqual(b.video.left - 0.5);
    expect(b.overlay.right, msg).toBeLessThanOrEqual(b.video.right + 0.5);
    expect(b.overlay.top, msg).toBeGreaterThanOrEqual(b.video.top - 0.5);
    expect(b.overlay.bottom, msg).toBeLessThanOrEqual(b.region.top + 0.5);
    // Tight: a containing block that is not at the viewport origin would show here.
    expect(b.overlay.bottom, msg).toBeGreaterThanOrEqual(b.region.top - 6 - 1.5);
    expect(Math.abs((b.overlay.left + b.overlay.right) / 2 - (b.video.left + b.video.right) / 2), msg).toBeLessThan(
      1.5,
    );
  }

  test('moves into the player when it goes fullscreen and back out, showing the right line', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    expect(await hostParent(page)).toBe('html');
    for (let round = 0; round < 2; round++) {
      await fullscreen(page, 'wrap');
      expect(await hostParent(page)).toBe('wrap');
      await expect.poll(() => shown(page)).toBe('line 2');
      await placedRight(page, `fullscreen ${round}`);
      // The clock still drives it in fullscreen.
      await play(page, 10.6);
      await expect.poll(() => shown(page)).toBe('line 5');
      await seekPaused(page, 15.0);
      await expect.poll(() => shown(page)).toBe('line 7');
      await placedRight(page, `fullscreen ${round}, line 7`);
      // A visible element at the overlay's centre is the overlay host (not covered, and rendered in the top layer).
      expect(
        await page.evaluate(() => {
          const host = document.querySelector('[data-hardsub-overlay]')!;
          const r = host.shadowRoot!.querySelector('.box')!.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === host;
        }),
      ).toBe(true);

      await fullscreen(page, null);
      expect(await hostParent(page)).toBe('html');
      await expect.poll(() => shown(page)).toBe('line 7');
      await placedRight(page, `after exit ${round}`);
      await seekPaused(page, 4.6);
      await expect.poll(() => shown(page)).toBe('line 2');
    }
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);
  });

  test('lands right when the player is a containing block for fixed elements, and after resizes', async ({ page }) => {
    // Sites' players often have will-change, filter or contain: position: fixed then counts from the player's box,
    // here 20 px in from the viewport because of the border.
    await page.evaluate(() => {
      const wrap = document.getElementById('wrap')!;
      wrap.style.willChange = 'transform';
      wrap.style.contain = 'paint';
      wrap.style.border = '20px solid #333';
    });
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    await placedRight(page, 'page');
    await fullscreen(page, 'wrap');
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('wrap')!).willChange)).toBe('transform');
    await placedRight(page, 'fullscreen');
    // The window cannot be resized while fullscreen (Browser.setWindowBounds refuses), so the player's layout changes
    // instead: the video box moves and resizes, and the overlay follows it.
    for (const width of ['40vw', '100vw']) {
      await page.evaluate((w) => (document.getElementById('wrap')!.style.width = w), width);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await placedRight(page, `fullscreen, player ${width} wide`);
    }
    await fullscreen(page, null);
    await placedRight(page, 'after exit');
  });

  test('editing works in fullscreen, and an open edit survives entering and leaving it', async ({ page }) => {
    const key = episodeKey(server.url);
    expect(await send(page, { ...cuesMsg(), episodeKey: key })).toEqual({ ok: true });
    await fullscreen(page, 'wrap');
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await watchPageKeys(page);

    // E opens the line in fullscreen; typing goes into the field and not to the page.
    await page.keyboard.press('e');
    expect(await editor(page)).toEqual({ value: 'line 2', focused: true });
    expect(await paused(page)).toBe(true);
    await retype(page, 'sửa khi toàn màn hình');
    await page.keyboard.press('Enter');
    expect(await editor(page)).toBeNull();
    expect(await shown(page)).toBe('sửa khi toàn màn hình');
    expect(await paused(page)).toBe(false);
    expect(await page.evaluate(() => (window as any).__pageKeys)).toEqual([]);

    // Open on the page, then the player goes fullscreen (its button, say): the field moves along, keeps focus and
    // text, and the caret is where it was.
    await fullscreen(page, null);
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    await page.keyboard.press('e');
    await page.keyboard.type(' một');
    await fullscreen(page, 'wrap');
    expect(await hostParent(page)).toBe('wrap');
    expect(await editor(page)).toEqual({ value: 'line 3 một', focused: true });
    await page.keyboard.type(' hai');
    await fullscreen(page, null);
    expect(await editor(page)).toEqual({ value: 'line 3 một hai', focused: true });
    await page.keyboard.type(' ba');
    await page.keyboard.press('Enter');
    expect(await shown(page)).toBe('line 3 một hai ba');
    expect((await edits(page)).map((e) => (e.edit as { text: string }).text)).toEqual([
      'sửa khi toàn màn hình',
      'line 3 một hai ba',
    ]);
    // A click on the line opens it in fullscreen too.
    await fullscreen(page, 'wrap');
    await page.locator('[data-hardsub-overlay] .box').click();
    expect(await editor(page)).toEqual({ value: 'line 3 một hai ba', focused: true });
    await page.keyboard.press('Escape');
    expect(await editor(page)).toBeNull();
    await fullscreen(page, null);
  });

  test('stays out of a fullscreen video element or another element, and closes an open edit there', async ({
    page,
  }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');

    // The <video> itself fullscreen: it cannot hold the overlay. The open edit closes (nothing typed, so nothing
    // sent), playback resumes.
    await page.keyboard.press('e');
    expect(await paused(page)).toBe(true);
    await fullscreen(page, 'v');
    expect(await hostParent(page)).toBe('html');
    expect(await editor(page)).toBeNull();
    expect(await paused(page)).toBe(false);
    await fullscreen(page, null);
    expect(await edits(page)).toEqual([]);

    // Same with a line typed: it is saved as Enter would, not lost.
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await page.keyboard.press('e');
    await retype(page, 'gõ trước khi toàn màn hình');
    await fullscreen(page, 'v');
    expect(await editor(page)).toBeNull();
    await fullscreen(page, null);
    await expect.poll(() => edits(page)).toHaveLength(1);
    expect((await edits(page))[0]!.edit).toMatchObject({ text: 'gõ trước khi toàn màn hình', index: 2 });
    await page.evaluate(() => ((window as any).__edits = []));
    await seekPaused(page, 6.6);
    await expect.poll(() => shown(page)).toBe('line 3');
    await placedRight(page, 'after a video fullscreen');

    // Another element that does not hold our video (another player): the overlay stays where it is.
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div id=other>other player</div>'));
    await fullscreen(page, 'other');
    expect(await hostParent(page)).toBe('html');
    await fullscreen(page, null);
    expect(await edits(page)).toEqual([]);
  });

  test('comes back when the page drops it or rebuilds the player in fullscreen', async ({ page }) => {
    const home = new URL(server.url);
    expect(await send(page, { ...cuesMsg(), episodeKey: home.origin + home.pathname })).toEqual({ ok: true });
    await fullscreen(page, 'wrap');
    await play(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');

    // A page script empties the player's extra children: the next frame puts the overlay back.
    await page.evaluate(() => document.querySelector('[data-hardsub-overlay]')!.remove());
    await expect.poll(() => hostParent(page)).toBe('wrap');
    await expect.poll(() => shown(page)).not.toBe('');

    // The player swaps its video element: the follower draws again on the new one, inside the fullscreen player.
    await page.evaluate(() => {
      const old = document.getElementById('v') as HTMLVideoElement;
      const t = old.currentTime;
      const v = old.cloneNode() as HTMLVideoElement;
      old.remove();
      v.currentTime = t;
      document.getElementById('wrap')!.append(v);
    });
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
    await seekPaused(page, 10.6);
    await expect.poll(() => shown(page), { timeout: 3000 }).toBe('line 5');
    expect(await hostParent(page)).toBe('wrap');
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);
    await placedRight(page, 'new video in fullscreen');
  });

  test('removal leaves nothing behind, in fullscreen or after it', async ({ page }) => {
    const before = await page.evaluate(() => (window as any).__leaks());
    // Removed while fullscreen, then removed after leaving fullscreen.
    for (const removeIn of ['wrap', null] as const) {
      expect(await send(page, cuesMsg())).toEqual({ ok: true });
      await fullscreen(page, 'wrap');
      await play(page, 0.6);
      await expect.poll(() => shown(page)).not.toBe('');
      expect(await hostParent(page)).toBe('wrap');
      if (!removeIn) await fullscreen(page, null);
      expect(await send(page, { type: 'overlay-remove' })).toEqual({ ok: true });
      await page.waitForTimeout(100);
      expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
      if (removeIn) await fullscreen(page, null);
      expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).__leaks())).toEqual(before);
    }
  });
});

/** Text of each stacked line drawn, grouped by the cue it comes from (`data-seg`). */
function stackedLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return [];
    const out: string[] = [];
    for (const span of host.shadowRoot!.querySelectorAll<HTMLElement>('.line')) {
      const k = Number(span.dataset.seg);
      out[k] = ((out[k] ?? '') + ' ' + span.textContent!.trim()).trim();
    }
    return out;
  });
}

/** An imported file: two speakers with the same times and no source text, then a sign under a line of dialogue. */
const OVERLAPPING: Cue[] = [
  { start: 0.5, end: 4, source: '', text: 'người thứ nhất' },
  { start: 0.5, end: 4, source: '', text: 'người thứ hai' },
  { start: 6, end: 12, source: '', text: 'BIỂN HIỆU' },
  { start: 7, end: 9, source: '', text: 'lời thoại' },
];

test.describe('overlapping cues (imported files)', () => {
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

  test('stacks the lines on screen, earliest start on top, in one placed block', async ({ page }) => {
    expect(await send(page, cuesMsg(0, OVERLAPPING))).toEqual({ ok: true });
    await seekPaused(page, 2);
    await expect.poll(() => stackedLines(page)).toEqual(['người thứ nhất', 'người thứ hai']);
    expect(await shown(page)).toBe('người thứ nhất\nngười thứ hai');
    await seekPaused(page, 6.5);
    await expect.poll(() => stackedLines(page)).toEqual(['BIỂN HIỆU']);
    await seekPaused(page, 8);
    await expect.poll(() => stackedLines(page)).toEqual(['BIỂN HIỆU', 'lời thoại']);
    await seekPaused(page, 10);
    await expect.poll(() => stackedLines(page)).toEqual(['BIỂN HIỆU']);
    // Still one block above the subtitle region, inside the video; lines top to bottom.
    await seekPaused(page, 8);
    const b = await boxes(page, REGION);
    expect(b.overlay.bottom).toBeLessThanOrEqual(b.region.top + 0.5);
    expect(b.overlay.top).toBeGreaterThanOrEqual(b.video.top - 0.5);
    const tops = await page.evaluate(() =>
      [...document.querySelector('[data-hardsub-overlay]')!.shadowRoot!.querySelectorAll<HTMLElement>('.line')].map(
        (s) => s.getBoundingClientRect().top,
      ),
    );
    expect(tops[1]!).toBeGreaterThan(tops[0]!);
  });

  test('a click on the second of two identical-time lines edits that one, saved by its index', async ({ page }) => {
    expect(await send(page, { ...cuesMsg(0, OVERLAPPING), episodeKey: episodeKey(server.url) })).toEqual({
      ok: true,
    });
    await seekPaused(page, 2);
    await expect.poll(() => stackedLines(page)).toEqual(['người thứ nhất', 'người thứ hai']);
    await page.locator('[data-hardsub-overlay] .line[data-seg="1"]').first().click();
    expect(await editor(page)).toEqual({ value: 'người thứ hai', focused: true });
    await retype(page, 'người hai đã sửa');
    await page.keyboard.press('Enter');
    await expect.poll(() => stackedLines(page)).toEqual(['người thứ nhất', 'người hai đã sửa']);
    expect((await edits(page)).map((m) => (m as unknown as { edit: unknown }).edit)).toEqual([
      { start: 0.5, end: 4, source: '', text: 'người hai đã sửa', index: 1 },
    ]);
    // E edits the top line.
    await page.keyboard.press('e');
    expect(await editor(page)).toEqual({ value: 'người thứ nhất', focused: true });
    await page.keyboard.press('Escape');
    // Seeking away and back keeps both: the edit stayed on its own line.
    await seekPaused(page, 8);
    await seekPaused(page, 2);
    await expect.poll(() => stackedLines(page)).toEqual(['người thứ nhất', 'người hai đã sửa']);
  });

  test('the caption style mode still shows its sample and the stacked lines come back after it', async ({ page }) => {
    expect(await send(page, cuesMsg(0, OVERLAPPING))).toEqual({ ok: true });
    await seekPaused(page, 8);
    await expect.poll(() => stackedLines(page)).toEqual(['BIỂN HIỆU', 'lời thoại']);
    const style = { ...DEFAULT_CAPTION_STYLE, fontSize: 0.06 };
    await page.evaluate((s) => (window as any).__deliver({ type: 'overlay-style', on: true, style: s }), style);
    await expect.poll(() => shown(page)).toBe('captionSample');
    await page.evaluate((s) => (window as any).__deliver({ type: 'overlay-style', on: false, style: s }), style);
    await expect.poll(() => stackedLines(page)).toEqual(['BIỂN HIỆU', 'lời thoại']);
  });
});

/** Where the overlay host is, and the box of each video, in viewport pixels. */
function hostOver(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return null;
    const h = host.getBoundingClientRect();
    if (h.width < 1 || h.height < 1) return 'nowhere';
    const cx = h.left + h.width / 2;
    const cy = h.top + h.height / 2;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (r.width > 1 && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) return v.id;
    }
    return 'nowhere';
  });
}

test.describe('the page adds a new video and hides the old one', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });
  test.beforeEach(async ({ page }) => {
    await openWithOverlay(page, server);
    // Only `v` counts at first.
    await page.evaluate(() => (document.getElementById('decoy') as HTMLVideoElement).remove());
  });

  /** Adds `#fresh`, a new player under the old one, playing from `at`. */
  const addFresh = (page: Page, at: number) =>
    page.evaluate(async (at) => {
      const v = document.createElement('video');
      v.id = 'fresh';
      v.muted = true;
      v.src = '/v.mp4?fresh';
      document.getElementById('wrap')!.after(v);
      await new Promise((r) => v.addEventListener('loadeddata', r, { once: true }));
      v.currentTime = at;
      await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    }, at);

  test('moves the overlay to the new video once the old one is hidden', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    expect(await hostOver(page)).toBe('v');

    await addFresh(page, 10.6);
    // Two shown videos: the overlay stays where it is, however long.
    await page.waitForTimeout(1500);
    expect(await hostOver(page)).toBe('v');
    expect(await shown(page)).toBe('line 2');

    // The page hides the old player (still in the document): the overlay follows the new one, with its clock.
    // `visibility` keeps the layout, so the new video does not move when the old one comes back.
    await page.evaluate(() => ((document.getElementById('wrap') as HTMLElement).style.visibility = 'hidden'));
    await expect.poll(() => hostOver(page), { timeout: 3000 }).toBe('fresh');
    await expect.poll(() => shown(page)).toBe('line 5');
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(1);

    // Edits now go with the new video.
    await page.keyboard.press('e');
    expect(await editor(page)).toEqual({ value: 'line 5', focused: true });
    await page.keyboard.press('Escape');

    // The old one shown again: two shown videos, so the overlay stays on the new one.
    await page.evaluate(() => ((document.getElementById('wrap') as HTMLElement).style.visibility = ''));
    await page.waitForTimeout(1500);
    expect(await hostOver(page)).toBe('fresh');
  });

  test('a video hidden for a moment keeps the overlay', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await addFresh(page, 10.6);
    // Hidden for less than one follower tick (500 ms; HIDDEN_TICKS in a row are needed).
    await page.evaluate(async () => {
      const wrap = document.getElementById('wrap') as HTMLElement;
      wrap.style.visibility = 'hidden';
      await new Promise((r) => setTimeout(r, 300));
      wrap.style.visibility = '';
    });
    await page.waitForTimeout(1500);
    expect(await hostOver(page)).toBe('v');
  });

  test('a video scrolled out of view keeps the overlay', async ({ page }) => {
    expect(await send(page, cuesMsg())).toEqual({ ok: true });
    await seekPaused(page, 4.6);
    await expect.poll(() => shown(page)).toBe('line 2');
    await addFresh(page, 10.6);
    // The new video lies below the fold; scroll the old one out of view and the new one in.
    await page.evaluate(() => document.getElementById('fresh')!.scrollIntoView());
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => document.getElementById('v')!.getBoundingClientRect().bottom)).toBeLessThan(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(100);
    expect(await hostOver(page)).toBe('v');
  });
});
