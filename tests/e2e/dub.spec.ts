import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import type { DubStatus, OverlayCuesMsg, OverlayDubMsg } from '../../lib/overlay-protocol';
import type { Cue, RegionFrac } from '../../lib/types';
import { startServer, type MockServer } from './helpers';

/**
 * Dubbing (B-11) in the overlay content script as shipped (the built `content-scripts/overlay.js`), on a mock page
 * whose `speechSynthesis` is a fake that logs every call and "speaks" for the estimated time of each line. The real
 * voice, Chrome's autoplay rule for speech and Douyin's player are for a human to check (B-11 "Chờ người kiểm").
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/overlay.js', import.meta.url));

const PAGE = `<!doctype html><style>
body { margin: 0; }
#wrap { position: relative; width: 80vw; margin: 40px auto; }
video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
</style>
<div id=wrap><video id=v src=/v.mp4 muted></video></div>`;

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

/** Cue k covers [2k + 0.5, 2k + 1.7): three syllables, about 0.7 s of speech at rate 1. */
const CUES: Cue[] = Array.from({ length: 20 }, (_, k) => ({
  start: 2 * k + 0.5,
  end: 2 * k + 1.7,
  source: `source ${k}`,
  text: `dòng số ${k}`,
}));

/** Installed before any page script: the fake voice. `window.__tts` holds the log. */
function fakeSpeech(): void {
  const w = window as any;
  const log: Array<{ type: 'speak' | 'cancel'; text?: string; rate?: number; at: number; volume?: number }> = [];
  let current: { u: any; timer: ReturnType<typeof setTimeout> } | null = null;
  const video = () => document.getElementById('v') as HTMLVideoElement | null;
  const end = (type: 'onend' | 'onerror', error?: string) => {
    if (!current) return;
    const { u, timer } = current;
    clearTimeout(timer);
    current = null;
    // Like Chrome: the event of a cancelled utterance arrives later, asynchronously.
    setTimeout(() => u[type]?.({ error }), 0);
  };
  w.SpeechSynthesisUtterance = class {
    text: string;
    rate = 1;
    lang = '';
    voice: unknown = null;
    onend: unknown = null;
    onerror: unknown = null;
    constructor(text: string) {
      this.text = text;
    }
  };
  const synth = {
    speaking: false,
    getVoices: () => [
      { name: 'Samantha', lang: 'en-US', localService: true },
      { name: 'Linh', lang: 'vi-VN', localService: true },
    ],
    addEventListener() {},
    removeEventListener() {},
    speak(u: any) {
      // Chrome would queue it behind the current one; the driver must never let that happen.
      if (current) w.__overlaps++;
      const entry = { type: 'speak' as const, text: u.text, rate: u.rate, at: video()?.currentTime ?? NaN };
      log.push(entry);
      // The volume once the driver has applied the step that started this line.
      queueMicrotask(() => ((entry as any).volume = video()?.volume));
      const ms = ((u.text.split(/\s+/).length / 4.5) * 1000) / u.rate;
      current = { u, timer: setTimeout(() => end('onend'), ms) };
    },
    cancel() {
      log.push({ type: 'cancel', at: video()?.currentTime ?? NaN });
      end('onerror', 'interrupted');
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  w.__tts = log;
  w.__overlaps = 0;
  // Every volume the video goes through.
  w.__volumes = [] as number[];
  document.addEventListener('volumechange', (e) => w.__volumes.push((e.target as HTMLVideoElement).volume), true);
}

async function open(page: Page, server: MockServer): Promise<void> {
  await page.addInitScript(fakeSpeech);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.url);
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  await page.evaluate(() => {
    const w = window as any;
    const listeners: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown)[] = [];
    w.__diag = [] as string[];
    w.chrome = {
      runtime: {
        id: 'test-extension',
        sendMessage: async (m: { type?: string; line?: string }) => {
          if (m.type === 'dub-diag') w.__diag.push(m.line);
          return null;
        },
        onMessage: {
          addListener: (fn: any) => listeners.push(fn),
          removeListener: (fn: any) => listeners.splice(listeners.indexOf(fn), 1),
        },
      },
    };
    // Delivers like chrome.tabs.sendMessage: resolves with the reply, also an asynchronous one.
    w.__deliver = (msg: unknown) =>
      new Promise((resolve) => {
        for (const fn of listeners) fn(msg, {}, resolve);
      });
    (document.getElementById('v') as HTMLVideoElement).volume = 0.7;
  });
  await page.addScriptTag({ path: SCRIPT });
}

const cuesMsg: OverlayCuesMsg = { type: 'overlay-cues', cues: CUES, region: REGION, cueLeadSeconds: 0 };

function deliver(page: Page, msg: unknown): Promise<unknown> {
  return page.evaluate((m) => (window as any).__deliver(m), msg);
}

function dub(page: Page, on: boolean, duck = 0.25): Promise<DubStatus> {
  const msg: OverlayDubMsg = { type: 'overlay-dub', dub: { on, duck } };
  return deliver(page, msg) as Promise<DubStatus>;
}

type Entry = { type: 'speak' | 'cancel'; text?: string; rate?: number; at: number; volume?: number };
const log = (page: Page) => page.evaluate(() => (window as any).__tts as Entry[]);
const spoken = async (page: Page) => (await log(page)).filter((e) => e.type === 'speak');
const volume = (page: Page) => page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).volume);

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

