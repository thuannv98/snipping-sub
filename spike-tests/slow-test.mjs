import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
import http from 'node:http'; import fs from 'node:fs';
const { pageScan } = await import('./pagefn.ts');
const buf = fs.readFileSync('test.mp4');
const DUR = +process.argv[2]; const MULT = +process.argv[3] || 0; // tốc độ tải = MULT lần thời gian thật; 0 = không giới hạn
const bps = MULT ? (buf.length / DUR) * MULT : 0;
const srv = http.createServer((q, r) => {
  if (q.url.startsWith('/v.mp4')) {
    const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || ''); const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : buf.length - 1;
    r.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(m ? { 'Content-Range': `bytes ${s}-${e}/${buf.length}` } : {}) });
    if (!bps) return r.end(buf.subarray(s, e + 1));
    let pos = s; const head = Math.min(e + 1, s + 30000); r.write(buf.subarray(pos, head)); pos = head;
    const iv = setInterval(() => { if (pos > e || r.destroyed) { clearInterval(iv); return r.end(); } const n = Math.min(e + 1, pos + Math.ceil(bps / 10)); r.write(buf.subarray(pos, n)); pos = n; }, 100);
    return;
  }
  r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<video id=v src=/v.mp4 width=640 muted style="position:absolute;left:0;top:0"></video>');
}).listen(8789, '127.0.0.1');
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] });
const p = await b.newPage();
await p.goto('http://127.0.0.1:8789/'); await p.waitForFunction(() => document.getElementById('v').readyState >= 2);
await p.evaluate(() => { window.msgs = []; window.chrome = { runtime: { sendMessage: (m) => { window.msgs.push(m); return Promise.resolve(); } } }; });
const t0 = Date.now();
await p.evaluate(([fn, a]) => (0, eval)(`(${fn})`)(...a), [pageScan.toString(), [8, 40, 0.25, 0.4, true]]);
await p.waitForFunction(() => window.msgs.some((m) => m.done), null, { timeout: 60000 });
console.log(`tải ${MULT || 'không giới hạn'}x:`, ((Date.now() - t0) / 1000).toFixed(1) + 's cho 40 giây video |', await p.evaluate(() => window.msgs.at(-1)?.note));
await b.close(); srv.close();
