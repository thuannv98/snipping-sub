import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_RATE } from '../../lib/dub';
import { pageScan, pageScanStop } from '../../lib/page-scan';
import { DEFAULT_CAPTION_STYLE } from '../../lib/store';
import type { OverlayCuesMsg, OverlayDubMsg, OverlayStyleMsg } from '../../lib/overlay-protocol';
import type { Cue, RegionFrac } from '../../lib/types';
import { openShadowRoots, startServer, type MockServer } from './helpers';

/**
 * A rescan ("Quét lại") of an episode whose translation is on screen: the overlay must not be in the pictures the tab
 * capture takes, and the dubbing must not read at the scan's speed. The built overlay content script and the real
 * `pageScan` run on a mock page; `speechSynthesis` is a fake that logs its calls (as in dub.spec.ts).
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/overlay.js', import.meta.url));

// Not muted, so the test can tell the scan's mute from the original state.
const PAGE = `<!doctype html><style>
body { margin: 0; }
#wrap { position: relative; width: 80vw; margin: 40px auto; }
video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
</style>
<div id=wrap><video id=v src=/v.mp4></video></div>`;

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

/** Cue k covers [2k + 0.5, 2k + 1.7). */
const CUES: Cue[] = Array.from({ length: 20 }, (_, k) => ({
  start: 2 * k + 0.5,
  end: 2 * k + 1.7,
  source: `source ${k}`,
  text: `dòng số ${k}`,
}));

function fakeSpeech(): void {
  const w = window as any;
  const log: Array<{ type: 'speak' | 'cancel'; text?: string; at: number }> = [];
  const voices = [{ name: 'Linh', lang: 'vi-VN', localService: true, voiceURI: 'Linh', default: true }];
  let current: { u: any; timer: ReturnType<typeof setTimeout> } | null = null;
  const video = () => document.getElementById('v') as HTMLVideoElement | null;
  const end = (type: 'onend' | 'onerror', error?: string) => {
    if (!current) return;
    const { u, timer } = current;
    clearTimeout(timer);
    current = null;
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
    getVoices: () => voices,
    addEventListener: () => {},
    removeEventListener: () => {},
    speak(u: any) {
      log.push({ type: 'speak', text: u.text, at: video()?.currentTime ?? NaN });
      // Long enough to still be speaking when the scan starts.
      current = { u, timer: setTimeout(() => end('onend'), 4000) };
      setTimeout(() => u.onstart?.({}), 0);
    },
    cancel() {
      log.push({ type: 'cancel', at: video()?.currentTime ?? NaN });
      end('onerror', 'interrupted');
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  w.__tts = log;
}

async function open(page: Page, server: MockServer): Promise<void> {
  await page.addInitScript(fakeSpeech);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.url);
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  await page.evaluate(() => {
    const w = window as any;
    const listeners: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown)[] = [];
    w.__vt = [] as Array<{ done: boolean }>;
    w.chrome = {
      runtime: {
        id: 'test-extension',
        sendMessage: async (m: { type?: string; done?: boolean }) => {
          if (m.type === 'vt') w.__vt.push(m);
          // A hand edit (B-06): recorded and saved.
          if (m.type === 'overlay-edit') {
            (w.__edits ??= []).push(m);
            return { ok: true };
          }
          return null;
        },
        onMessage: {
          addListener: (fn: any) => listeners.push(fn),
          removeListener: (fn: any) => listeners.splice(listeners.indexOf(fn), 1),
        },
      },
    };
    w.__deliver = (msg: unknown) =>
      new Promise((resolve) => {
        for (const fn of listeners) fn(msg, {}, resolve);
      });
    (document.getElementById('v') as HTMLVideoElement).volume = 0.7;
  });
  await openShadowRoots(page);
  await page.addScriptTag({ path: SCRIPT });
}

const deliver = (page: Page, msg: unknown) => page.evaluate((m) => (window as any).__deliver(m), msg);
const cuesMsg: OverlayCuesMsg = { type: 'overlay-cues', cues: CUES, region: REGION, cueLeadSeconds: 0 };
const dubOn: OverlayDubMsg = { type: 'overlay-dub', dub: { on: true, duck: 0.25, rate: DEFAULT_BASE_RATE } };

type Entry = { type: 'speak' | 'cancel'; text?: string; at: number };
const log = (page: Page) => page.evaluate(() => (window as any).__tts as Entry[]);
const speaks = async (page: Page) => (await log(page)).filter((e) => e.type === 'speak').length;

/** Text the user sees: empty when the overlay is missing or hidden. */
function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return '';
    return host.shadowRoot?.querySelector('.box')?.textContent ?? '';
  });
}

const videoState = (page: Page) =>
  page.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement;
    return { t: v.currentTime, paused: v.paused, muted: v.muted, volume: v.volume };
  });

/**
 * Starts `pageScan` the way the scan driver does (a copy of the function's source) and reports, before the page
 * paints again, whether the overlay host was still displayed.
 */