const pause = (page: Page) =>
  page.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement;
    v.pause();
    return v.currentTime;
  });

test.describe('dubbing (B-11)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test.beforeEach(async ({ page }) => {
    await open(page, server);
    expect(await deliver(page, cuesMsg)).toEqual({ ok: true });
    // Forget the page's own volume setup (open() sets 0.7).
    await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
    await page.evaluate(() => ((window as any).__volumes = []));
  });

  test('reads each line exactly once during continuous play, ducking the video meanwhile', async ({ page }) => {
    expect(await dub(page, true)).toMatchObject({ on: true, overlay: true, voice: 'Linh (vi-VN)' });
    await play(page, 0, 2);
    await page.waitForTimeout(6000);
    const stoppedAt = await pause(page);
    expect(stoppedAt).toBeGreaterThan(10);
    const said = await spoken(page);
    // Every line that started before the pause (but one right at the edge), in order, once each.
    const want = CUES.filter((c) => c.start < stoppedAt - 0.1).map((c) => c.text);
    expect(said.map((e) => e.text).slice(0, want.length)).toEqual(want);
    expect(said.length).toBeLessThanOrEqual(want.length + 1);
    // Read at the playback rate, with the video at a quarter of its volume.
    expect(said.every((e) => e.rate === 2)).toBe(true);
    expect(said.every((e) => Math.abs(e.volume! - 0.7 * 0.25) < 1e-6)).toBe(true);
    // Each line was read while it was on screen.
    for (const e of said) {
      const c = CUES.find((c) => c.text === e.text)!;
      expect(e.at).toBeGreaterThanOrEqual(c.start);
      expect(e.at).toBeLessThan(c.end);
    }
    expect(await page.evaluate(() => (window as any).__overlaps)).toBe(0);
    // After the pause the volume comes back.
    await expect.poll(() => volume(page)).toBe(0.7);
  });

  test('pause cancels the line at once; playing again reads the line on screen', async ({ page }) => {
    await dub(page, true);
    await play(page, 4.55);
    await expect.poll(async () => (await spoken(page)).length).toBe(1);
    await pause(page);
    const entries = await log(page);
    expect(entries.map((e) => e.type)).toEqual(['speak', 'cancel']);
    await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).play());
    await expect.poll(async () => (await spoken(page)).map((e) => e.text)).toEqual(['dòng số 2', 'dòng số 2']);
  });

  test('does not speak while a line is being edited', async ({ page }) => {
    await dub(page, true);
    await play(page, 2.55);
    await expect.poll(async () => (await spoken(page)).length).toBe(1);
    await page.keyboard.press('e'); // opens the editor and pauses the video
    await expect.poll(async () => (await log(page)).at(-1)?.type).toBe('cancel');
    // Even with the video playing underneath, nothing is read until the editor closes.
    await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).play());
    await page.waitForTimeout(2500);
    expect((await spoken(page)).length).toBe(1);
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await spoken(page)).length).toBeGreaterThan(1);
  });

  test('dub off: back to the original volume, then no speak call and the volume untouched', async ({ page }) => {
    await dub(page, true);
    await play(page, 0.55);
    await expect.poll(() => volume(page)).toBeCloseTo(0.7 * 0.25);
    const off = await dub(page, false);
    expect(off.on).toBe(false);
    expect(await volume(page)).toBe(0.7);
    const before = (await spoken(page)).length;
    const volumes = await page.evaluate(() => (window as any).__volumes.length);
    await page.waitForTimeout(4000);
    expect((await spoken(page)).length).toBe(before);
    expect(await page.evaluate(() => (window as any).__volumes.length)).toBe(volumes);
    expect(await volume(page)).toBe(0.7);
    // The session's diagnostic line went to the service worker.
    const diag = await page.evaluate(() => (window as any).__diag as string[]);
    expect(diag.at(-1)).toMatch(/^Dub: started \d+ utterances for 20 lines/);
  });

  test('never touches speech or volume when dubbing was never turned on', async ({ page }) => {
    await play(page, 0, 2);
    await page.waitForTimeout(3000);
    await pause(page);
    expect(await log(page)).toEqual([]);
    expect(await page.evaluate(() => (window as any).__volumes)).toEqual([]);
  });

  test('removing the overlay stops the voice and gives the volume back', async ({ page }) => {
    await dub(page, true);
    await play(page, 0.55);
    await expect.poll(() => volume(page)).toBeCloseTo(0.7 * 0.25);
    await deliver(page, { type: 'overlay-remove' });
    await expect.poll(() => volume(page)).toBe(0.7);
    expect((await log(page)).at(-1)!.type).toBe('cancel');
  });

  test('keeps reading in fullscreen', async ({ page }) => {
    await dub(page, true);
    await page.evaluate(() => document.getElementById('wrap')!.requestFullscreen());
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('wrap');
    await play(page, 0.4);
    await expect.poll(async () => (await spoken(page)).map((e) => e.text)).toEqual(['dòng số 0']);
    await expect.poll(async () => (await spoken(page)).length, { timeout: 5000 }).toBe(2);
  });

  test('the dubbing choice can come with the cues (auto-show, another video)', async ({ page }) => {
    await deliver(page, { ...cuesMsg, dub: { on: true, duck: 0.5 } });
    await play(page, 0.55);
    await expect.poll(async () => (await spoken(page)).length).toBe(1);
    await expect.poll(() => volume(page)).toBeCloseTo(0.35);
  });
});
