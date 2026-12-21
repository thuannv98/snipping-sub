import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OCR_MODEL_FILES, modelFileUrl } from '../../lib/ocr-model';

/**
 * Smoke test of the packaged extension (C-09): load it in headless Chromium and check that the service worker and the
 * offscreen document start, the pages open, and nothing hits the extension's Content Security Policy.
 *
 * By default it loads the build in `.output/chrome-mv3` (made by global-setup). Set EXT_DIR to test another folder,
 * e.g. the unzipped release zip (the release workflow does this).
 */
// Runs inside the extension (service worker, pages), where `chrome` exists. Test files have no Chrome API types.
declare const chrome: any;

const EXT_DIR = process.env.EXT_DIR ?? fileURLToPath(new URL('../../.output/chrome-mv3', import.meta.url));

/** One of the pinned model files (lib/ocr-model.ts): the OCR start-up test needs Hugging Face. */
const MODEL_PROBE_URL = modelFileUrl(OCR_MODEL_FILES.find((f) => f.role === 'dictionary')!);

async function huggingFaceReachable(): Promise<boolean> {
  try {
    const res = await fetch(MODEL_PROBE_URL, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * From the service worker: `ocr-init` in the offscreen document, then poll `ocr-state` until it is ready or failed,
 * as lib/scan-driver.ts does. Returns the last state and the phases seen.
 */
async function startOcr(worker: Worker, backend?: 'auto' | 'wasm'): Promise<{ state: any; phases: string[] }> {
  return worker.evaluate(async (backend) => {
    const phases: string[] = [];
    let r = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'ocr-init', ...(backend ? { backend } : {}) });
    for (let i = 0; i < 600; i++) {
      if (!r?.ok) return { state: r, phases };
      phases.push(r.data.phase);
      const ready = r.data.phase === 'ready' && (!backend || r.data.asked === backend);
      if (ready || r.data.phase === 'failed') return { state: r.data, phases };
      await new Promise((ok) => setTimeout(ok, 200));
      r = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'ocr-state' });
    }
    return { state: r?.data, phases };
  }, backend);
}

/** Same arguments as ensureOffscreen() in lib/scan-driver.ts. */
const OFFSCREEN = {
  url: 'offscreen.html',
  reasons: ['USER_MEDIA'],
  justification: 'Hold the tab capture stream to read hard-coded subtitles with OCR.',
};

/** Pages opened as tabs: the code and CSP are the same as in the extension's own views. */
const PAGES = ['popup.html', 'welcome.html', 'offscreen.html'];

let ctx: BrowserContext;
let sw: Worker;
let id: string;
let profile: string;
const problems: string[] = [];

function note(where: string, text: string): void {
  problems.push(`${where}: ${text}`);
}

/** The extension in a fresh profile, in new headless mode (the old one cannot load extensions). */
function launch(dir: string, extraArgs: string[] = []): Promise<BrowserContext> {
  return chromium.launchPersistentContext(dir, {
    headless: false,
    args: [
      '--headless=new',
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      ...extraArgs,
    ],
  });
}

test.beforeAll(async () => {
  profile = mkdtempSync(join(tmpdir(), 'hardsub-ext-'));
  ctx = await launch(profile);
  ctx.on('console', (m) => {
    if (m.type() === 'error') note(m.page()?.url() ?? m.worker()?.url() ?? 'console', m.text());
  });
  ctx.on('weberror', (e) => note('weberror', e.error().message));
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20_000 }));
  id = new URL(sw.url()).host;
});