function startScan(page: Page, rate: number, seconds: number): Promise<{ hostShownBeforePaint: boolean; at: number }> {
  return page.evaluate(
    async ([src, rate, seconds, region]) => {
      const w = window as any;
      w.__shownWhileScanning = 0;
      w.__speaksAtStart = (w.__tts as Entry[]).filter((e) => e.type === 'speak').length;
      (0, eval)(`(${src})`)(rate, seconds, 0.5, 0.5, true, region);
      // The overlay reacts in a microtask: by the time this continuation runs, it must be hidden.
      await null;
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
      const hostShownBeforePaint = !!host && host.style.display !== 'none';
      // Sample every frame while the video carries the scan mark.
      const v = document.getElementById('v') as HTMLVideoElement;
      // Where the scan started (it puts the video back there).
      const at = v.currentTime;
      const sample = () => {
        if (!v.hasAttribute('data-hardsub-scan')) return;
        const h = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
        if (h && h.style.display !== 'none') w.__shownWhileScanning++;
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return { hostShownBeforePaint, at };
    },
    [pageScan.toString(), rate, seconds, REGION] as const,
  );
}

const scanDone = (page: Page) =>
  page.waitForFunction(() => ((window as any).__vt as Array<{ done: boolean }>).some((m) => m.done), null, {
    timeout: 30_000,
  });

test.describe('overlay and dubbing during a page scan', () => {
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
  });

  test('hides the line and stops the voice for the whole scan, then both come back', async ({ page }) => {
    expect(await deliver(page, dubOn)).toMatchObject({ on: true, overlay: true });
    // The "dubbing on" notice stands in for the line for a moment: let it go.
    await expect.poll(() => shown(page), { timeout: 4000 }).toBe('');
    await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.currentTime = 2.55;
      // Slow, so the scan starts while line 1 is still on screen.
      v.playbackRate = 0.5;
      await v.play();
    });
    await expect.poll(() => shown(page)).toBe('dòng số 1');
    await expect.poll(() => speaks(page)).toBe(1);
    await expect.poll(async () => (await videoState(page)).volume).toBeCloseTo(0.7 * 0.25);

    const { hostShownBeforePaint, at } = await startScan(page, 4, 12);
    expect(hostShownBeforePaint).toBe(false);
    // The voice stopped at once, and the volume it had lowered is back; the scan's mute is left alone.
    expect((await log(page)).at(-1)!.type).toBe('cancel');
    const during = await videoState(page);
    expect(during.volume).toBe(0.7);
    expect(during.muted).toBe(true);
    // The scan runs over several lines: none is shown or read.
    await page.waitForTimeout(1500);
    expect(await shown(page)).toBe('');
    await scanDone(page);
    expect(await page.evaluate(() => (window as any).__shownWhileScanning)).toBe(0);
    expect(await speaks(page)).toBe(await page.evaluate(() => (window as any).__speaksAtStart));

    // Put back where it started (paused, unmuted): the line there shows again without any other action.
    const after = await videoState(page);
    expect(after.t).toBeCloseTo(at, 1);
    expect(after.muted).toBe(false);
    expect(after.volume).toBe(0.7);
    const line = CUES.find((c) => c.start <= after.t && after.t < c.end)?.text ?? '';
    await expect.poll(() => shown(page)).toBe(line);
    // Playing again reads again.
    const before = await speaks(page);
    await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement;
      v.currentTime = 4.55;
      await v.play();
    });
    await expect.poll(() => speaks(page)).toBeGreaterThan(before);
    await expect.poll(() => shown(page)).toBe('dòng số 2');
  });

  test('a stopped scan brings the overlay back too', async ({ page }) => {
    await page.evaluate(() => ((document.getElementById('v') as HTMLVideoElement).currentTime = 0.6));
    await expect.poll(() => shown(page)).toBe('dòng số 0');
    await startScan(page, 2, 30);
    await page.waitForTimeout(500);
    expect(await shown(page)).toBe('');
    await page.evaluate((src) => (0, eval)(`(${src})`)(), pageScanStop.toString());
    await expect.poll(() => shown(page)).toBe('dòng số 0');
  });

  test('saves an open edit field when the scan starts, and hides and gives back the caption style sample', async ({
    page,
  }) => {
    await page.evaluate(() => ((document.getElementById('v') as HTMLVideoElement).currentTime = 0.6));
    await expect.poll(() => shown(page)).toBe('dòng số 0');
    // An edit field open with some typing in it.
    await page.keyboard.press('e');
    await page.keyboard.type(' sửa');
    const editor = () =>
      page.evaluate(() => {
        const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
        const input = host.shadowRoot!.querySelector('input.edit') as HTMLInputElement | null;
        return input
          ? { value: input.value, focused: host.shadowRoot!.activeElement === input, shown: host.style.display }
          : null;
      });
    expect(await editor()).toEqual({ value: 'dòng số 0 sửa', focused: true, shown: 'block' });
    await startScan(page, 4, 4);
    // The field would stay hidden for the whole scan: what was typed is saved as Enter would, and the field closes.
    expect(await editor()).toBeNull();
    await expect
      .poll(() => page.evaluate(() => ((window as any).__edits ?? []).map((m: any) => m.edit.text)))
      .toEqual(['dòng số 0 sửa']);
    await scanDone(page);
    expect(await page.evaluate(() => (window as any).__shownWhileScanning)).toBe(0);
    expect(await editor()).toBeNull();
    await page.evaluate(() => ((document.getElementById('v') as HTMLVideoElement).currentTime = 0.6));
    await expect.poll(() => shown(page)).toBe('dòng số 0 sửa');

    // Caption style mode: the sample line and the panel.
    const style: OverlayStyleMsg = { type: 'overlay-style', on: true, style: DEFAULT_CAPTION_STYLE, region: REGION };
    expect(await deliver(page, style)).toEqual({ ok: true, on: true });
    const styleShown = () =>
      page.evaluate(() => {
        const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
        return host.style.display !== 'none' && !!host.shadowRoot!.querySelector('.panel');
      });
    expect(await styleShown()).toBe(true);
    await page.evaluate(() => ((window as any).__vt = []));
    await startScan(page, 4, 4);
    expect(await styleShown()).toBe(false);
    await scanDone(page);
    expect(await page.evaluate(() => (window as any).__shownWhileScanning)).toBe(0);
    await expect.poll(() => styleShown()).toBe(true);
  });
});
