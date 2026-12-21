import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import type { OverlayCuesMsg } from '../../lib/overlay-protocol';
import type { RegionFrac } from '../../lib/types';
import { openShadowRoots, startServer, type MockServer } from './helpers';

/**
 * Auto-show (B-07): the built overlay content script loaded the way a registered content script runs, on page load
 * with no message from the service worker. Its `chrome.runtime` is a stub whose overlay-lookup answer comes from
 * `window.__saved` (URL -> cues message). See global-setup.ts for the build.
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/overlay.js', import.meta.url));

const PAGE = `<!doctype html><style>
body { margin: 0; }
video { display: block; width: 80vw; margin: 40px auto; aspect-ratio: 16 / 9; background: #000; }
</style>
<video id=v src=/v.mp4 muted></video>`;

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

const saved = (text: string): OverlayCuesMsg => ({
  type: 'overlay-cues',
  cues: [{ start: 0, end: 30, source: 'x', text }],
  region: REGION,
  cueLeadSeconds: 0,
});

/** Opens the page and wraps every way a script could reach the network, counting calls. */
async function open(page: Page, server: MockServer, savedByUrl: Record<string, OverlayCuesMsg>): Promise<string[]> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.url);
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  // Every request the page makes from now on, except the test video's own range requests.
  const requests: string[] = [];
  page.on('request', (r) => {
    if (!new URL(r.url()).pathname.startsWith('/v.mp4')) requests.push(r.url());
  });
  await page.evaluate((savedByUrl) => {
    const w = window as any;
    w.__net = [];
    const note = (what: string) => w.__net.push(what);
    const f = w.fetch;
    w.fetch = (...a: unknown[]) => (note('fetch'), f(...a));
    const xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...a: unknown[]) {
      note('xhr');
      return (xo as any).apply(this, a);
    };
    const WS = w.WebSocket;
    w.WebSocket = function (...a: unknown[]) {
      note('websocket');
      return new WS(...a);
    };
    const beacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (...a: Parameters<Navigator['sendBeacon']>) => (note('beacon'), beacon(...a));
    w.__saved = savedByUrl;
    w.__sent = [];
    w.chrome = {
      runtime: {
        id: 'test-extension',
        sendMessage: async (m: { type?: string; url?: string }) => {
          w.__sent.push(m);
          return m.type === 'overlay-lookup' ? (w.__saved[m.url!] ?? null) : undefined;
        },
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
    };
    (document.getElementById('v') as HTMLVideoElement).currentTime = 1;
  }, savedByUrl);
  await openShadowRoots(page);
  await page.addScriptTag({ path: SCRIPT });
  return requests;
}

function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return '';
    return host.shadowRoot?.querySelector('.box')?.textContent ?? '';
  });
}

test.describe('auto-show on page load', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('a page with no translation: nothing drawn, no network call, one lookup', async ({ page }) => {
    const requests = await open(page, server, {});
    // Several follow ticks (500 ms each).
    await page.waitForTimeout(1600);
    expect(await page.locator('[data-hardsub-overlay]').count()).toBe(0);
    expect(await page.evaluate(() => (window as any).__net)).toEqual([]);
    expect(requests).toEqual([]);
    expect(await page.evaluate(() => (window as any).__sent)).toEqual([
      { to: 'bg', type: 'overlay-lookup', url: server.url },
    ]);
  });

  test('a translated page shows its translation by itself, and follows to an untranslated video', async ({ page }) => {
    const requests = await open(page, server, { [server.url]: saved('saved line') });
    await expect.poll(() => shown(page), { timeout: 3000 }).toBe('saved line');

    await page.evaluate(() => history.pushState(null, '', '/untranslated'));
    await expect.poll(() => page.locator('[data-hardsub-overlay]').count(), { timeout: 3000 }).toBe(0);
    await page.waitForTimeout(1100);
    expect(await shown(page)).toBe('');
    expect(await page.evaluate(() => (window as any).__net)).toEqual([]);
    expect(requests).toEqual([]);
  });
});
