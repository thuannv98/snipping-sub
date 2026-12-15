import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
import http from 'node:http'; import fs from 'node:fs';
const { pageScan, pageScanStop, pagePin } = await import('./pagefn.ts');
const srv = http.createServer((q, r) => {
  if (q.url.startsWith('/v.mp4')) { const buf = fs.readFileSync('test.mp4'); const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || ''); if (m) { const s = +m[1], e = m[2] ? +m[2] : buf.length - 1; r.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${s}-${e}/${buf.length}`, 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1 }); return r.end(buf.subarray(s, e + 1)); } r.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': buf.length }); return r.end(buf); }
  r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<style>video{position:absolute;left:0;top:0}</style><video id=decoy src=/v.mp4?d width=640 muted preload=auto></video><video id=off src=/v.mp4?o width=640 muted style="top:2000px"></video><video id=v src=/v.mp4 width=640 muted></video>');
}).listen(8788, '127.0.0.1');
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] });
const p = await b.newPage();
await p.goto('http://127.0.0.1:8788/'); await p.waitForFunction(() => document.getElementById('v').readyState >= 2);
await p.waitForFunction(() => document.getElementById('decoy').readyState >= 2);
await p.evaluate(() => { window.msgs = []; window.chrome = { runtime: { sendMessage: (m) => { window.msgs.push(m); return Promise.resolve(); } } }; document.getElementById('decoy').currentTime = 0.2; });
const run = (args) => p.evaluate(([fn, a]) => (0, eval)(`(${fn})`)(...a), [pageScan.toString(), args]);
const state = () => p.evaluate(() => { const g = (id) => { const v = document.getElementById(id); return { t: +v.currentTime.toFixed(2), rate: v.playbackRate, paused: v.paused }; }; const m = window.msgs; return { n: m.length, first: m[0]?.t.toFixed(2), last: m.at(-1)?.t.toFixed(2), done: m.at(-1)?.done, v: g('v'), decoy: g('decoy') }; });
// Trang "khó tính": trình phát tự đặt tốc độ về 1x mỗi khi bị đổi, giống giả thuyết về Douyin.
await p.evaluate(() => { const v = document.getElementById('v'); v.addEventListener('ratechange', () => { if (v.playbackRate !== 1) v.playbackRate = 1; }); v.currentTime = 5; }); await p.waitForTimeout(400);
const note = () => p.evaluate(() => window.msgs.at(-1)?.note);
let t0 = Date.now();
await run([8, 4, 0.25, 0.4, true]); await p.waitForFunction(() => window.msgs.some((m) => m.done), null, { timeout: 30000 });
console.log('KHÔNG khoá:', ((Date.now() - t0) / 1000).toFixed(1) + 's cho 4 giây video |', await note());
await p.evaluate(() => { window.msgs = []; }); await p.waitForTimeout(300);
t0 = Date.now();
await run([8, 24, 0.25, 0.4, true]);
console.log('pin ->', await p.evaluate(([fn]) => (0, eval)(`(${fn})`)(8), [pagePin.toString()]));
await p.waitForFunction(() => window.msgs.some((m) => m.done), null, { timeout: 30000 }); await p.waitForTimeout(200);
console.log('CÓ khoá:', ((Date.now() - t0) / 1000).toFixed(1) + 's cho 24 giây video |', await note());
console.log('sau khi xong:', JSON.stringify(await p.evaluate(() => { const v = document.getElementById('v'); return { rate: v.playbackRate, t: +v.currentTime.toFixed(1), paused: v.paused, marked: v.hasAttribute('data-hardsub-scan'), ownProp: Object.prototype.hasOwnProperty.call(v, 'playbackRate') }; })));
await b.close(); srv.close();
