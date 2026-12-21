import { chromium, test as base, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, type MockServer } from './helpers';

/**
 * Harness for the user-journey tests of the built extension (tests/e2e/extension-*.spec.ts): a fresh profile with the
 * extension loaded per test, a mock video page, the popup opened as a tab, and a fake OpenAI-compatible LLM server.
 *
 * Network: the extension only accepts https base URLs and binds the API key to the origin it was saved for, so the
 * tests use made-up https origins (`https://llm-a.test`) and route them with `context.route` to a plain-http Node
 * server on 127.0.0.1. The route forwards method, headers and body as sent, so the fake server sees exactly what the
 * extension sent (the Authorization header included). The mock video page lives on `https://video.hf.co`: `*.hf.co`
 * is one of the extension's host permissions, which lets the service worker read the tab's URL and inject the overlay
 * without the activeTab grant a real toolbar click gives (a test cannot click the toolbar).
 *
 * The popup is opened as a background tab next to the video page (`chrome.tabs.create({ active: false })`): its
 * "active tab in the current window" is then the video page, as when the user clicks the toolbar button.
 */
// Runs inside the extension (service worker, pages), where `chrome` exists. Test files have no Chrome API types.
declare const chrome: any;

export const EXT_DIR = process.env.EXT_DIR ?? fileURLToPath(new URL('../../.output/chrome-mv3', import.meta.url));

const MESSAGES = JSON.parse(readFileSync(join(EXT_DIR, '_locales/vi/messages.json'), 'utf8')) as Record<
  string,
  { message: string }
>;

/** The popup's text for message `key` (the only locale is Vietnamese), with `$1`... replaced by `subs`. */
export function msg(key: string, ...subs: string[]): string {
  const m = MESSAGES[key];
  if (!m) throw new Error(`No message ${key}`);
  return m.message.replace(/\$(\d)/g, (_, n: string) => subs[Number(n) - 1] ?? '');
}

/** A pattern for message `key` with any number in place of each `$1`... (for counts that change while shown). */
export function msgPattern(key: string): RegExp {
  const m = MESSAGES[key];
  if (!m) throw new Error(`No message ${key}`);
  const escaped = m.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped.replace(/\\\$\d/g, '\\d+'));
}

/** Origin of the mock video site (covered by the `https://*.hf.co/*` host permission). */
export const VIDEO_ORIGIN = 'https://video.hf.co';

const VIDEO_PAGE = `<!doctype html><title>Tập 1</title><style>
body { margin: 0; }
video { display: block; width: 960px; aspect-ratio: 16 / 9; margin: 20px auto; background: #000; }
</style><video id=v src=/v.mp4 muted preload=auto></video>`;

// ---------- Fake LLM ----------

/** What the fake answers to one chat/completions request. */
export type FakeReply =
  /** Every numbered line `N. ...` of the request answered `N. <tag> N`, finish_reason `stop`. */
  | { kind: 'ok'; tag?: string }
  /** An HTTP error with this body. */
  | { kind: 'status'; status: number; body?: string }
  /** The first `lines` lines answered, the next one cut in the middle, finish_reason `length` (token limit). */
  | { kind: 'truncate'; lines: number; tag?: string }
  /** HTTP 200, the first `lines` lines streamed, then an `error` event in the stream and the end of the body. */
  | { kind: 'stream-error'; lines: number; tag?: string };

export interface FakeRequest {
  origin: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The user message (the numbered lines to translate). */
  user: string;
  /** The numbers of the lines asked for. */
  numbers: number[];
  /** When the request reached the fake (ms since the epoch). */
  at: number;
}

export interface FakeLlm {
  /** `https://llm-<name>.test`, routed to the fake. */
  origin: string;
  baseUrl: string;
  requests: FakeRequest[];
  /** Decides each reply; `n` counts requests from 0. Default: always `ok`. */
  reply: (req: FakeRequest, n: number) => FakeReply | Promise<FakeReply>;
  close(): Promise<void>;
}

