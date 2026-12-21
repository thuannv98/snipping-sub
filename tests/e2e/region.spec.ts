import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { RegionMsg, RegionPickResult } from '../../lib/region-protocol';
import type { RegionFrac } from '../../lib/types';
import { regionToViewport } from '../../lib/video-target';
import { startServer, type MockServer } from './helpers';

/**
 * The region picker content script as shipped: the built `content-scripts/region.js` (see global-setup.ts) is added
 * to a mock page with a stub `chrome` (runtime messaging and i18n backed by the real `_locales/vi/messages.json`), and
 * messages are delivered to its `onMessage` listener the way `chrome.tabs.sendMessage` would. The stub has no
 * `storage`: the script must read and write the region through the service worker (`region-get`, `region-put`), which
 * `sendMessage` plays here over `window.store`, keyed by the page's origin as the worker keys it by the sender's page.
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/region.js', import.meta.url));
const MESSAGES = JSON.parse(
  readFileSync(new URL('../../public/_locales/vi/messages.json', import.meta.url), 'utf8'),
) as Record<string, { message: string }>;

/**
 * `v` is the watched video, with a paused preloaded `decoy` underneath it (like Douyin). The page tries to take every
 * pointer and mouse event for itself (capture listeners on the document that stop propagation) and counts clicks
 * that reach the video, which pauses or plays it on a real site.
 */
const PAGE = `<!doctype html><style>
body { margin: 0; height: 3000px; }
#wrap { position: relative; width: 80vw; margin: 60px auto; }
video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
#decoy { position: absolute; left: 0; top: 0; }
#v { position: relative; z-index: 1; }
#cover { position: fixed; inset: 0; z-index: 2147483647; }
</style>
<div id=wrap><video id=decoy src=/v.mp4?d muted preload=auto></video><video id=v src=/v.mp4 muted></video></div>
<div id=cover></div>
<script>
window.pageSaw = 0;
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'click'])
  document.addEventListener(type, (e) => { window.pageSaw++; e.stopPropagation(); }, true);
</script>`;

const ORIGIN_KEY = (url: string) => `region:${new URL(url).origin}`;

/** Record window/document listeners so the teardown test can check nothing is left. Installed before page scripts. */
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
  w.__listeners = () => listeners.map((l) => `${(l.target as any).constructor?.name}:${l.type}`).sort();
}

/** Open the page (storage starting as `stored`), wait for both videos, then load the built content script. */
async function open(page: Page, server: MockServer, stored: Record<string, unknown> = {}): Promise<void> {
  await page.addInitScript(instrument);
  await page.goto(server.url);
  await page.waitForFunction(() =>
    ['v', 'decoy'].every((id) => (document.getElementById(id) as HTMLVideoElement).readyState >= 2),
  );
  // The fixed full-page cover only exists to show the picker is drawn above anything the page puts on top.
  await page.evaluate(
    ([stored, messages]) => {
      const w = window as any;
      const listeners: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown)[] = [];
      w.store = { ...stored };
      w.sent = [];
      w.chrome = {
        runtime: {
          id: 'test-extension',
          onMessage: {
            addListener: (fn: any) => listeners.push(fn),
            removeListener: (fn: any) => listeners.splice(listeners.indexOf(fn), 1),
          },
          sendMessage: (m: any) => {
            const item = `region:${location.origin}`;
            if (m?.to === 'bg' && m.type === 'region-get') {
              return Promise.resolve({ region: item in w.store ? structuredClone(w.store[item]) : null });
            }
            if (m?.to === 'bg' && m.type === 'region-put') {
              w.store[item] = structuredClone(m.region);
              return Promise.resolve({ ok: true });
            }
            w.sent.push(m);
            return Promise.resolve();
          },
        },
        i18n: { getMessage: (key: string) => messages[key]?.message ?? '' },
      };
      // Like chrome.tabs.sendMessage: resolves with whatever the listener passes to sendResponse, possibly later.
      w.__deliver = (msg: unknown) =>
        new Promise((resolve) => {
          for (const fn of listeners) fn(msg, {}, resolve);
        });
    },
    [stored, MESSAGES] as const,
  );
  await page.addScriptTag({ path: SCRIPT });
}

/** Send a message without waiting for the reply (a pick replies only when the user finishes). */
async function send(page: Page, msg: RegionMsg): Promise<() => Promise<RegionPickResult>> {
  await page.evaluate((m) => {
    const w = window as any;
    w.__reply = w.__deliver(m);
  }, msg);
  return () => page.evaluate(() => (window as any).__reply as Promise<RegionPickResult>);
}

