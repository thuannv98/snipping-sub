import { expect, test, type Page } from '@playwright/test';
import { pagePin, pageScan, pageScanCap, pageScanStop, pageScanUnmark } from '../../lib/page-scan';
import { captureMessages, inject, parseNote, startServer, waitDone, type MockServer } from './helpers';

// Centre of the subtitle region as a fraction of the viewport, as the background computes it from the selection.
const FX = 0.25;
const FY = 0.4;

/**
 * A page with several video elements, like Douyin: `decoy` is a preloaded video parked at 0.2 s, `off` is outside
 * the viewport, and `v` is the video being watched, topmost at the subtitle region.
 */
const MULTI_PAGE = `<!doctype html><style>video{position:absolute;left:0;top:0}</style>
<video id=decoy src=/v.mp4?d width=640 muted preload=auto></video>
<video id=off src=/v.mp4?o width=640 muted style="top:2000px"></video>
<video id=v src=/v.mp4 width=640 muted></video>`;

const SINGLE_PAGE = `<!doctype html><video id=v src=/v.mp4 width=640 muted style="position:absolute;left:0;top:0"></video>`;

type VideoState = { t: number; rate: number; paused: boolean; muted: boolean; marked: boolean; ownRateProp: boolean };

function videoState(page: Page, id: string): Promise<VideoState> {
  return page.evaluate((id) => {
    const v = document.getElementById(id) as HTMLVideoElement;
    return {
      t: v.currentTime,
      rate: v.playbackRate,
      paused: v.paused,
      muted: v.muted,
      marked: v.hasAttribute('data-hardsub-scan'),
      ownRateProp: Object.prototype.hasOwnProperty.call(v, 'playbackRate'),
    };
  }, id);
}

/** Restored state: original position, rate 1, paused, scan mark removed and rate pin removed. */
function expectRestored(s: VideoState, at: number, muted: boolean): void {
  expect(s.t).toBeCloseTo(at, 1);
  expect(s.rate).toBe(1);
  expect(s.paused).toBe(true);
  expect(s.muted).toBe(muted);
  expect(s.marked).toBe(false);
  expect(s.ownRateProp).toBe(false);
}

/** Open the multi-video page, make `v` reset its rate to 1x on every change (like Douyin), and seek `v` to `at`. */
async function openStubbornPage(page: Page, server: MockServer, at: number): Promise<void> {
  await page.goto(server.url);
  await page.waitForFunction(() =>
    ['v', 'decoy'].every((id) => (document.getElementById(id) as HTMLVideoElement).readyState >= 2),
  );
  await captureMessages(page);
  await page.evaluate((at) => {
    (document.getElementById('decoy') as HTMLVideoElement).currentTime = 0.2;
    const v = document.getElementById('v') as HTMLVideoElement;
    v.addEventListener('ratechange', () => {
      if (v.playbackRate !== 1) v.playbackRate = 1;
    });
    v.currentTime = at;
  }, at);
  await page.waitForFunction(
    (at) => Math.abs((document.getElementById('v') as HTMLVideoElement).currentTime - at) < 0.05,
    at,
  );
}

