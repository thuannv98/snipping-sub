import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import type { OverlayCuesMsg, OverlayStyleMsg, OverlayStyleReply } from '../../lib/overlay-protocol';
import { createStore, DEFAULT_CAPTION_STYLE, MemoryStorage } from '../../lib/store';
import type { CaptionStyle, Cue, RegionFrac } from '../../lib/types';
import { openShadowRoots, startServer, type MockServer } from './helpers';

/**
 * Caption style mode (C-11) on the overlay content script as shipped (the built `content-scripts/overlay.js`, see
 * global-setup.ts), on a mock page with a stub `chrome.runtime`. What the script sends to the service worker
 * (`caption-style-put`) is recorded in `window.__styles`; the test plays the service worker's part with a real store.
 */
const SCRIPT = fileURLToPath(new URL('../../.output/chrome-mv3/content-scripts/overlay.js', import.meta.url));

const PAGE = `<!doctype html><style>
body { margin: 0; height: 2000px; }
#wrap { position: relative; width: 80vw; margin: 40px auto; }
video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
</style>
<div id=wrap><video id=v src=/v.mp4 muted></video></div>`;

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

const CUES: Cue[] = Array.from({ length: 20 }, (_, k) => ({
  start: 2 * k + 0.5,
  end: 2 * k + 1.7,
  source: `source ${k}`,
  text: `line ${k}`,
}));

const cuesMsg = (style?: CaptionStyle): OverlayCuesMsg => ({
  type: 'overlay-cues',
  cues: CUES,
  region: REGION,
  cueLeadSeconds: 0,
  ...(style ? { style } : {}),
});

async function open(page: Page, server: MockServer): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.url);
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  await page.evaluate(() => {
    const w = window as any;
    const listeners: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown)[] = [];
    w.__styles = [];
    w.chrome = {
      runtime: {
        id: 'test-extension',
        sendMessage: async (m: { type?: string; style?: unknown }) => {
          if (m.type === 'caption-style-put') w.__styles.push(m.style);
          return undefined;
        },
        onMessage: {
          addListener: (fn: any) => listeners.push(fn),
          removeListener: (fn: any) => listeners.splice(listeners.indexOf(fn), 1),
        },
      },
    };
    w.__deliver = (msg: unknown) => {
      let reply: unknown;
      for (const fn of listeners) fn(msg, {}, (r) => (reply = r));
      return reply;
    };
  });
  await openShadowRoots(page);
  await page.addScriptTag({ path: SCRIPT });
}

function deliver<R>(page: Page, msg: unknown): Promise<R> {
  return page.evaluate((m) => (window as any).__deliver(m), msg) as Promise<R>;
}

function styleMode(page: Page, style: CaptionStyle, on?: boolean): Promise<OverlayStyleReply> {
  const msg: OverlayStyleMsg = { type: 'overlay-style', style, region: REGION };
  if (on !== undefined) msg.on = on;
  return deliver(page, msg);
}

/** Styles the content script sent to the service worker, oldest first (null: back to the default). */
function sentStyles(page: Page): Promise<Array<CaptionStyle | null>> {
  return page.evaluate(() => (window as any).__styles);
}

async function seekPaused(page: Page, t: number): Promise<void> {
  await page.evaluate(async (t) => {
    const v = document.getElementById('v') as HTMLVideoElement;
    v.pause();
    const done = new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    v.currentTime = t;
    await done;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, t);
}

/**
 * The caption box, the video frame (the picture inside the element, worked out here independently of the code under
 * test) and the box's anchor (centre-bottom) and font size as fractions of the frame.
 */
function measured(page: Page) {
  return page.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement;
    const r = v.getBoundingClientRect();
    const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const f = {
      left: r.left + (r.width - v.videoWidth * s) / 2,
      top: r.top + (r.height - v.videoHeight * s) / 2,
      width: v.videoWidth * s,
      height: v.videoHeight * s,
    };
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    const boxEl = host?.shadowRoot?.querySelector('.box') as HTMLElement | null;
    if (!host || host.style.display === 'none' || !boxEl) return null;
    const b = boxEl.getBoundingClientRect();
    return {
      frame: f,
      box: { left: b.left, top: b.top, width: b.width, height: b.height, right: b.right, bottom: b.bottom },
      anchor: { x: (b.left + b.width / 2 - f.left) / f.width, y: (b.bottom - f.top) / f.height },
      font: parseFloat(getComputedStyle(boxEl).fontSize) / f.height,
      width: b.width / f.width,
      text: boxEl.textContent ?? '',
      styling: boxEl.classList.contains('styling'),
      editing: !!host.shadowRoot!.querySelector('input.edit'),
    };
  });
}