test.afterAll(async () => {
  await ctx?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

test('the service worker starts', async () => {
  expect(sw.url()).toBe(`chrome-extension://${id}/background.js`);
  const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.content_security_policy).toEqual({
    extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
  });
});

// Shortcuts (lib/commands.ts): Chrome registers every command and binds the suggested keys in a fresh profile. The keys
// themselves cannot be pressed from here: Playwright's keyboard goes to the page, not to Chrome's own shortcut layer,
// so `commands.onCommand` is covered by the unit tests of `routeCommand` and the overlay e2e of `overlay-toggle`.
test('the keyboard commands are registered, the suggested ones bound', async () => {
  const all = await sw.evaluate(() => chrome.commands.getAll());
  const byName = Object.fromEntries(
    all.map((c: { name?: string; shortcut?: string; description?: string }) => [c.name, c]),
  );
  expect(Object.keys(byName).sort()).toEqual(
    ['_execute_action', 'caption-style', 'pick-region', 'toggle-dub', 'toggle-overlay'].sort(),
  );
  // The key text depends on the platform (⌥⇧V on a Mac, Alt+Shift+V elsewhere): check the bound letter.
  const letters: Record<string, string> = {
    'toggle-overlay': 'V',
    'toggle-dub': 'D',
    'pick-region': 'R',
    'caption-style': 'C',
  };
  // Chrome on Linux (the GitHub runner, Ubuntu) leaves some suggested keys unbound, a different one per run; the user
  // can set them on Chrome's shortcuts page, which the popup links to. Windows and macOS bind all four.
  const linux = process.platform === 'linux';
  for (const [name, letter] of Object.entries(letters)) {
    const got = byName[name]!.shortcut ?? '';
    if (linux && got === '') continue;
    expect(got, name).toMatch(new RegExp(`${letter}$`));
  }
  // No suggested key: Chrome takes at most 4.
  expect(byName['_execute_action']!.shortcut ?? '').toBe('');
  expect(byName['toggle-overlay']!.description).not.toMatch(/__MSG_/);
});

test('the offscreen document starts and answers', async () => {
  // Created the way the scan does it. A scan itself needs a tab capture stream, which a test cannot get.
  const reply = await sw.evaluate(async (opts) => {
    await chrome.offscreen.createDocument(opts);
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    // No other extension page is open yet, so only the offscreen document can answer.
    const state = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'scan-state' });
    return { contexts: contexts.map((c: { documentUrl: string }) => c.documentUrl), state };
  }, OFFSCREEN);
  expect(reply.contexts).toEqual([`chrome-extension://${id}/offscreen.html`]);
  expect(reply.state).toMatchObject({ ok: true });
});