const DEFAULT_TAG = 'Bản dịch';

/** The translation the fake gives line `n` under `tag`. */
export function fakeLine(n: number, tag = DEFAULT_TAG): string {
  return `${tag} số ${n}`;
}

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** Starts a fake OpenAI-compatible server and routes `https://llm-<name>.test/**` in `ctx` to it. */
export async function startFakeLlm(ctx: BrowserContext, name: string): Promise<FakeLlm> {
  const origin = `https://llm-${name}.test`;
  const fake: FakeLlm = {
    origin,
    baseUrl: `${origin}/v1`,
    requests: [],
    reply: () => ({ kind: 'ok' }),
    close: async () => {},
  };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let user = '';
      try {
        user = JSON.parse(raw).messages?.[1]?.content ?? '';
      } catch {
        // Not a chat request: recorded with an empty user message.
      }
      const numbers = [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      const rec: FakeRequest = { origin, path: req.url ?? '', headers: req.headers, user, numbers, at: Date.now() };
      const n = fake.requests.push(rec) - 1;
      const reply = await fake.reply(rec, n);
      if (reply.kind === 'status') {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        return res.end(reply.body ?? JSON.stringify({ error: { message: `fake ${reply.status}` } }));
      }
      const tag = reply.tag ?? DEFAULT_TAG;
      const lines = numbers.map((k) => `${k}. ${fakeLine(k, tag)}`);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delta = (content: string) => sse({ choices: [{ index: 0, delta: { content } }] });
      if (reply.kind === 'ok') {
        for (const line of lines) res.write(delta(line + '\n'));
        res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
      } else if (reply.kind === 'truncate') {
        for (const line of lines.slice(0, reply.lines)) res.write(delta(line + '\n'));
        const cut = lines[reply.lines];
        // The token limit hit in the middle of the next line: half of it arrives, without its end of line.
        if (cut) res.write(delta(cut.slice(0, Math.ceil(cut.length / 2))));
        res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }));
      } else {
        for (const line of lines.slice(0, reply.lines)) res.write(delta(line + '\n'));
        // How OpenAI-compatible servers (OpenRouter, vLLM, ...) report a failure after the 200 went out.
        res.write(sse({ error: { message: 'The server had an error while processing your request', code: 502 } }));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const local = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  await ctx.route(`${origin}/**`, async (route) => {
    const u = new URL(route.request().url());
    const response = await route.fetch({ url: local + u.pathname + u.search }).catch(() => undefined);
    // The context closed while a request was held: nothing left to answer.
    if (!response) return route.abort().catch(() => {});
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });
  fake.close = () =>
    new Promise<void>((ok) => {
      srv.closeAllConnections();
      srv.close(() => ok());
    });
  return fake;
}

/** A promise with its resolve, to hold a fake reply until the test lets it go. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((ok) => (open = ok));
  return { promise, open };
}

// ---------- The extension ----------

export interface Ext {
  ctx: BrowserContext;
  sw: Worker;
  id: string;
  /** Mock video site behind `VIDEO_ORIGIN`. */
  video: MockServer;
  /** Items of chrome.storage.local. */
  getLocal(keys: string | string[] | null): Promise<Record<string, any>>;
  setLocal(items: Record<string, unknown>): Promise<void>;
  /** The job's state, as the popup asks for it. */
  jobState(): Promise<any>;
  /** Opens the video page at `path` (on `VIDEO_ORIGIN`), waits for the video's first frame, and brings it to the front. */
  openVideo(path: string): Promise<Page>;
  /** Opens the popup as a background tab of the current window, so its active tab is the front page. */
  openPopup(): Promise<Page>;
  /** Opens an extension page (`import.html?...`) as a page of its own. */
  openPage(path: string): Promise<Page>;
}