test.describe('page that resets the playback rate', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(MULTI_PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('probe picks the video under the subtitle region without touching it', async ({ page }) => {
    await openStubbornPage(page, server, 5);
    const probe = await inject(page, pageScan, 8, 4, FX, FY, false);
    expect(probe.score).toBeGreaterThan(0);
    expect(probe.info).toContain('3 video elements, 2 visible');
    expect(probe.info).toMatch(/Chosen: 640x\d+ at \(0, 0\), under the subtitle region, paused, second 5\.0/);
    expect((await videoState(page, 'v')).paused).toBe(true);
  });

  test('the scan mark goes on before the scan starts, stays through it, and comes off on every end', async ({
    page,
  }) => {
    await openStubbornPage(page, server, 5);
    const marks = () =>
      page.evaluate(() => [...document.querySelectorAll('video[data-hardsub-scan]')].map((v) => v.id).join(','));
    // Before the capture: the chosen video only, and nothing else about it changes.
    await inject(page, pageScan, 8, 4, FX, FY, false, null, true);
    expect(await marks()).toBe('v');
    expect((await videoState(page, 'v')).paused).toBe(true);
    // The scan never started (capture refused, say): the mark comes off.
    expect(await inject(page, pageScanUnmark)).toBe('unmarked 1');
    expect(await marks()).toBe('');
    // Marked, then started: still exactly one marked video, and unmark leaves a running scan's mark alone.
    await inject(page, pageScan, 8, 4, FX, FY, false, null, true);
    await page.evaluate(() => document.getElementById('decoy')!.setAttribute('data-hardsub-scan', 'pending'));
    await inject(page, pageScan, 4, 30, FX, FY, true);
    expect(await marks()).toBe('v');
    expect(await inject(page, pageScanUnmark)).toBe('scan running');
    expect(await marks()).toBe('v');
    await inject(page, pageScanStop);
    await waitDone(page);
    expect(await marks()).toBe('');
    expect(await inject(page, pageScanUnmark)).toBe('unmarked 0');
    expectRestored(await videoState(page, 'v'), 5, true);
  });

  test('without the pin it only reaches 1x, and the video is restored afterwards', async ({ page }) => {
    await openStubbornPage(page, server, 5);
    await inject(page, pageScan, 8, 4, FX, FY, true);
    const done = await waitDone(page);
    const n = parseNote(done.note!);
    console.log('unpinned:', done.note);
    expect(n.why).toBe('the requested seconds were scanned');
    expect(n.requested).toBe(8);
    expect(n.realRate).toBeLessThan(1.5);
    expect(n.resets).toBeGreaterThan(0);
    expectRestored(await videoState(page, 'v'), 5, true);
    // The preloaded video is left alone.
    const decoy = await videoState(page, 'decoy');
    expect(decoy.t).toBeCloseTo(0.2, 1);
    expect(decoy.paused).toBe(true);
  });

  test('with the pin it reaches the requested rate, and the video is restored afterwards', async ({ page }) => {
    await openStubbornPage(page, server, 5);
    await inject(page, pageScan, 8, 24, FX, FY, true);
    expect(await inject(page, pagePin, 8)).toBe('rate pinned');
    const done = await waitDone(page);
    const n = parseNote(done.note!);
    console.log('pinned:', done.note);
    expect(n.why).toBe('the requested seconds were scanned');
    expect(n.realRate).toBeGreaterThanOrEqual(6);
    expect(done.t).toBeGreaterThanOrEqual(5 + 24 - 0.5);
    await page.waitForTimeout(200);
    expectRestored(await videoState(page, 'v'), 5, true);
  });

  test('stopping mid-scan restores position, rate and sound', async ({ page }) => {
    await openStubbornPage(page, server, 5);
    await page.evaluate(() => {
      (document.getElementById('v') as HTMLVideoElement).muted = false;
    });
    await inject(page, pageScan, 4, 30, FX, FY, true);
    expect(await inject(page, pagePin, 4)).toBe('rate pinned');
    await page.waitForFunction(() => ((window as any).msgs as { t: number }[]).some((m) => m.t > 7));
    expect((await videoState(page, 'v')).muted).toBe(true); // muted while scanning
    await inject(page, pageScanStop);
    const done = await waitDone(page);
    expect(parseNote(done.note!).why).toBe('the user pressed stop');
    expectRestored(await videoState(page, 'v'), 5, false);
  });
});

test.describe('OCR queue cap (C-04)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(SINGLE_PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('a cap from the driver lowers the rate, lifting it brings the rate back, and the note says so', async ({
    page,
  }) => {
    await page.goto(server.url);
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
    await captureMessages(page);
    expect(await inject(page, pageScanCap, 2)).toBe('no scan running');
    await inject(page, pageScan, 8, 24, FX, FY, true);
    await page.waitForFunction(() => ((window as any).msgs as { t: number }[]).some((m) => m.t > 1));
    expect(await inject(page, pageScanCap, 2)).toBe('capped');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).playbackRate === 2);
    // Below the 1x floor is clamped to 1x.
    expect(await inject(page, pageScanCap, 0.25)).toBe('capped');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).playbackRate === 1);
    expect(await inject(page, pageScanCap, 8)).toBe('capped');
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).playbackRate === 8);
    const done = await waitDone(page, 60_000);
    const n = parseNote(done.note!);
    console.log('ocr cap:', done.note);
    expect(n.ocrSlowTicks).toBeGreaterThan(0);
    expect(n.lowestCap).toBe(1);
    expect(n.holes).toBe('none');
    expectRestored(await videoState(page, 'v'), 0, true);
  });
});