const videoBox = (page: Page) =>
  page.evaluate(() => {
    const r = document.getElementById('v')!.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });

const stored = (page: Page) => page.evaluate(() => ({ ...(window as any).store }) as Record<string, unknown>);

/** The picker's hint bar text, its current selection rectangle, and how many picker hosts are in the page. */
const picker = (page: Page) =>
  page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-region][data-kind="picker"]');
    const root = host?.shadowRoot;
    const sel = root?.querySelector('.sel') as HTMLElement | null;
    const r = sel && sel.style.display !== 'none' ? sel.getBoundingClientRect() : null;
    return {
      open: !!host,
      hint: root?.querySelector('.bar')?.textContent ?? '',
      error: !!root?.querySelector('.bar.error'),
      sel: r && { left: r.left, top: r.top, width: r.width, height: r.height },
    };
  });

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

/** Drag exactly over `region` of the watched video. */
async function dragRegion(page: Page, region: RegionFrac): Promise<void> {
  const r = regionToViewport(await videoBox(page), region);
  await drag(page, { x: r.left, y: r.top }, { x: r.left + r.width, y: r.top + r.height });
}

function expectClose(got: RegionFrac, want: RegionFrac, tol = 0.01): void {
  for (const k of ['x', 'y', 'w', 'h'] as const)
    expect(Math.abs(got[k] - want[k]), `${k}: got ${got[k]}, want ${want[k]}`).toBeLessThan(tol);
}

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

