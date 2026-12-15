// Run after `npm run build`: node spike-tests/bench-test.mjs
import { chromium } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const ext = fileURLToPath(new URL('../.output/chrome-mv3', import.meta.url));
const ctx = await chromium.launchPersistentContext(join(tmpdir(), `hardsub-bench-${process.pid}`), { headless: false,
  args: ['--headless=new', '--no-sandbox', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--disable-features=DisableLoadExtensionCommandLineSwitch', '--proxy-bypass-list=<-loopback>;127.0.0.1', '--no-proxy-server'] });
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 15000 });
const id = new URL(sw.url()).host;
const p = await ctx.newPage(); const logs = [];
p.on('console', m => logs.push(`${m.type()}: ${m.text()}`)); p.on('pageerror', e => logs.push('PAGEERROR ' + e.message));
await p.goto(`chrome-extension://${id}/bench.html`); await p.waitForTimeout(800);
console.log('lines preloaded:', (await p.inputValue('#lines')).split('\n').length, '| presets:', await p.$$eval('#preset option', o => o.map(x => x.value).join(',')));
await p.fill('#lines', '一\n二\n三\n四\n五\n六\n七'); await p.selectOption('#mode', 'batch'); await p.fill('#batchSize', '5');
const cases = [['openai-compatible', 'http://127.0.0.1:8787/v1', 'batchy']];
for (const [preset, base, model] of cases) {
  await p.selectOption('#preset', preset); await p.fill('#baseUrl', base); if (model) await p.fill('#model', model);
  await p.fill('#apiKey', 'test-key'); await p.fill('#extra', model === 'echo' ? '{"reasoning_effort":"low"}' : ''); await p.fill('#delayMs', '0');
  await p.click('#run'); await p.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 60000 });
  console.log(`--- ${preset} ${model ?? ''} | status: ${await p.textContent('#status')}`);
  console.log((await p.$$eval('#rows tr', trs => trs.map(tr => [...tr.children].map(td => td.textContent).join(' | ')))).join('\n'));
  console.log((await p.textContent('#summary')));
}
console.log('console:', logs.join(' | ') || '(none)');
await ctx.close();
