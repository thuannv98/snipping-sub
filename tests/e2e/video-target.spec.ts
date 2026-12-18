import { expect, test, type Page } from '@playwright/test';
import { pageScan } from '../../lib/page-scan';
import { findVideoTarget, type VideoTargetHint } from '../../lib/video-target';
import type { RegionFrac } from '../../lib/types';
import { inject, startServer, type MockServer } from './helpers';

/**
 * `findVideoTarget` duplicates the rule inside `pageScan` (which must stay self-contained). Both are injected into the
 * same mock pages by source text, and must pick the same element. Each video is parked at a different second so the
 * pick can be read from `pageScan`'s description ("second 5.0/40").
 */

/** Like the page-scan multi-video page: a preloaded decoy under `v`, and a video outside the viewport. */
const STACKED_PAGE = `<!doctype html><style>video{position:absolute;left:0;top:0}</style>
<video id=decoy src=/v.mp4?d width=640 muted preload=auto></video>
<video id=off src=/v.mp4?o width=640 muted style="top:2000px"></video>
<video id=v src=/v.mp4 width=640 muted></video>`;

/** Two videos side by side; the subtitle point is on the right one. */
const SIDE_PAGE = `<!doctype html><style>video{position:absolute;top:0}</style>
<video id=left src=/v.mp4?l width=400 muted preload=auto style="left:0"></video>
<video id=right src=/v.mp4?r width=400 muted preload=auto style="left:420px"></video>`;

const TIMES: Record<string, number> = { decoy: 0.2, off: 3.4, v: 5, left: 7.6, right: 2.2 };

async function open(page: Page, server: MockServer, ids: string[]): Promise<void> {
  await page.goto(server.url);
  await page.waitForFunction(
    (ids) => ids.every((id) => (document.getElementById(id) as HTMLVideoElement).readyState >= 2),
    ids,
  );
  await page.evaluate((times) => {
    for (const v of document.querySelectorAll('video')) v.currentTime = times[v.id]!;
  }, TIMES);
  await page.waitForFunction(
    (times) => [...document.querySelectorAll('video')].every((v) => Math.abs(v.currentTime - times[v.id]!) < 0.05),
    TIMES,
  );
}

/** Id of the element `pageScan` picks, read from the "second N" of its "Chosen:" description. */
async function pageScanPick(page: Page, fx: number, fy: number): Promise<string> {
  const probe = await inject(page, pageScan, 8, 4, fx, fy, false);
  const m = /Chosen: .*?second ([\d.]+)\//.exec(probe.info);
  expect(m, probe.info).not.toBeNull();
  const id = Object.keys(TIMES).find((k) => TIMES[k]!.toFixed(1) === m![1]);
  expect(id, probe.info).toBeDefined();
  return id!;
}

/** Id of the element `pageScan` picks in region form (what the job's scan uses), checked against the box it reports. */
async function pageScanRegionPick(page: Page, region: RegionFrac): Promise<string> {
  const probe = await inject(page, pageScan, 8, 4, 0.5, 0.5, false, region);
  const m = /Chosen: .*?second ([\d.]+)\//.exec(probe.info);
  expect(m, probe.info).not.toBeNull();
  const id = Object.keys(TIMES).find((k) => TIMES[k]!.toFixed(1) === m![1])!;
  const rect = await page.evaluate((id) => {
    const r = document.getElementById(id)!.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, id);
  expect(probe.box).toMatchObject(rect);
  return id;
}

/** Id of the element `findVideoTarget` picks, injected by source text like `pageScan`. */
function targetPick(page: Page, hint: VideoTargetHint): Promise<string | null> {
  return page.evaluate(
    ([src, hint]) => ((0, eval)(`(${src})`)(hint) as { video: HTMLVideoElement } | null)?.video.id ?? null,
    [findVideoTarget.toString(), hint] as const,
  );
}

test.describe('findVideoTarget and pageScan pick the same video', () => {
  let stacked: MockServer;
  let side: MockServer;
  test.beforeAll(async () => {
    stacked = await startServer(STACKED_PAGE);
    side = await startServer(SIDE_PAGE);
  });
  test.afterAll(async () => {
    await stacked.close();
    await side.close();
  });

  test('stacked videos: the topmost one at the subtitle point', async ({ page }) => {
    await open(page, stacked, ['v', 'decoy']);
    const [fx, fy] = [0.25, 0.4];
    expect(await pageScanPick(page, fx, fy)).toBe('v');
    expect(await targetPick(page, { point: { fx, fy } })).toBe('v');
    // Region form (what the overlay uses): the region's centre on each candidate's own box.
    const region: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
    expect(await targetPick(page, { region })).toBe('v');
    expect(await pageScanRegionPick(page, region)).toBe('v');
  });

  test('side by side videos: the one under the subtitle point', async ({ page }) => {
    await open(page, side, ['left', 'right']);
    const fy = 100 / (await page.evaluate(() => innerHeight));
    for (const [x, want] of [
      [600, 'right'],
      [200, 'left'],
    ] as const) {
      const fx = x / (await page.evaluate(() => innerWidth));
      expect(await pageScanPick(page, fx, fy)).toBe(want);
      expect(await targetPick(page, { point: { fx, fy } })).toBe(want);
    }
    // Region form: every candidate is scored on its own box, so the stack depth and the clock decide.
    const region: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
    expect(await pageScanRegionPick(page, region)).toBe(await targetPick(page, { region }));
  });

  test('no visible video: both find nothing', async ({ page }) => {
    await page.setContent('<p>no video</p>');
    expect((await inject(page, pageScan, 8, 4, 0.5, 0.5, false)).score).toBe(0);
    expect(await targetPick(page, { point: { fx: 0.5, fy: 0.5 } })).toBeNull();
  });
});
