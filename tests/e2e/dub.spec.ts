import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_RATE } from '../../lib/dub';
import { tailLevel } from '../../lib/duck';
import type { DubStatus, OverlayCuesMsg, OverlayDubMsg } from '../../lib/overlay-protocol';
import type { Cue, RegionFrac } from '../../lib/types';
import { openShadowRoots, startServer, type MockServer } from './helpers';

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

/**
 * Installed before any page script: the fake voice. `window.__tts` holds the log. Like Chrome, an utterance whose
 * voice object is not in the current voice list is read with the default voice (Samantha); `voice` in the log is the
 * voice really heard. `window.__reloadVoices()` replaces the voice objects and fires `voiceschanged`, as Chrome does
 * when it reloads the list.
 */
function fakeSpeech(): void {
  const w = window as any;
  const log: Array<{
    type: 'speak' | 'cancel';
    text?: string;
    rate?: number;
    at: number;
    volume?: number;
    voice?: string;
  }> = [];
  const makeVoices = () => [
    { name: 'Samantha', lang: 'en-US', localService: true, voiceURI: 'Samantha', default: true },
    { name: 'Linh', lang: 'vi-VN', localService: true, voiceURI: 'Linh', default: false },
  ];
  let voices = makeVoices();
  const voiceListeners = new Set<() => void>();
  w.__reloadVoices = () => {
    voices = makeVoices();
    for (const fn of voiceListeners) fn();
  };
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
    onstart: unknown = null;
    constructor(text: string) {
      this.text = text;
    }
  };
  const synth = {
    speaking: false,
    getVoices: () => voices,
    addEventListener: (_type: string, fn: () => void) => voiceListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => voiceListeners.delete(fn),
    speak(u: any) {
      // Chrome would queue it behind the current one; the driver must never let that happen.
      if (current) w.__overlaps++;
      const heard = voices.includes(u.voice) ? u.voice : voices.find((v) => v.default);
      const entry = {
        type: 'speak' as const,
        text: u.text,
        rate: u.rate,
        at: video()?.currentTime ?? NaN,
        voice: heard?.name,
      };
      log.push(entry);
      // The volume once the driver has applied the step that started this line.
      queueMicrotask(() => ((entry as any).volume = video()?.volume));
      const ms = ((u.text.split(/\s+/).length / 4.5) * 1000) / u.rate;
      current = { u, timer: setTimeout(() => end('onend'), ms) };
      setTimeout(() => u.onstart?.({}), 0);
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
  // The same with the video time of each change.
  w.__volumeLog = [] as Array<{ v: number; t: number }>;
  document.addEventListener(
    'volumechange',
    (e) => {
      const v = e.target as HTMLVideoElement;
      w.__volumes.push(v.volume);
      w.__volumeLog.push({ v: v.volume, t: v.currentTime });
    },
    true,
  );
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
  await openShadowRoots(page);
  await page.addScriptTag({ path: SCRIPT });
}

const cuesMsg: OverlayCuesMsg = { type: 'overlay-cues', cues: CUES, region: REGION, cueLeadSeconds: 0 };

function deliver(page: Page, msg: unknown): Promise<unknown> {
  return page.evaluate((m) => (window as any).__deliver(m), msg);
}

function dub(page: Page, on: boolean, duck = 0.25, rate = DEFAULT_BASE_RATE): Promise<DubStatus> {
  const msg: OverlayDubMsg = { type: 'overlay-dub', dub: { on, duck, rate } };
  return deliver(page, msg) as Promise<DubStatus>;
}

type Entry = { type: 'speak' | 'cancel'; text?: string; rate?: number; at: number; volume?: number; voice?: string };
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
    await page.evaluate(() => {
      (window as any).__volumes = [];
      (window as any).__volumeLog = [];
    });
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
    // Read at the base speed times the playback rate (every line fits), by Linh, with the video at a quarter of its
    // volume.
    expect(said.every((e) => Math.abs(e.rate! - 2 * DEFAULT_BASE_RATE) < 1e-9)).toBe(true);
    expect(said.every((e) => e.voice === 'Linh')).toBe(true);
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

  test('keeps the Vietnamese voice when the voice list is reloaded with new objects', async ({ page }) => {
    await dub(page, true);
    await play(page, 0);
    await expect.poll(async () => (await spoken(page)).length).toBe(1);
    await page.evaluate(() => (window as any).__reloadVoices());
    await expect.poll(async () => (await spoken(page)).length, { timeout: 5000 }).toBeGreaterThanOrEqual(3);
    await pause(page);
    expect((await spoken(page)).map((e) => e.voice)).toEqual((await spoken(page)).map(() => 'Linh'));
  });

  test('reads ellipses as a short pause, and reports the voice, speeds and calibration', async ({ page }) => {
    const cues: Cue[] = [
      { start: 0.5, end: 1.9, source: 'a', text: 'Anh... đi đi' },
      { start: 2.5, end: 3.9, source: 'b', text: 'Thôi được…' },
      { start: 4.5, end: 5.9, source: 'c', text: 'dòng số ba' },
    ];
    await deliver(page, { ...cuesMsg, cues });
    await dub(page, true);
    await play(page, 0.4);
    await expect.poll(async () => (await spoken(page)).length, { timeout: 8000 }).toBe(3);
    expect((await spoken(page)).map((e) => e.text)).toEqual(['Anh, đi đi', 'Thôi được.', 'dòng số ba']);
    await pause(page);
    await dub(page, false);
    const diag = await page.evaluate(() => (window as any).__diag as string[]);
    expect(diag.at(-1)).toMatch(/voice Linh \(vi-VN\); duck 0\.25; base 1\.65, speed avg 1\.65, min 1\.65, max 1\.65/);
    // The fake voice reads 4.5 syllables a second, so the measured speed stays near it.
    const sps = Number(/([\d.]+) syllables\/s at rate 1 from (\d+) lines/.exec(diag.at(-1)!)![1]);
    expect(sps).toBeGreaterThan(3.5);
    expect(sps).toBeLessThan(5.5);
  });

  test('holds the tail level across a short gap, fades back after a long one', async ({ page }) => {
    // Lines 0 and 1 are 0.8 s apart (under HOLD_GAP_S); line 2 comes 2.3 s after line 1.
    const cues: Cue[] = [
      { start: 0.5, end: 1.7, source: 'a', text: 'dòng số không' },
      { start: 2.5, end: 3.7, source: 'b', text: 'dòng số một' },
      { start: 6, end: 7, source: 'c', text: 'dòng số hai' },
    ];
    await deliver(page, { ...cuesMsg, cues });
    await dub(page, true);
    await play(page, 0.4, 2);
    await expect.poll(async () => (await spoken(page)).length, { timeout: 8000 }).toBe(3);
    await pause(page);
    const vols = await page.evaluate(() => (window as any).__volumeLog as Array<{ v: number; t: number }>);
    const tail = 0.7 * tailLevel(0.25);
    // From the first line to the end of the second: ducked or at the tail, never back up in the gap.
    const held = vols.filter((e) => e.t >= 0.5 && e.t < 3.7);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((e) => e.v <= tail + 1e-6)).toBe(true);
    expect(held.some((e) => Math.abs(e.v - tail) < 1e-6)).toBe(true);
    // After the second line, before the third: a fade back to exactly the user's volume.
    const gap = vols.filter((e) => e.t >= 3.7 && e.t < 6);
    expect(gap.some((e) => e.v === 0.7)).toBe(true);
    expect(gap.length).toBeGreaterThan(2); // in steps, not one jump
    // The third line ducks again.
    expect((await spoken(page)).at(-1)!.volume).toBeCloseTo(0.7 * 0.25);
    await dub(page, false);
    expect(await volume(page)).toBe(0.7);
    const diag = await page.evaluate(() => (window as any).__diag as string[]);
    expect(diag.at(-1)).toMatch(/ended before the line \d+ times/);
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

test.describe('dubbing overlapping lines (imported files)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('reads lines on screen together in start order, one after the other, never cutting', async ({ page }) => {
    await open(page, server);
    // Two speakers at the same time (same start and end, no source: an imported SRT), then a sign under dialogue.
    const cues: Cue[] = [
      { start: 0.5, end: 4, source: '', text: 'người thứ nhất nói' },
      { start: 0.5, end: 4, source: '', text: 'người thứ hai đáp' },
      { start: 5, end: 9, source: '', text: 'biển hiệu cửa hàng' },
      { start: 5.5, end: 8, source: '', text: 'vào đây đi' },
    ];
    expect(await deliver(page, { ...cuesMsg, cues })).toEqual({ ok: true });
    expect(await dub(page, true)).toMatchObject({ on: true, overlay: true });
    await play(page, 0);
    await page.waitForTimeout(8500);
    await pause(page);
    const entries = await log(page);
    // The pause at the end cancels the last utterance, if it is still running; nothing is cancelled before.
    const beforePause = entries.slice(0, entries.findLastIndex((e) => e.type === 'speak') + 1);
    expect(beforePause.map((e) => e.type)).toEqual(['speak', 'speak', 'speak', 'speak']);
    expect(beforePause.map((e) => e.text)).toEqual(cues.map((c) => c.text));
    expect(await page.evaluate(() => (window as any).__overlaps)).toBe(0);
    // Each one starts while its line is on screen.
    beforePause.forEach((e, i) => {
      expect(e.at).toBeGreaterThanOrEqual(cues[i]!.start);
      expect(e.at).toBeLessThan(cues[i]!.end);
    });
  });
});
