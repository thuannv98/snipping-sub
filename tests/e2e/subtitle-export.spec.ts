import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Episode } from '../../lib/types';

/**
 * Subtitle export from the built popup, and import through the built import page (`import.html`). Export: (`.output/chrome-mv3/popup.html`, see global-setup.ts), opened as an ordinary
 * page. No extension is loaded, so the `chrome` APIs the popup uses are stubbed before its scripts run: an in-memory
 * `storage.local` seeded with an episode, a tab, and `i18n.getMessage` reading the real Vietnamese messages.
 * The download goes through the popup's own Blob URL link, the path the extension takes. Import: the popup's button
 * opens the import page in a tab (recorded by the `tabs.create` stub), and the page sends the picked file to the
 * service worker (recorded by the `runtime.sendMessage` stub).
 */
const OUT = fileURLToPath(new URL('../../.output/chrome-mv3/', import.meta.url));
const MESSAGES = fileURLToPath(new URL('../../public/_locales/vi/messages.json', import.meta.url));

const TAB = { id: 7, url: 'https://www.douyin.com/video/7412345678901234567', title: 'Tập 1: Thiếu gia / 抖音' };

const EPISODE: Episode = {
  key: 'douyin:7412345678901234567',
  url: TAB.url,
  site: 'https://www.douyin.com',
  scannedAt: 1,
  videoSeconds: 60,
  scanRate: 8,
  holes: [],
  cues: [
    { start: 1.2, end: 2.9996, source: '你好', text: 'Xin chào' },
    { start: 4, end: 5, source: '人推荐>', text: '' },
    { start: 6, end: 7.5, source: '拦住她', text: 'Chặn <cô ấy> lại\n\n--> ngay' },
  ],
  translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

/** Serves the built extension directory. */
async function serveOutput(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(async (q, r) => {
    const path = normalize(decodeURIComponent(new URL(q.url ?? '/', 'http://x').pathname)).replace(/^([/\\])+/, '');
    try {
      const body = await readFile(join(OUT, path));
      r.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream' });
      r.end(body);
    } catch {
      r.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => (srv.closeAllConnections(), srv.close(() => resolve()))),
  };
}

/** Stubs the extension APIs the popup touches. Runs in the page before any of its scripts. */
async function stubChrome(page: Page, seed: Record<string, unknown>): Promise<void> {
  const messages = JSON.parse(await readFile(MESSAGES, 'utf8')) as Record<string, { message: string }>;
  await page.addInitScript(
    ({ seed, messages, tab }) => {
      const data = new Map<string, string>(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
      const w = window as any;
      // Read back by the tests: what was stored, and the tabs the page asked to open.
      w.__stored = (k: string) => (data.has(k) ? JSON.parse(data.get(k)!) : undefined);
      w.__created = [] as unknown[];
      w.__writes = [] as unknown[];
      const local = {
        async get(keys: string | string[] | null) {
          const wanted = keys === null ? [...data.keys()] : typeof keys === 'string' ? [keys] : keys;
          const out: Record<string, unknown> = {};
          for (const k of wanted) if (data.has(k)) out[k] = JSON.parse(data.get(k)!);
          return out;
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) data.set(k, JSON.stringify(v));
        },
        async remove(keys: string | string[]) {
          for (const k of typeof keys === 'string' ? [keys] : keys) data.delete(k);
        },
      };
      (window as any).chrome = {
        runtime: {
          id: 'test',
          getURL: (p: string) => p,
          // The service worker's side: the job is idle, and an episode write (lib/episode-write.ts) is recorded and
          // accepted. The page never writes episodes itself; how the worker applies the write is unit-tested.
          sendMessage: async (m: { type?: string }) => {
            if (typeof m.type === 'string' && m.type.startsWith('episode-')) {
              w.__writes.push(m);
              return { ok: true };
            }
            return { ok: true, data: { phase: 'idle', progress: 0 } };
          },
          onMessage: { addListener() {} },
        },
        storage: { local },
        tabs: {
          query: async () => [tab],
          create: async (props: unknown) => (w.__created.push(props), {}),
          update: async () => ({}),
          sendMessage: async () => undefined,
        },
        i18n: {
          getMessage(key: string, subs?: string[]) {
            const m = messages[key]?.message;
            return m ? m.replace(/\$(\d)/g, (_: string, n: string) => subs?.[Number(n) - 1] ?? '') : '';
          },
        },
        commands: { getAll: async () => [] },
        permissions: { request: async () => false, contains: async () => false, remove: async () => false },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          unregisterContentScripts: async () => {},
          executeScript: async () => [],
        },
      };
    },
    { seed, messages, tab: TAB },
  );
}

test.describe('subtitle export from the popup', () => {
  let server: Awaited<ReturnType<typeof serveOutput>>;
  test.beforeAll(async () => void (server = await serveOutput()));
  test.afterAll(async () => server.close());

  test('downloads the saved translation as SRT and WebVTT, nothing leaving the machine', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    await stubChrome(page, { [`episode:${EPISODE.key}`]: EPISODE });
    await page.goto(server.url + 'popup.html');

    await page.locator('#subtitles summary').click();
    await expect(page.locator('#subtitle-export')).toHaveText('Xuất phụ đề');
    await expect(page.locator('#subtitle-content option')).toHaveText(['Bản dịch', 'Chữ gốc', 'Bản dịch và chữ gốc']);

    const [srt] = await Promise.all([page.waitForEvent('download'), page.locator('#subtitle-export').click()]);
    expect(srt.suggestedFilename()).toMatch(/^Tập 1 Thiếu gia 抖音 \d{4}-\d\d-\d\d\.vi\.srt$/);
    expect(await readFile((await srt.path())!, 'utf8')).toBe(
      '1\n00:00:01,200 --> 00:00:03,000\nXin chào\n\n' + '2\n00:00:06,000 --> 00:00:07,500\nChặn ‹cô ấy› lại\n→ ngay\n',
    );
    await expect(page.locator('#subtitle-status')).toContainText('(2 câu)');

    await page.locator('#subtitle-format').selectOption('vtt');
    await page.locator('#subtitle-content').selectOption('both');
    const [vtt] = await Promise.all([page.waitForEvent('download'), page.locator('#subtitle-export').click()]);
    expect(vtt.suggestedFilename()).toMatch(/\.bilingual\.vtt$/);
    expect(await readFile((await vtt.path())!, 'utf8')).toBe(
      'WEBVTT\n\n' +
        '00:00:01.200 --> 00:00:03.000\nXin chào\n你好\n\n' +
        '00:00:04.000 --> 00:00:05.000\n人推荐&gt;\n\n' +
        '00:00:06.000 --> 00:00:07.500\nChặn &lt;cô ấy&gt; lại\n→ ngay\n拦住她\n',
    );

    // Only the popup's own files were fetched, and the downloads came from Blob URLs.
    for (const url of requests) expect(url.startsWith(server.url) || url.startsWith('blob:'), url).toBe(true);
  });
});

