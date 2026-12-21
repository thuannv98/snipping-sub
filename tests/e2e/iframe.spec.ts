import { expect, test, type Frame, type Page } from '@playwright/test';
import { regionToCapturePercent } from '../../lib/capture-region';
import { frameBoxToTop, isFrameOffset, pageFrameOffset } from '../../lib/frame-offset';
import { pageScan, pageScanStop, pageScanUnmark, type PageVideoBox } from '../../lib/page-scan';
import { startServer, type MockServer, type VtMsg } from './helpers';

/**
 * Videos inside iframes: the probe finds the video in its frame, the frame works out where its viewport sits in the
 * tab (lib/frame-offset.ts), and a scan driven inside the frame restores the video (rule 7). Each function is injected
 * into the frame the way `chrome.scripting.executeScript` does, by copying its source. Runs in the main world, not the
 * extension's isolated world: the cross-frame messages are the same, but that difference is not covered here.
 */

const REGION = { x: 0.1, y: 0.8, w: 0.8, h: 0.15 };

/** Frame page: a small decoy video at the top left and the watched video below it. */
const FRAME_BODY = `<style>body{margin:0}video{position:absolute}</style>
<video id=decoy src=/v.mp4?d width=120 muted style="left:0;top:0"></video>
<video id=v src=/v.mp4 width=320 muted style="left:20px;top:100px"></video>`;

/** The iframe sits at (100, 60) with a 4 px border and 6 px padding: its content starts at (110, 70). */
const IFRAME_STYLE = 'position:absolute;left:100px;top:60px;width:400px;height:300px;border:4px solid #000;padding:6px';

function injectIn<A extends unknown[], R>(frame: Frame, fn: (...args: A) => R, ...args: A): Promise<Awaited<R>> {
  return frame.evaluate(([src, a]) => (0, eval)(`(${src})`)(...a), [fn.toString(), args] as const) as Promise<
    Awaited<R>
  >;
}

/** The frame that holds the `#v` video, once both videos have metadata. */
async function videoFrame(page: Page): Promise<Frame> {
  await expect
    .poll(async () => {
      for (const f of page.frames())
        if (await f.evaluate(() => !!document.getElementById('v')).catch(() => false)) return f.url();
      return null;
    })
    .not.toBeNull();
  let found: Frame | undefined;
  for (const f of page.frames())
    if (await f.evaluate(() => !!document.getElementById('v')).catch(() => false)) found = f;
  await found!.waitForFunction(() =>
    ['v', 'decoy'].every((id) => (document.getElementById(id) as HTMLVideoElement).readyState >= 2),
  );
  return found!;
}

/** Install the answerer in every frame, as the scan driver does, then measure from the video's frame. */
async function measure(page: Page, frame: Frame) {
  for (const f of page.frames()) await injectIn(f, pageFrameOffset, false).catch(() => null);
  return injectIn(frame, pageFrameOffset, true);
}

