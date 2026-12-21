import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';

/** Test video: 40 seconds, H.264. */
export const VIDEO = readFileSync(new URL('./assets/test.mp4', import.meta.url));
export const VIDEO_SECONDS = 40;

export type MockServer = { url: string; close: () => Promise<void> };

/**
 * Mock server for a video page. `html` is served at `/`, the video at `/v.mp4` (with Range support).
 * `loadSpeed` > 0 caps the download speed at that many times the video's real time
 * (e.g. 3 means each wall-clock second delivers 3 seconds of video).
 */
export async function startServer(html: string, loadSpeed = 0): Promise<MockServer> {
  const buf = VIDEO;
  const bps = loadSpeed ? (buf.length / VIDEO_SECONDS) * loadSpeed : 0;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const srv = http.createServer((q, r) => {
    if (!q.url?.startsWith('/v.mp4')) {
      r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return r.end(html);
    }
    const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? '');
    const s = m ? Number(m[1]) : 0;
    const e = m && m[2] ? Number(m[2]) : buf.length - 1;
    r.writeHead(m ? 206 : 200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': e - s + 1,
      ...(m ? { 'Content-Range': `bytes ${s}-${e}/${buf.length}` } : {}),
    });
    if (!bps) return r.end(buf.subarray(s, e + 1));
    // Slow mode: send the first 30 KB so the player can render a first frame, then trickle the rest every 100 ms.
    let pos = Math.min(e + 1, s + 30_000);
    r.write(buf.subarray(s, pos));
    const iv = setInterval(() => {
      if (pos > e || r.destroyed) {
        clearInterval(iv);
        timers.delete(iv);
        return r.end();
      }
      const n = Math.min(e + 1, pos + Math.ceil(bps / 10));
      r.write(buf.subarray(pos, n));
      pos = n;
    }, 100);
    timers.add(iv);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const t of timers) clearInterval(t);
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  };
}

/**
 * Replace the page's `chrome.runtime.sendMessage` with a recorder that pushes into `window.msgs`,
 * since an ordinary page has no extension APIs.
 */
export async function captureMessages(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    w.msgs = [];
    w.chrome = {
      runtime: {
        sendMessage: (m: unknown) => {
          w.msgs.push(m);
          return Promise.resolve();
        },
      },
    };
  });
}

/**
 * Inject a function into the page the way `chrome.scripting.executeScript` does: by copying its source only.
 * A function that references anything outside its body throws a ReferenceError here, just as on a real page.
 */
export function inject<A extends unknown[], R>(page: Page, fn: (...args: A) => R, ...args: A): Promise<Awaited<R>> {
  return page.evaluate(([src, a]) => (0, eval)(`(${src})`)(...a), [fn.toString(), args] as const) as Promise<
    Awaited<R>
  >;
}

/** The `vt` message the page function sends to the background. */
export type VtMsg = {
  to: 'bg';
  type: 'vt';
  t: number;
  rate: number;
  req: number;
  done: boolean;
  note?: string;
  holes?: Array<[number, number]>;
  moved?: boolean;
};

export function messages(page: Page): Promise<VtMsg[]> {
  return page.evaluate(() => (window as any).msgs as VtMsg[]);
}

export async function waitDone(page: Page, timeout = 60_000): Promise<VtMsg> {
  await page.waitForFunction(() => ((window as any).msgs as VtMsg[]).some((m) => m.done), null, { timeout });
  const msgs = await messages(page);
  return msgs.find((m) => m.done)!;
}

/**
 * Parse the numbers out of the scan's diagnostic line (`note`). The line is developer-facing (copied from the popup's
 * Diagnostics) and is how Douyin player changes get noticed (HANDOFF rule 6), so these tests pin its format.
 */
export function parseNote(note: string) {
  const num = (re: RegExp) => {
    const m = re.exec(note);
    if (!m) throw new Error(`${re} not found in diagnostic note: ${note}`);
    return Number(m[1]);
  };
  const resets = /page reset the rate on (\d+)\/(\d+) ticks/.exec(note);
  const slow = /slowed down for a thin buffer on (\d+)\/(\d+) ticks/.exec(note);
  const ocrSlow = /slowed down for the OCR queue on (\d+)\/(\d+) ticks/.exec(note);
  return {
    why: /^stopped because (.*?); requested/.exec(note)?.[1] ?? '',
    requested: num(/requested (\d+)x/),
    realRate: num(/real ([\d.]+)x/),
    resets: Number(resets?.[1] ?? NaN),
    ticks: Number(resets?.[2] ?? NaN),
    slowTicks: Number(slow?.[1] ?? NaN),
    ocrSlowTicks: Number(ocrSlow?.[1] ?? NaN),
    lowestCap: Number(/OCR queue on \d+\/\d+ ticks \(down to ([\d.]+)x\)/.exec(note)?.[1] ?? NaN),
    framesShown: num(/frames painted by the player: (\d+)/),
    holes: /video spans never painted on screen: (.*)$/.exec(note)?.[1] ?? '',
  };
}

/**
 * Opens every shadow root the page makes from now on, for tests that read the overlay's DOM through
 * `host.shadowRoot`: the overlay's root is closed (lib/overlay.ts). Call it before adding the overlay script. A real
 * page cannot do this to the extension: the content script runs in its own world, with its own prototypes.
 */
export function openShadowRoots(page: Page): Promise<void> {
  return page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      return attach.call(this, { ...init, mode: 'open' });
    };
  });
}