test('an extension page in a tab may send popup messages but gets no answer to offscreen ones (lib/sender-policy.ts)', async () => {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/welcome.html`);
  await page.waitForLoadState('load');
  const r = await page.evaluate(async () => {
    const ask = (msg: unknown) =>
      chrome.runtime.sendMessage(msg).then(
        (reply: unknown) => (reply === undefined ? 'none' : 'answered'),
        () => 'none',
      );
    return {
      // Allowed from any extension page (the import page asks it from its tab).
      jobGet: await ask({ to: 'bg', type: 'job-get' }),
      // Popup only: an extension page in a tab, or a content script, gets nothing.
      jobStop: await ask({ to: 'bg', type: 'job-stop' }),
      // The offscreen document answers only the service worker's contexts with no tab.
      scanState: await ask({ to: 'offscreen', type: 'scan-state' }),
      lastImage: await ask({ to: 'offscreen', type: 'last-ocr-image' }),
    };
  });
  // A page of ours in a tab is as trusted as the popup; what it must not reach is the offscreen document.
  expect(r).toEqual({ jobGet: 'answered', jobStop: 'answered', scanState: 'none', lastImage: 'none' });
  // The service worker still gets its answer (the test above covers the same path from a fresh start).
  const state = await sw.evaluate(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'scan-state' }));
  expect(state).toMatchObject({ ok: true });
  await page.close();
});

test('OCR starts in the offscreen document: model downloaded once, then read from the local copy', async () => {
  test.skip(!(await huggingFaceReachable()), `Hugging Face unreachable from this machine (${MODEL_PROBE_URL})`);
  test.setTimeout(180_000);
  const first = await startOcr(sw);
  expect(first.state).toMatchObject({ phase: 'ready', start: { modelSource: 'network' } });
  expect(first.phases).toContain('model');
  expect(first.state.start.modelBytes).toBe(OCR_MODEL_FILES.reduce((n, f) => n + f.bytes, 0));
  expect(first.state.start.notStored).toBeUndefined();
  // The engine read its check image: the Latin line's digits at least, whatever fonts the machine has.
  expect(first.state.warmUpRead).toContain('2468');
  // The backend is the one that ran: WebGPU only with a device and no fallback, else WASM with the reason.
  const gpu = await sw.evaluate(async () => {
    const nav = navigator as any;
    return !!(nav.gpu && (await nav.gpu.requestAdapter().catch(() => null)));
  });
  if (first.state.backend === 'webgpu') {
    expect(gpu).toBe(true);
    expect(first.state.gpuNote).toBeUndefined();
    // WebGPU passed its start-up self-check against a WASM reading of the same image.
    expect(first.state.start.check).toMatch(/^WebGPU against WASM: passed/);
    expect(first.state.gpuFailed).toBeUndefined();
  } else {
    expect(first.state.backend).toBe('wasm');
    expect(first.state.gpuNote).toEqual(expect.any(String));
  }
  console.log(
    `OCR start-up: ${first.state.backend}, ${first.state.gpuNote ?? 'no note'}, adapter: ${gpu}, engine ${first.state.start.engineMs} ms, self-check: ${first.state.start.check ?? 'none'}, WASM reference ${first.state.start.checkMs ?? '-'} ms, read "${first.state.warmUpRead}"`,
  );

  // A new offscreen document, as after a browser restart: the model must come from the local copy.
  await sw.evaluate(async (opts) => {
    await chrome.offscreen.closeDocument();
    await chrome.offscreen.createDocument(opts);
  }, OFFSCREEN);
  // Offline as far as Playwright can make it; `modelBytes: 0` is the proof that nothing was fetched.
  await ctx.setOffline(true);
  const second = await startOcr(sw).finally(() => ctx.setOffline(false));
  expect(second.state).toMatchObject({ phase: 'ready', start: { modelSource: 'local', modelBytes: 0 } });
  expect(second.state.backend).toBe(first.state.backend);
  expect(second.state.warmUpRead).toContain('2468');
  console.log(
    `OCR start-up (local model): ${second.state.backend}, engine ${second.state.start.engineMs} ms, WASM reference ${second.state.start.checkMs ?? '-'} ms`,
  );
});

test('the OCR backend setting applies at the next start: CPU only rebuilds on WASM, automatic goes back', async () => {
  test.skip(!(await huggingFaceReachable()), `Hugging Face unreachable from this machine (${MODEL_PROBE_URL})`);
  test.setTimeout(180_000);
  const before = await startOcr(sw, 'auto');
  expect(before.state).toMatchObject({ phase: 'ready', asked: 'auto' });
  const wasm = await startOcr(sw, 'wasm');
  expect(wasm.state).toMatchObject({
    phase: 'ready',
    asked: 'wasm',
    backend: 'wasm',
    providers: 'wasm',
    gpuNote: 'WebGPU not tried (WASM only asked for)',
  });
  // The model bytes were kept in memory: the rebuild did not touch the network or the cache.
  expect(wasm.state.start).toMatchObject({ modelSource: 'local', modelBytes: 0, modelMs: 0 });
  expect(wasm.state.warmUpRead).toContain('2468');
  // Asking again for the same thing reuses the engine.
  const again = await sw.evaluate(() =>
    chrome.runtime.sendMessage({ to: 'offscreen', type: 'ocr-init', backend: 'wasm' }),
  );
  expect(again.data).toMatchObject({ phase: 'ready', asked: 'wasm' });
  const back = await startOcr(sw, 'auto');
  expect(back.state).toMatchObject({ phase: 'ready', asked: 'auto', backend: before.state.backend });
});

test('OCR starts on WASM in a browser with no GPU, and says why', async () => {
  test.skip(!(await huggingFaceReachable()), `Hugging Face unreachable from this machine (${MODEL_PROBE_URL})`);
  test.setTimeout(180_000);
  const dir = mkdtempSync(join(tmpdir(), 'hardsub-ext-nogpu-'));
  const noGpu = await launch(dir, ['--disable-gpu']);
  try {
    const worker = noGpu.serviceWorkers()[0] ?? (await noGpu.waitForEvent('serviceworker', { timeout: 20_000 }));
    await worker.evaluate((opts) => chrome.offscreen.createDocument(opts), OFFSCREEN);
    const { state } = await startOcr(worker);
    expect(state).toMatchObject({ phase: 'ready', backend: 'wasm', providers: 'wasm', gpuNote: 'no WebGPU adapter' });
    expect(state.warmUpRead).toContain('2468');
    // No WebGPU, no self-check (and no WASM reference) to pay for.
    expect(state.start.check).toBeUndefined();
  } finally {
    await noGpu.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the ORT files load under the extension CSP', async () => {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/offscreen.html`);
  // What onnxruntime-web does on both the WebGPU and the WASM path: import the JSEP glue, compile the JSEP WASM.
  const r = await page.evaluate(async () => {
    const url = (f: string) => chrome.runtime.getURL(`ort/${f}`);
    const mjs = await import(url('ort-wasm-simd-threaded.jsep.mjs')).then(
      () => 'ok',
      (e) => String(e),
    );
    const wasm = await fetch(url('ort-wasm-simd-threaded.jsep.wasm'))
      .then((res) => res.arrayBuffer())
      .then((b) => WebAssembly.compile(b))
      .then(
        () => 'ok',
        (e) => String(e),
      );
    return { mjs, wasm };
  });
  expect(r).toEqual({ mjs: 'ok', wasm: 'ok' });
  await page.close();
});