/** Where `#v` really is in the tab viewport, as the top page sees it on screen. */
async function trueBox(page: Page, frame: Frame) {
  const inFrame = await frame.evaluate(() => {
    const r = document.getElementById('v')!.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  // Sum the iframe element content origins from the inside out, read with Playwright (it can see every frame).
  let x = inFrame.left;
  let y = inFrame.top;
  let f: Frame | null = frame;
  while (f && f.parentFrame()) {
    const el = await f.frameElement();
    const o = await el.evaluate((n: Element) => {
      const r = n.getBoundingClientRect();
      const cs = getComputedStyle(n);
      return {
        x: r.left + n.clientLeft + parseFloat(cs.paddingLeft),
        y: r.top + n.clientTop + parseFloat(cs.paddingTop),
      };
    });
    x += o.x;
    y += o.y;
    f = f.parentFrame();
  }
  return { left: x, top: y, width: inFrame.width, height: inFrame.height };
}

async function probeAndCheck(page: Page, expectedHops: number, expectedMessaged: number) {
  const frame = await videoFrame(page);
  await frame.evaluate(() => {
    (document.getElementById('v') as HTMLVideoElement).currentTime = 5;
  });
  const probe = await injectIn(frame, pageScan, 8, 4, 0.5, 0.5, false, REGION);
  expect(probe.score).toBeGreaterThan(1e9); // under the region, in a frame
  expect(probe.info).toContain('(in an iframe)');
  const box = probe.box!;
  expect(box.isTop).toBe(false);
  expect(Math.round(box.width)).toBe(320);
  const off = await measure(page, frame);
  expect(isFrameOffset(off), JSON.stringify(off)).toBe(true);
  if (!isFrameOffset(off)) return;
  expect(off.hops).toBe(expectedHops);
  expect(off.messaged).toBe(expectedMessaged);
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  expect({ width: off.viewWidth, height: off.viewHeight }).toEqual(view);
  const moved = frameBoxToTop(box, off);
  const truth = await trueBox(page, frame);
  expect(moved.left).toBeCloseTo(truth.left, 3);
  expect(moved.top).toBeCloseTo(truth.top, 3);
  expect(regionToCapturePercent(REGION, moved, view)).toEqual(regionToCapturePercent(REGION, truth, view));
  return { frame, box: moved as PageVideoBox };
}

/** A scan driven inside the frame: marked, fast-forwarded, stopped, and the video put back as it was (rule 7). */
async function scanAndRestore(frame: Frame) {
  await frame.evaluate(() => {
    const w = window as any;
    w.msgs = [];
    w.chrome = { runtime: { sendMessage: (m: unknown) => (w.msgs.push(m), Promise.resolve()) } };
  });
  await injectIn(frame, pageScan, 8, 4, 0.5, 0.5, false, REGION, true);
  expect(await frame.evaluate(() => document.getElementById('v')!.getAttribute('data-hardsub-scan'))).toBe('pending');
  await injectIn(frame, pageScan, 4, 30, 0.5, 0.5, true, REGION);
  await frame.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).currentTime > 6);
  await injectIn(frame, pageScanStop);
  await frame.waitForFunction(() => ((window as any).msgs as VtMsg[]).some((m) => m.done));
  expect(await injectIn(frame, pageScanUnmark)).toBe('unmarked 0');
  const s = await frame.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement;
    return {
      t: v.currentTime,
      rate: v.playbackRate,
      paused: v.paused,
      muted: v.muted,
      marked: v.hasAttribute('data-hardsub-scan'),
    };
  });
  expect(s.t).toBeCloseTo(5, 1);
  expect(s.rate).toBe(1);
  expect(s.paused).toBe(true);
  expect(s.muted).toBe(true);
  expect(s.marked).toBe(false);
  // The decoy in the same frame was never touched.
  expect(await frame.evaluate(() => (document.getElementById('decoy') as HTMLVideoElement).currentTime)).toBe(0);
}

test.describe('video in a same-origin iframe', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    const inner = `<!doctype html>${FRAME_BODY}`.replace(/"/g, '&quot;');
    // The top page scrolls a little, so the iframe's offset is not just its layout position.
    server = await startServer(
      `<!doctype html><style>body{margin:0;height:3000px}</style>
<iframe id=f style="${IFRAME_STYLE}" srcdoc="${inner}"></iframe>`,
    );
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('probe finds it, the offset matches the screen, and a scan restores it', async ({ page }) => {
    await page.goto(server.url);
    await page.evaluate(() => window.scrollTo(0, 25));
    const r = await probeAndCheck(page, 1, 0);
    await scanAndRestore(r!.frame);
  });
});

test.describe('video in a nested iframe (same origin)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    const inner = `<!doctype html>${FRAME_BODY}`.replace(/"/g, '&quot;');
    const middle =
      `<!doctype html><style>body{margin:0}</style><div style="height:40px"></div>` +
      `<iframe style="margin-left:30px;width:380px;height:240px;border:2px solid red" srcdoc="${inner}"></iframe>`;
    server = await startServer(
      `<!doctype html><style>body{margin:0}</style>
<iframe style="${IFRAME_STYLE};width:500px;height:400px" srcdoc="${middle.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`,
    );
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('offsets of both levels add up', async ({ page }) => {
    await page.goto(server.url);
    await probeAndCheck(page, 2, 0);
  });
});

test.describe('video in a cross-origin iframe (another port)', () => {
  let player: MockServer;
  let host: MockServer;
  test.beforeAll(async () => {
    player = await startServer(`<!doctype html>${FRAME_BODY}`);
    // 127.0.0.1 and localhost are different origins, on top of the different port.
    const src = player.url.replace('127.0.0.1', 'localhost');
    host = await startServer(
      `<!doctype html><style>body{margin:0}</style><iframe style="${IFRAME_STYLE}" src="${src}"></iframe>`,
    );
  });
  test.afterAll(async () => {
    await host.close();
    await player.close();
  });

  test('the frame asks its parent by message, and a scan restores it', async ({ page }) => {
    await page.goto(host.url);
    const r = await probeAndCheck(page, 1, 1);
    await scanAndRestore(r!.frame);
  });

  test('without an answerer in the parent the measure gives up with a reason', async ({ page }) => {
    await page.goto(host.url);
    const frame = await videoFrame(page);
    const off = await injectIn(frame, pageFrameOffset, true, 300);
    expect(off).toEqual({ error: 'the parent frame did not answer within 300 ms' });
  });
});
