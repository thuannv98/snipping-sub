import { expect, test, type Page } from '@playwright/test';
import { createJob, type JobDeps, type ScanOutcome } from '../../lib/job';
import type { JobStatus } from '../../lib/job-protocol';
import type { OverlayCuesMsg } from '../../lib/overlay-protocol';
import { pagePin, pageScan } from '../../lib/page-scan';
import { createStore, episodeKey, MemoryStorage } from '../../lib/store';
import type { RegionFrac } from '../../lib/types';
import {
  captureMessages,
  inject,
  messages,
  parseNote,
  startServer,
  waitDone,
  type MockServer,
  type VtMsg,
} from './helpers';

/**
 * C-10: the page moves to another video while the scan fast-forwards through the end of the current one, the way
 * YouTube autoplay does it: same <video> element, new source, new URL through history.pushState, no reload.
 *
 * The real job machine (lib/job.ts) and store run here in Node. Its scan step is a small adapter doing what
 * lib/scan-driver.ts does with the page (probe, start, pin, wait for the `vt` message with `done`, pass `moved` on as
 * `pageMoved`), without the tab capture and OCR, which need the extension: it returns one made-up line inside the
 * scanned span. `pageKey` reads the page's URL, like the background reads the tab's.
 */

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
const START_AT = 30;

/** Plays A from `/watch/A`. `window.autoplayNext()` loads B into the same element and moves the URL to `/watch/B`. */
const PAGE = `<!doctype html><video id=v src=/v.mp4?a width=640 style="position:absolute;left:0;top:0"></video>
<script>
  const v = document.getElementById('v');
  window.autoplayNext = () => {
    history.pushState({}, '', '/watch/B');
    v.src = '/v.mp4?b';
    void v.play().catch(() => {});
  };
  window.switchAt = Infinity;
  v.addEventListener('timeupdate', () => {
    if (v.currentTime >= window.switchAt) {
      window.switchAt = Infinity;
      window.autoplayNext();
    }
  });
</script>`;

type VideoState = {
  t: number;
  rate: number;
  paused: boolean;
  muted: boolean;
  marked: boolean;
  ownRateProp: boolean;
  src: string;
};

function videoState(page: Page): Promise<VideoState> {
  return page.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement;
    return {
      t: v.currentTime,
      rate: v.playbackRate,
      paused: v.paused,
      muted: v.muted,
      marked: v.hasAttribute('data-hardsub-scan'),
      ownRateProp: Object.prototype.hasOwnProperty.call(v, 'playbackRate'),
      src: new URL(v.currentSrc || v.src).search,
    };
  });
}

/** The job with its side effects faked, apart from the page scan, which runs on `page`. */
async function harness(page: Page, urlA: string, onTranslate: () => Promise<void> = async () => {}) {
  const store = createStore(new MemoryStorage());
  await store.putRegion(urlA, REGION);
  await store.putKey('gemini', 'sk-test');
  await store.putSettings({ scanRate: 8 });
  const session = new MemoryStorage();
  const states: JobStatus[] = [];
  const overlays: OverlayCuesMsg[] = [];
  let done: VtMsg | undefined;
  const deps: JobDeps = {
    store,
    session: {
      load: async () => (await session.get('job')).job as JobStatus | undefined,
      save: (s) => session.set({ job: s }),
    },
    broadcast: (s) => void states.push(s),
    async scan(req): Promise<ScanOutcome> {
      const probe = await inject(page, pageScan, req.rate, 1e7, 0.5, 0.5, false, req.region);
      expect(probe.box?.currentTime).toBeCloseTo(START_AT, 1);
      await inject(page, pageScan, req.rate, 1e7, 0.5, 0.5, true, req.region);
      await inject(page, pagePin, req.rate);
      done = await waitDone(page);
      const from = probe.box!.currentTime;
      return {
        cues: [{ start: from + 1, end: from + 2, source: '你好' }],
        videoSeconds: done.t - from,
        scanRate: 8,
        holes: done.holes ?? [],
        ...(done.moved ? { pageMoved: true } : {}),
      };
    },
    cleanupScan: async () => {},
    translate: async (cues) => {
      await onTranslate();
      return { cues: cues.map((c) => ({ ...c, text: 'Xin chào' })), errors: [], diag: '', calls: 1 };
    },
    showOverlay: async (_tabId, msg) => void overlays.push(msg),
    pageKey: async () => episodeKey(page.url()),
  };
  return { job: createJob(deps), store, states, overlays, done: () => done! };
}