/** The extension in a fresh profile, in new headless mode (the old one cannot load extensions). */
async function launchExt(): Promise<{ ext: Ext; close: () => Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), 'hardsub-journey-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: { width: 1280, height: 800 },
    acceptDownloads: true,
    args: [
      '--headless=new',
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  // The first install opens the welcome page (C-08). Closed, so the video page is the one at the front.
  const isWelcome = (p: Page) => p.url().endsWith('/welcome.html');
  const welcome = ctx.pages().find(isWelcome) ?? (await ctx.waitForEvent('page', { predicate: isWelcome }));
  await welcome.close();
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20_000 }));
  const id = new URL(sw.url()).host;

  const video = await startServer(VIDEO_PAGE);
  await ctx.route(`${VIDEO_ORIGIN}/**`, async (route) => {
    const u = new URL(route.request().url());
    const response = await route.fetch({ url: video.url.replace(/\/$/, '') + u.pathname + u.search });
    await route.fulfill({ response });
  });

  const extUrl = (path: string) => `chrome-extension://${id}/${path}`;
  const ext: Ext = {
    ctx,
    sw,
    id,
    video,
    getLocal: (keys) => sw.evaluate((keys) => chrome.storage.local.get(keys), keys),
    setLocal: (items) => sw.evaluate((items) => chrome.storage.local.set(items), items),
    // The state the job keeps in session storage (JOB_STATE_KEY), saved on every change before it is broadcast.
    jobState: () => sw.evaluate(async () => (await chrome.storage.session.get('job')).job),
    async openVideo(path) {
      const page = await ctx.newPage();
      await page.goto(VIDEO_ORIGIN + path);
      await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
      await page.bringToFront();
      return page;
    },
    async openPopup() {
      const url = extUrl('popup.html');
      const opened = ctx.waitForEvent('page', { predicate: (p) => p.url() === url });
      await sw.evaluate((url) => chrome.tabs.create({ url, active: false }), url);
      const page = await opened;
      await page.waitForLoadState('load');
      return page;
    },
    async openPage(path) {
      const page = await ctx.newPage();
      await page.goto(extUrl(path));
      return page;
    },
  };
  return {
    ext,
    close: async () => {
      await ctx.close();
      await video.close();
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** `test` with a fresh extension per test (`ext`). */
export const test = base.extend<{ ext: Ext }>({
  // eslint-disable-next-line no-empty-pattern
  ext: async ({}, use) => {
    const { ext, close } = await launchExt();
    try {
      await use(ext);
    } finally {
      await close();
    }
  },
});
export { expect } from '@playwright/test';

// ---------- Settings and overlay ----------

export const FAKE_KEY = 'sk-fake-journey-0123456789';
export const PROVIDER = 'openai-compatible';

/** Settings for the OpenAI-compatible provider at `baseUrl`, with `FAKE_KEY` saved for `keyOrigin` (default: its own). */
export function llmSettings(baseUrl: string, keyOrigin = new URL(baseUrl).origin, batchSize = 10) {
  return {
    'settings.v1': { provider: PROVIDER, model: 'fake-model', baseUrl },
    'settings.modelChosen': true,
    [`apiKey:${PROVIDER}`]: FAKE_KEY,
    [`apiKeyOrigin:${PROVIDER}`]: keyOrigin,
    'translate.batchSize': batchSize,
  };
}

/** The text the overlay shows on `page` now ('' when hidden or absent). */
export function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
    if (!host || host.style.display === 'none') return '';
    return host.shadowRoot?.querySelector('.box')?.textContent ?? '';
  });
}

/** Pauses the video at `t` and waits for the seek to finish. */
export async function seekPaused(page: Page, t: number): Promise<void> {
  await page.evaluate(async (t) => {
    const v = document.getElementById('v') as HTMLVideoElement;
    v.pause();
    const done = new Promise<void>((r) => v.addEventListener('seeked', () => r(), { once: true }));
    v.currentTime = t;
    await done;
  }, t);
}