test.describe('subtitle region picker', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test('dragging a known rectangle saves the expected fractions, then shows the outline for a few seconds', async ({
    page,
  }) => {
    await open(page, server);
    const reply = await send(page, { type: 'region-pick' });
    await expect.poll(async () => (await picker(page)).hint).toBe(MESSAGES.regionPickHint!.message);
    await dragRegion(page, REGION);
    expect((await picker(page)).error).toBe(false);
    await page.keyboard.press('Enter');

    const result = await reply();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.origin).toBe(new URL(server.url).origin);
    expectClose(result.region, REGION);
    const saved = (await stored(page))[ORIGIN_KEY(server.url)] as RegionFrac;
    expectClose(saved, REGION);
    // The service worker hears the outcome too.
    expect(await page.evaluate(() => (window as any).sent)).toEqual([{ type: 'region-picked', result }]);
    // The page never saw the drag (no click reached the video).
    expect(await page.evaluate(() => (window as any).pageSaw)).toBe(0);

    // Picking layer gone; the outline sits on the region and goes away by itself.
    expect((await picker(page)).open).toBe(false);
    const outline = await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-region][data-kind="outline"]');
      const o = host?.shadowRoot?.querySelector('.outline')?.getBoundingClientRect();
      return o && { left: o.left, top: o.top, width: o.width, height: o.height, text: host!.shadowRoot!.textContent };
    });
    const want = regionToViewport(await videoBox(page), REGION);
    expect(outline).toBeTruthy();
    for (const k of ['left', 'top', 'width', 'height'] as const)
      expect(Math.abs(outline![k] - want[k])).toBeLessThan(2);
    expect(outline!.text).toContain(MESSAGES.regionSaved!.message);
    await expect(page.locator('[data-hardsub-region]')).toHaveCount(0, { timeout: 5000 });
  });

  test('after a window resize the saved region maps to the same place on the video', async ({ page }) => {
    await open(page, server);
    let reply = await send(page, { type: 'region-pick' });
    await dragRegion(page, REGION);
    await page.keyboard.press('Enter');
    const first = await reply();
    expect(first.ok).toBe(true);
    const saved = (await stored(page))[ORIGIN_KEY(server.url)] as RegionFrac;

    // Next visit on the same site: a fresh page with the same storage, at another window size.
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page, server, await stored(page));
    reply = await send(page, { type: 'region-pick' });
    await expect.poll(async () => (await picker(page)).hint).toBe(MESSAGES.regionPickHintSaved!.message);

    // The saved region is drawn as the starting selection, on the same part of the (now smaller) video.
    // Largest gap between the selection (as fractions of the current video box) and the saved region.
    const offBy = async () => {
      const box = await videoBox(page);
      const sel = (await picker(page)).sel;
      if (!sel) return Infinity;
      const back = {
        x: (sel.left - box.left) / box.width,
        y: (sel.top - box.top) / box.height,
        w: sel.width / box.width,
        h: sel.height / box.height,
      };
      return Math.max(...(['x', 'y', 'w', 'h'] as const).map((k) => Math.abs(back[k] - saved[k])));
    };
    expect(await offBy()).toBeLessThan(0.01);
    // Resize while picking: the selection follows the video (re-laid on the resize event).
    for (const [width, height] of [
      [1600, 900],
      [640, 480],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(offBy, { message: `${width}x${height}` }).toBeLessThan(0.01);
    }
    // Enter keeps it: same region saved again.
    await page.keyboard.press('Enter');
    const second = await reply();
    expect(second.ok).toBe(true);
    if (second.ok) expectClose(second.region, saved, 0.002);
  });

  test('Esc saves nothing and removes the picking layer completely', async ({ page }) => {
    await open(page, server);
    const before = await page.evaluate(() => (window as any).__listeners());
    for (let round = 0; round < 2; round++) {
      const reply = await send(page, { type: 'region-pick' });
      await expect.poll(async () => (await picker(page)).open).toBe(true);
      await dragRegion(page, REGION);
      const during = await page.evaluate(() => (window as any).__listeners());
      expect(during.length).toBeGreaterThan(before.length);

      await page.keyboard.press('Escape');
      expect(await reply()).toEqual({ ok: false, reason: 'cancelled' });
      expect(await stored(page)).toEqual({});
      await expect(page.locator('[data-hardsub-region]')).toHaveCount(0);
      expect(await page.evaluate(() => (window as any).__listeners())).toEqual(before);
    }
    // region-cancel from the extension ends a pick the same way.
    const reply = await send(page, { type: 'region-pick' });
    await expect.poll(async () => (await picker(page)).open).toBe(true);
    expect(await page.evaluate(() => (window as any).__deliver({ type: 'region-cancel' }))).toEqual({ ok: true });
    expect(await reply()).toEqual({ ok: false, reason: 'cancelled' });
    await expect(page.locator('[data-hardsub-region]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__listeners())).toEqual(before);
    expect(await page.evaluate(() => (window as any).pageSaw)).toBe(0);
  });

  test('a rectangle outside the video is rejected with a message', async ({ page }) => {
    await open(page, server);
    const reply = await send(page, { type: 'region-pick' });
    await expect.poll(async () => (await picker(page)).open).toBe(true);
    const box = await videoBox(page);
    // In the empty band above the video.
    await drag(page, { x: box.left + 50, y: 5 }, { x: box.left + 400, y: box.top - 10 });
    let p = await picker(page);
    expect(p.error).toBe(true);
    expect(p.hint).toBe(MESSAGES.regionOutsideVideo!.message);
    await page.keyboard.press('Enter');
    p = await picker(page);
    expect(p.open).toBe(true); // still picking: the user can drag again
    expect(p.hint).toBe(MESSAGES.regionOutsideVideo!.message);
    expect(await stored(page)).toEqual({});
    // A new drag on the video clears the error and is accepted.
    await dragRegion(page, REGION);
    p = await picker(page);
    expect(p.error).toBe(false);
    expect(p.hint).toBe(MESSAGES.regionPickHint!.message);
    await page.keyboard.press('Enter');
    const result = await reply();
    expect(result.ok).toBe(true);
  });

  test('Enter with nothing drawn asks for a drag, and a page without video is refused', async ({ page }) => {
    await open(page, server);
    let reply = await send(page, { type: 'region-pick' });
    await expect.poll(async () => (await picker(page)).open).toBe(true);
    await page.keyboard.press('Enter');
    expect(await picker(page)).toMatchObject({ open: true, error: true, hint: MESSAGES.regionPickEmpty!.message });
    // A second pick while one is open is refused; the first carries on.
    expect(await page.evaluate(() => (window as any).__deliver({ type: 'region-pick' }))).toEqual({
      ok: false,
      reason: 'busy',
    });
    await page.keyboard.press('Escape');
    expect(await reply()).toEqual({ ok: false, reason: 'cancelled' });

    await page.evaluate(() => document.querySelectorAll('video').forEach((v) => v.remove()));
    reply = await send(page, { type: 'region-pick' });
    expect(await reply()).toEqual({ ok: false, reason: 'no-video' });
    const notice = page.locator('[data-hardsub-region][data-kind="notice"]');
    await expect(notice).toHaveCount(1);
    expect(await notice.evaluate((h) => h.shadowRoot!.textContent)).toContain(MESSAGES.regionNoVideo!.message);
    expect(await stored(page)).toEqual({});
  });
});