async function openA(page: Page, server: MockServer): Promise<string> {
  const urlA = `${server.url}watch/A`;
  await page.goto(urlA);
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  await captureMessages(page);
  await page.evaluate((at) => {
    (document.getElementById('v') as HTMLVideoElement).currentTime = at;
  }, START_AT);
  await page.waitForFunction(
    (at) => Math.abs((document.getElementById('v') as HTMLVideoElement).currentTime - at) < 0.05,
    START_AT,
  );
  return urlA;
}

test.describe('page moves to another video (C-10)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('during the scan: ends there, saves under the scanned video, ends ready and flagged', async ({ page }) => {
    const urlA = await openA(page, server);
    const keyA = episodeKey(urlA);
    const keyB = episodeKey(`${server.url}watch/B`);
    expect(keyA).not.toBe(keyB);
    // Autoplay kicks in just before the end of A, while the scan fast-forwards through it.
    await page.evaluate(() => ((window as any).switchAt = 38));
    const h = await harness(page, urlA);

    expect(await h.job.start({ tabId: 1, url: urlA })).toMatchObject({ phase: 'scanning', episodeKey: keyA });
    await h.job.settled();

    const done = h.done();
    console.log('moved during scan:', done.note);
    expect(done.moved).toBe(true);
    expect(parseNote(done.note!).why).toMatch(/^the page moved to another video \(.*the video source changed/);
    // The scanned span ends on A's clock, not on B's.
    expect(done.t).toBeGreaterThanOrEqual(37);
    expect(done.t).toBeLessThan(40);
    expect((await messages(page)).filter((m) => m.done)).toHaveLength(1);

    expect(page.url()).toBe(`${server.url}watch/B`);
    const ep = await h.store.getEpisode(keyA);
    expect(ep).toMatchObject({ key: keyA, url: urlA });
    expect(ep!.cues.map((c) => c.text)).toEqual(['Xin chào']);
    expect(await h.store.getEpisode(keyB)).toBeUndefined();

    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: 1, episodeKey: keyA, progress: 1, pageMoved: true });
    expect(h.states.map((s) => s.phase)).toEqual(['scanning', 'translating', 'ready']);
    expect(h.overlays.map((o) => o.episodeKey)).toEqual([keyA]);

    // The element now holds B: unpinned, rate and sound put back, paused, and not seeked to A's start position.
    await page.waitForTimeout(200);
    const s = await videoState(page);
    expect(s.src).toBe('?b');
    expect(s.marked).toBe(false);
    expect(s.ownRateProp).toBe(false);
    expect(s.rate).toBe(1);
    expect(s.muted).toBe(false);
    expect(s.paused).toBe(true);
    expect(s.t).toBeLessThan(START_AT - 10);
  });

  test('during translation: the scan restores A as usual, then ready is flagged', async ({ page }) => {
    const urlA = await openA(page, server);
    const keyA = episodeKey(urlA);
    let atScanEnd: VideoState | undefined;
    const h = await harness(page, urlA, async () => {
      // The scan is over: A was put back (rule 7). Then the page moves on while the translation runs.
      atScanEnd = await videoState(page);
      await page.evaluate(() => (window as any).autoplayNext());
      await page.waitForURL(/\/watch\/B$/);
    });

    await h.job.start({ tabId: 1, url: urlA });
    await h.job.settled();

    expect(h.done().moved).toBeUndefined();
    expect(parseNote(h.done().note!).why).toMatch(/the requested seconds were scanned|the video ended/);
    expect(atScanEnd).toMatchObject({ src: '?a', rate: 1, paused: true, muted: false, marked: false });
    expect(atScanEnd!.t).toBeCloseTo(START_AT, 1);

    expect(await h.store.getEpisode(keyA)).toMatchObject({ key: keyA, url: urlA });
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: 1, episodeKey: keyA, progress: 1, pageMoved: true });
  });

  test('no move: plain ready, A restored', async ({ page }) => {
    const urlA = await openA(page, server);
    const keyA = episodeKey(urlA);
    const h = await harness(page, urlA);
    await h.job.start({ tabId: 1, url: urlA });
    await h.job.settled();
    expect(h.done().moved).toBeUndefined();
    expect(await h.job.get()).toEqual({ phase: 'ready', tabId: 1, episodeKey: keyA, progress: 1 });
    await page.waitForTimeout(200);
    const s = await videoState(page);
    expect(s).toMatchObject({ src: '?a', rate: 1, paused: true, muted: false, marked: false, ownRateProp: false });
    expect(s.t).toBeCloseTo(START_AT, 1);
  });
});