test('an extension page writes episodes through the service worker', async () => {
  // The import page, as the user opens it: the worker is the only writer of episodes (lib/episode-write.ts) and
  // accepts these messages from extension pages only.
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/import.html`);
  const url = 'https://www.douyin.com/video/7412345678901234567';
  const key = 'episode:douyin:7412345678901234567';
  const imported = await page.evaluate(
    async ({ url, key }) => {
      const parsed = { format: 'srt', cues: [{ start: 1, end: 2, text: 'Một' }] };
      const reply = await chrome.runtime.sendMessage({ to: 'bg', type: 'episode-import', url, parsed, at: 5 });
      return { reply, stored: (await chrome.storage.local.get(key))[key] };
    },
    { url, key },
  );
  expect(imported.reply).toEqual({ ok: true });
  expect(imported.stored).toMatchObject({ key: key.slice('episode:'.length), scannedAt: 5, cues: [{ text: 'Một' }] });
  const deleted = await page.evaluate(
    async ({ key }) => {
      const reply = await chrome.runtime.sendMessage({ to: 'bg', type: 'episode-delete', key: key.slice(8) });
      return { reply, stored: (await chrome.storage.local.get(key))[key] };
    },
    { key },
  );
  expect(deleted).toEqual({ reply: { ok: true } });
  await page.close();
});

test('the popup writes dubbing options and the auto-show list through the service worker', async () => {
  // The worker is the only writer of dub.v1 and of the auto-show list (lib/popup-write.ts, lib/autoshow.ts).
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  const r = await page.evaluate(async () => {
    const rate = await chrome.runtime.sendMessage({ to: 'bg', type: 'dub-rate', rate: 1.3, voice: 'Linh' });
    const duck = await chrome.runtime.sendMessage({ to: 'bg', type: 'dub-options', duck: 0.4, voice: 'Linh' });
    // No permission held for this origin: the worker adds nothing.
    const grant = await chrome.runtime.sendMessage({
      to: 'bg',
      type: 'autoshow-grant',
      origin: 'https://grant.example',
    });
    const stored = await chrome.storage.local.get(['dub.v1', 'autoshow.origins']);
    return { rate: rate.ok, duck, grant, stored };
  });
  expect(r.rate).toBe(true);
  expect(r.duck).toMatchObject({ ok: true, dub: { duck: 0.4, voice: 'Linh', rates: { Linh: 1.3 } } });
  expect(r.grant).toEqual({ ok: true, on: false });
  expect(r.stored['dub.v1']).toMatchObject({ duck: 0.4, voice: 'Linh', rates: { Linh: 1.3 } });
  expect(r.stored['autoshow.origins'] ?? []).toEqual([]);
  await page.close();
});

test('content scripts never carry the store or reach chrome.storage', () => {
  // Rule 1: content scripts run in the page's renderer, and storage.local (which holds the API keys) is locked to
  // trusted contexts by the service worker. A content script that bundles lib/store.ts (its `apiKey:` item prefix) or
  // calls chrome.storage itself would leak the key, or break once the area is locked. They ask the worker instead.
  const dir = join(EXT_DIR, 'content-scripts');
  const scripts = readdirSync(dir).filter((f) => f.endsWith('.js'));
  expect(scripts.length).toBeGreaterThan(0);
  for (const f of scripts) {
    const code = readFileSync(join(dir, f), 'utf8');
    expect(code, f).not.toContain('apiKey:');
    expect(code.match(/\.storage\.(?:local|session|sync|onChanged)\b/g) ?? [], f).toEqual([]);
  }
});

test('extension pages still read storage.local once the worker has locked it', async () => {
  // `setAccessLevel` only shuts out untrusted contexts (content scripts); the popup and the import page keep access.
  expect(await sw.evaluate(() => typeof chrome.storage.local.setAccessLevel)).toBe('function');
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.set({ accessProbe: 1 });
    const v = (await chrome.storage.local.get('accessProbe')).accessProbe;
    await chrome.storage.local.remove('accessProbe');
    return v;
  });
  expect(got).toBe(1);
  await page.close();
});

test('the extension pages open without errors', async () => {
  for (const path of PAGES) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => note(path, e.message));
    await page.goto(`chrome-extension://${id}/${path}`);
    await page.waitForLoadState('load');
    if (path === 'popup.html') await expect(page.locator('#main')).not.toBeEmpty();
    if (path === 'welcome.html') await expect(page.locator('h1')).not.toBeEmpty();
    await page.waitForTimeout(500);
    await page.close();
  }
});

