import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
const ext = '/home/claude/hardsub-spike/.output/chrome-mv3';
const ctx = await chromium.launchPersistentContext('/tmp/smoke-profile', {
  executablePath: '/usr/bin/google-chrome',
  headless: false,
  args: ['--headless=new', '--no-sandbox', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch'],
});
let sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 15000 }).catch(() => null);
if (!sw) { console.log('NO SERVICE WORKER: extension not loaded'); await ctx.close(); process.exit(1); }
const id = new URL(sw.url()).host;
console.log('extension id', id, 'chrome', ctx.browser()?.version());
for (const page of ['offscreen.html', 'popup.html']) {
  const p = await ctx.newPage();
  const logs = [];
  p.on('console', m => logs.push(`${m.type()}: ${m.text()}`));
  p.on('pageerror', e => logs.push(`PAGEERROR: ${e.message}`));
  await p.goto(`chrome-extension://${id}/${page}`);
  await p.waitForTimeout(1500);
  if (page === 'offscreen.html') {
    const r = await p.evaluate(async () => {
      const ort = await import(chrome.runtime.getURL('ort/ort-wasm-simd-threaded.mjs')).then(() => 'mjs import ok').catch(e => 'mjs import FAIL ' + e.message);
      const wasm = await fetch(chrome.runtime.getURL('ort/ort-wasm-simd-threaded.wasm')).then(r => r.arrayBuffer()).then(b => WebAssembly.compile(b)).then(() => 'wasm compile ok').catch(e => 'wasm FAIL ' + e.message);
      return { ort, wasm, translator: 'Translator' in self, gpu: !!navigator.gpu };
    });
    console.log(page, JSON.stringify(r));
  } else {
    console.log(page, 'inputs:', await p.$$eval('input', els => els.map(e => e.value).join(',')));
    await p.click('#frame'); await p.waitForTimeout(1500);
    console.log(page, 'frame ->', (await p.textContent('#out')).slice(0, 120));
    await p.click('#tr-off'); await p.waitForTimeout(2500);
    console.log(page, 'translator(offscreen) ->', (await p.textContent('#out')).replace(/\s+/g, ' ').slice(0, 300));
  }
  console.log(page, 'console:', logs.join(' | ') || '(none)');
}
await ctx.close();