test.describe('subtitle import through its own page', () => {
  let server: Awaited<ReturnType<typeof serveOutput>>;
  test.beforeAll(async () => void (server = await serveOutput()));
  test.afterAll(async () => server.close());

  test('the popup opens the import page for the tab instead of a file dialog', async ({ page }) => {
    await stubChrome(page, {});
    await page.goto(server.url + 'popup.html');
    await page.locator('#subtitles summary').click();
    await expect(page.locator('#subtitle-import')).toHaveText('Nhập phụ đề');
    expect(await page.locator('#subtitles input[type=file]').count()).toBe(0);
    await page.locator('#subtitle-import').click();
    const created = (await page.evaluate(() => (window as any).__created)) as Array<{ url: string }>;
    expect(created).toHaveLength(1);
    const url = new URL(created[0]!.url, 'http://x');
    expect(url.pathname).toBe('/import.html');
    expect(url.searchParams.get('url')).toBe(TAB.url);
    expect(url.searchParams.get('tab')).toBe(String(TAB.id));
  });

  test('picks a file, asks before replacing the saved episode, saves it and says where to go next', async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    await stubChrome(page, { [`episode:${EPISODE.key}`]: EPISODE });
    const q = new URLSearchParams({ tab: String(TAB.id), url: TAB.url, title: TAB.title });
    await page.goto(`${server.url}import.html?${q}`);

    await expect(page.locator('h1')).toHaveText('Nhập phụ đề');
    await expect(page.locator('#import-target')).toContainText(TAB.title);
    await page.locator('#import-file').setInputFiles({
      name: 'tap1.srt',
      mimeType: 'application/x-subrip',
      buffer: Buffer.from('1\n00:00:05,000 --> 00:00:06,500\nMột\n\n2\n00:00:07,000 --> 00:00:08,000\nHai\n'),
    });
    await expect(page.locator('#import-ask')).toBeVisible();
    await expect(page.locator('#import-warning')).toContainText('3 câu');
    // Nothing replaced before the user confirms.
    expect(await page.evaluate((k) => (window as any).__stored(k).cues.length, `episode:${EPISODE.key}`)).toBe(3);

    await page.locator('#import-confirm').click();
    await expect(page.locator('#import-status')).toContainText('Đã nhập 2 câu');
    await expect(page.locator('#import-status')).toContainText('Hiện bản dịch');
    await expect(page.locator('#import-back')).toBeVisible();
    // The page asks the service worker to write the episode, and writes nothing to storage itself.
    const writes = (await page.evaluate(() => (window as any).__writes)) as Array<Record<string, any>>;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ to: 'bg', type: 'episode-import', url: TAB.url });
    expect(writes[0]!.parsed).toEqual({
      format: 'srt',
      cues: [
        { start: 5, end: 6.5, text: 'Một' },
        { start: 7, end: 8, text: 'Hai' },
      ],
    });
    expect(await page.evaluate((k) => (window as any).__stored(k), `episode:${EPISODE.key}`)).toEqual(EPISODE);

    // Only the page's own files were fetched.
    for (const url of requests) expect(url.startsWith(server.url), url).toBe(true);
  });
});