test.describe('slow server', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    // Delivers 3 seconds of video per wall-clock second, slower than the 8x scan rate.
    server = await startServer(SINGLE_PAGE, 3);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('scan throttles itself to the buffer and leaves no unpainted holes', async ({ page }) => {
    await page.goto(server.url);
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
    await captureMessages(page);
    await inject(page, pageScan, 8, 40, FX, FY, true);
    const done = await waitDone(page, 80_000);
    const n = parseNote(done.note!);
    console.log('slow load 3x:', done.note);
    expect(n.slowTicks).toBeGreaterThan(0);
    expect(n.realRate).toBeLessThan(8);
    expect(n.framesShown).toBeGreaterThan(0);
    expect(n.holes).toBe('none');
    // The same spans as numbers, for the saved episode.
    expect(done.holes).toEqual([]);
    expectRestored(await videoState(page, 'v'), 0, true);
  });
});

test.describe('job scan (A-05)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(SINGLE_PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('scans to the end of the video and restores the original rate', async ({ page }) => {
    await page.goto(server.url);
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
    await captureMessages(page);
    await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.playbackRate = 1.5;
      v.currentTime = 30;
    });
    await page.waitForFunction(
      () => Math.abs((document.getElementById('v') as HTMLVideoElement).currentTime - 30) < 0.05,
    );
    const region = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
    // What the background passes for "to the end": far more seconds than any video has.
    const probe = await inject(page, pageScan, 8, 1e7, 0.5, 0.5, false, region);
    expect(probe.box).toMatchObject({ left: 0, top: 0, width: 640, isTop: true, currentTime: 30 });
    expect(probe.box!.duration).toBeCloseTo(40, 0);
    expect(probe.box!.viewWidth).toBe(await page.evaluate(() => innerWidth));
    // The page's devicePixelRatio goes to the scan's diagnostic line (C-02).
    expect(probe.box!.dpr).toBe(await page.evaluate(() => devicePixelRatio));
    await inject(page, pageScan, 8, 1e7, 0.5, 0.5, true, region);
    const done = await waitDone(page);
    expect(parseNote(done.note!).why).toMatch(/the requested seconds were scanned|the video ended/);
    expect(done.t).toBeGreaterThan(39);
    expect(Array.isArray(done.holes)).toBe(true);
    await page.waitForTimeout(200);
    const s = await videoState(page, 'v');
    expect(s.t).toBeCloseTo(30, 1);
    expect(s.rate).toBe(1.5);
    expect(s.paused).toBe(true);
  });
});

test.describe('clock jumping back at the same address', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(SINGLE_PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('a new source at the same address (mid-roll ad, rebuilt MediaSource) ends the scan and seeks back', async ({
    page,
  }) => {
    await page.goto(server.url);
    await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
    await captureMessages(page);
    await page.evaluate(() => {
      (document.getElementById('v') as HTMLVideoElement).currentTime = 10;
    });
    await page.waitForFunction(
      () => Math.abs((document.getElementById('v') as HTMLVideoElement).currentTime - 10) < 0.05,
    );
    await inject(page, pageScan, 4, 1e7, FX, FY, true);
    await page.waitForFunction(() => ((window as any).msgs as { t: number }[]).some((m) => m.t > 13));
    // The player swaps in another source at the same page address and plays it from the start.
    await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.src = '/v.mp4?ad';
      v.currentTime = 0;
      void v.play().catch(() => {});
    });
    const done = await waitDone(page);
    console.log('jump back at the same address:', done.note);
    expect(done.moved).toBeUndefined();
    expect(parseNote(done.note!).why).toMatch(/^the video clock jumped back/);
    // Rule 7: the user is put back where they were, not left at the ad's clock.
    await page.waitForFunction(
      () => Math.abs((document.getElementById('v') as HTMLVideoElement).currentTime - 10) < 0.1,
    );
    const s = await videoState(page, 'v');
    expect(s.marked).toBe(false);
    expect(s.ownRateProp).toBe(false);
    expect(s.paused).toBe(true);
  });
});