async function mustMeasure(page: Page) {
  const m = await measured(page);
  expect(m, 'the caption is on screen').not.toBeNull();
  return m!;
}

/** Drag with the mouse from `from` by `by`, in a few steps. */
async function drag(page: Page, from: { x: number; y: number }, by: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) await page.mouse.move(from.x + (by.x * i) / 5, from.y + (by.y * i) / 5);
  await page.mouse.up();
}

/**
 * Set a panel slider (`data-k`) the way a keyboard user would: Home, then arrow steps up to `value`. The overlay acts
 * only on events the user made, so the value cannot be set from a script.
 */
async function setSlider(page: Page, k: string, value: number): Promise<void> {
  const slider = page.locator(`[data-hardsub-overlay] [data-k="${k}"]`);
  const [min, step] = await slider.evaluate((el: HTMLInputElement) => [Number(el.min), Number(el.step)]);
  await slider.focus();
  await page.keyboard.press('Home');
  for (let i = Math.round((value - min) / step); i > 0; i--) await page.keyboard.press('ArrowRight');
  expect(Math.abs(Number(await slider.inputValue()) - value)).toBeLessThan(1e-9);
}

function panelShown(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((selector) => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
    const el = host.shadowRoot!.querySelector(selector) as HTMLElement | null;
    return !!el && !el.hidden && el.isConnected && el.getBoundingClientRect().width > 0;
  }, selector);
}