test('no errors and no CSP violations were logged', async () => {
  expect(problems.filter((p) => /Content Security Policy|Refused to/i.test(p))).toEqual([]);
  expect(problems).toEqual([]);
});

test('the package ships exactly the ORT files the code names', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : [relative(EXT_DIR, p)];
    });
  const all = files(EXT_DIR);
  const names = (text: string) => text.match(/ort-wasm-simd-threaded[a-z.]*\.(?:wasm|mjs)/g) ?? [];
  // Names in the bundled code, plus the WASM name inside the glue files they point to.
  const wanted = new Set(
    all.filter((f) => f.endsWith('.js')).flatMap((f) => names(readFileSync(join(EXT_DIR, f), 'utf8'))),
  );
  for (const f of [...wanted]) {
    if (f.endsWith('.mjs') && all.includes(`ort/${f}`))
      names(readFileSync(join(EXT_DIR, 'ort', f), 'utf8')).forEach((n) => wanted.add(n));
  }
  expect(wanted.size).toBeGreaterThan(0);
  expect(all.filter((f) => f.startsWith('ort/')).sort()).toEqual([...wanted].map((f) => `ort/${f}`).sort());
  // No second copy of the WASM outside ort/ (see wxt.config.ts).
  expect(all.filter((f) => f.endsWith('.wasm') && !f.startsWith('ort/'))).toEqual([]);
  // The license notices ship with the package (the minified code drops them).
  expect(all).toEqual(expect.arrayContaining(['LICENSE', 'THIRD-PARTY-LICENSES.md']));
});