async function fullscreen(page: Page, id: string | null): Promise<void> {
  await page.evaluate(async (id) => {
    const changed = new Promise((r) => document.addEventListener('fullscreenchange', r, { once: true }));
    if (id) await document.getElementById(id)!.requestFullscreen();
    else await document.exitFullscreen();
    await changed;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, id);
  expect(await page.evaluate(() => document.fullscreenElement?.id ?? null)).toBe(id);
}

test.describe('caption style (C-11)', () => {
  let server: MockServer;
  test.beforeAll(async () => {
    server = await startServer(PAGE);
  });
  test.afterAll(async () => {
    await server.close();
  });

  test('dragging the sample stores the expected fraction; it stays there after a reload and in fullscreen', async ({
    page,
  }) => {
    await open(page, server);
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: true });
    const before = await mustMeasure(page);
    expect(before.styling).toBe(true);
    expect(before.text).toBe('captionSample'); // the locale key: the mock page has no chrome.i18n

    // Drag the sample so its centre-bottom lands on (0.55, 0.4) of the frame.
    const want = { x: 0.55, y: 0.4 };
    const f = before.frame;
    const from = { x: before.box.left + before.box.width / 2, y: before.box.top + before.box.height / 2 };
    const anchorPx = { x: before.box.left + before.box.width / 2, y: before.box.bottom };
    const target = { x: f.left + want.x * f.width, y: f.top + want.y * f.height };
    await drag(page, from, { x: target.x - anchorPx.x, y: target.y - anchorPx.y });

    const sent = await sentStyles(page);
    expect(sent).toHaveLength(1);
    const stored = sent[0]!;
    expect(Math.abs(stored.position!.x - want.x)).toBeLessThan(0.01);
    expect(Math.abs(stored.position!.y - want.y)).toBeLessThan(0.01);
    const after = await mustMeasure(page);
    expect(Math.abs(after.anchor.x - want.x)).toBeLessThan(0.01);
    expect(Math.abs(after.anchor.y - want.y)).toBeLessThan(0.01);

    // The service worker's part: store it for the site and read it back, as it does for the next page load.
    const store = createStore(new MemoryStorage());
    await store.putCaptionStyle(server.url, stored);
    const loaded = await store.getCaptionStyle(server.url);
    expect(loaded.position).toEqual(stored.position);

    // Reload: the translation comes back with the stored style, and the line is where the sample was left.
    await page.reload();
    await open(page, server);
    await seekPaused(page, 2.6);
    expect(await deliver(page, cuesMsg(loaded))).toEqual({ ok: true });
    const reloaded = await mustMeasure(page);
    expect(reloaded.text).toBe('line 1');
    expect(reloaded.styling).toBe(false);
    expect(Math.abs(reloaded.anchor.x - want.x)).toBeLessThan(0.01);
    expect(Math.abs(reloaded.anchor.y - want.y)).toBeLessThan(0.01);
    expect(Math.abs(reloaded.font - loaded.fontSize)).toBeLessThan(0.001);

    // Fullscreen: a bigger frame, the same proportions.
    await fullscreen(page, 'wrap');
    const full = await mustMeasure(page);
    expect(full.frame.width).toBeGreaterThan(reloaded.frame.width * 1.1);
    expect(Math.abs(full.anchor.x - want.x)).toBeLessThan(0.01);
    expect(Math.abs(full.anchor.y - want.y)).toBeLessThan(0.01);
    expect(Math.abs(full.font - loaded.fontSize)).toBeLessThan(0.001);
    expect(Math.abs(full.width - reloaded.width)).toBeLessThan(0.01);
    await fullscreen(page, null);
    const back = await mustMeasure(page);
    expect(Math.abs(back.anchor.x - want.x)).toBeLessThan(0.01);
  });

  test('edges change the width, the panel restyles live, and reset restores the default', async ({ page }) => {
    await open(page, server);
    await seekPaused(page, 2.6);
    expect(await deliver(page, cuesMsg({ ...DEFAULT_CAPTION_STYLE }))).toEqual({ ok: true });
    const plain = await mustMeasure(page);
    expect(plain.text).toBe('line 1');
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: true });
    expect(await panelShown(page, '.panel')).toBe(true);

    // Drag the right edge of the guide in to 50% of the frame width.
    const edge = await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      const r = host.shadowRoot!.querySelector('.handle.right')!.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const m = await mustMeasure(page);
    const centre = m.box.left + m.box.width / 2;
    await drag(page, edge, { x: centre + 0.25 * m.frame.width - edge.x, y: 0 });
    let sent = await sentStyles(page);
    expect(Math.abs(sent.at(-1)!.maxWidth - 0.5)).toBeLessThan(0.01);

    // Panel: the font size applies at once and is sent.
    await setSlider(page, 'fontSize', 0.08);
    const bigger = await mustMeasure(page);
    expect(Math.abs(bigger.font - 0.08)).toBeLessThan(0.001);
    sent = await sentStyles(page);
    expect(sent.at(-1)).toMatchObject({ fontSize: 0.08, maxWidth: sent.at(-1)!.maxWidth });

    // A page script changing a control (here the colour) changes and sends nothing: only the user's events count.
    const before = sent.length;
    await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      const el = host.shadowRoot!.querySelector('[data-k="color"]') as HTMLInputElement;
      el.value = '#ffee00';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(
      await page.evaluate(() => {
        const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
        return getComputedStyle(host.shadowRoot!.querySelector('.box')!).color;
      }),
    ).toBe('rgb(255, 255, 255)');
    expect(await sentStyles(page)).toHaveLength(before);

    // No box and no outline: warned once.
    await setSlider(page, 'backgroundOpacity', 0);
    expect(await panelShown(page, '.warn')).toBe(true);
    await setSlider(page, 'outline', 0.05);
    expect(await panelShown(page, '.warn')).toBe(false);
    await setSlider(page, 'outline', 0);
    expect(await panelShown(page, '.warn')).toBe(false);

    // Reset: null to the service worker, and the default look and place.
    await page.locator('[data-hardsub-overlay] .panel button.reset').click();
    expect((await sentStyles(page)).at(-1)).toBeNull();
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE }, false)).toEqual({ ok: true, on: false });
    const reset = await mustMeasure(page);
    expect(reset.text).toBe('line 1');
    for (const k of ['left', 'top', 'width', 'height'] as const)
      expect(Math.abs(reset.box[k] - plain.box[k])).toBeLessThan(0.5);
    expect(Math.abs(reset.font - DEFAULT_CAPTION_STYLE.fontSize)).toBeLessThan(0.001);
  });

  test('while styling, a click drags instead of editing; E does nothing; Esc leaves the mode', async ({ page }) => {
    await open(page, server);
    await seekPaused(page, 2.6);
    expect(await deliver(page, cuesMsg())).toEqual({ ok: true });
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: true });
    const m = await mustMeasure(page);
    await page.mouse.click(m.box.left + m.box.width / 2, m.box.top + m.box.height / 2);
    await page.keyboard.press('e');
    expect((await mustMeasure(page)).editing).toBe(false);
    // A click that does not move changes nothing, and does not open the editor either.
    expect(await sentStyles(page)).toEqual([]);
    await page.keyboard.press('Escape');
    const off = await mustMeasure(page);
    expect(off.styling).toBe(false);
    expect(off.text).toBe('line 1');
    expect(await panelShown(page, '.panel')).toBe(false);
    await page.keyboard.press('e');
    expect((await mustMeasure(page)).editing).toBe(true);
  });

  test('the panel takes the focus, Esc gives it back, and every control has a name', async ({ page }) => {
    await open(page, server);
    await seekPaused(page, 2.6);
    expect(await deliver(page, cuesMsg())).toEqual({ ok: true });
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button id=before>x</button>'));
    await page.locator('#before').focus();
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: true });
    const focus = () =>
      page.evaluate(() => {
        const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
        const inner = host.shadowRoot!.activeElement as HTMLElement | null;
        return inner ? `overlay:${inner.dataset.k ?? inner.tagName}` : `page:${document.activeElement?.id}`;
      });
    expect(await focus()).toBe('overlay:fontSize');
    // Controls sharing a row name themselves (the row's label names its first control); the panel is a named dialog.
    const names = await page.evaluate(() => {
      const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement;
      const panel = host.shadowRoot!.querySelector('.panel')!;
      const of = (k: string) => panel.querySelector(`[data-k="${k}"]`)!.getAttribute('aria-label');
      return {
        dialog: [panel.getAttribute('role'), panel.getAttribute('aria-label')],
        outline: [of('outlineColor'), of('outline')],
        background: [of('background'), of('backgroundOpacity')],
      };
    });
    expect(names).toEqual({
      dialog: ['dialog', 'captionPanelTitle'],
      outline: ['captionOutlineColor', 'captionOutlineWidth'],
      background: ['captionBackgroundColor', 'captionBackgroundOpacity'],
    });
    await page.keyboard.press('Escape');
    expect(await panelShown(page, '.panel')).toBe(false);
    expect(await focus()).toBe('page:before');
  });

  test('works without a translation on the page, and says when there is no video', async ({ page }) => {
    await open(page, server);
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: true });
    expect((await mustMeasure(page)).text).toBe('captionSample');
    // Toggle (no `on`): off again, and nothing is shown with no translation.
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: true, on: false });
    expect(await measured(page)).toBeNull();
    await page.evaluate(() => document.getElementById('v')!.remove());
    expect(await styleMode(page, { ...DEFAULT_CAPTION_STYLE })).toEqual({ ok: false, reason: 'no-video' });
  });
});
