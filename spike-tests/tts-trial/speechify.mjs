// Speechify TTS listening trial: the same 10 translated lines as run.mjs (Gemini TTS), read by Speechify's Vietnamese
// voices, on one page beside the macOS Linh voice and Gemini when those files are already in out/. Also records the time
// each call takes, which decides how far ahead of the playhead a dub would have to request audio.
//
//   SPEECHIFY_API_KEY=... node spike-tests/tts-trial/speechify.mjs --list-voices
//   SPEECHIFY_API_KEY=... node spike-tests/tts-trial/speechify.mjs [--voices lam,thanh-diep] [--lines file.txt]
//                                                                   [--model simba-3.5] [--api-version YYYY-MM-DD]
//   node spike-tests/tts-trial/speechify.mjs --offline      (rebuild the page from what is in out/speechify/)
//
// API shape from https://docs.speechify.ai/build/api-reference/v1/audio/speech and .../v1/voices/get (read 21/12/2026):
// POST /v1/audio/speech returns JSON with base64 `audio_data` and `billable_characters_count`. Only simba-3.5 covers
// Vietnamese; the API's default model (simba-3.0) does not, so the model is always sent. Without --api-version no
// Speechify-Version header is sent and the workspace default applies.
//
// Only the subtitle text is sent to Speechify. The key is read from the environment and never printed or written.
// Files already in out/speechify/ are kept, so a second run only spends characters on what is missing.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.speechify.ai';
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const MODEL = opt('model', 'simba-3.5');
const API_VERSION = opt('api-version', '');
// Staff picks for vi-VN in the docs' language table (21/12/2026). Check them with --list-voices: the list can change.
const VOICES = opt('voices', 'lam,thanh-diep,ngon,an-nhien')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean);
const OFFLINE = args.includes('--offline');
const TRIAL = join(dirname(fileURLToPath(import.meta.url)), 'out');
const OUT = join(TRIAL, 'speechify');

const KEY = process.env.SPEECHIFY_API_KEY;
if (!KEY && !OFFLINE) {
  console.error('Set SPEECHIFY_API_KEY in the environment first (it is not stored or printed).');
  process.exit(1);
}

// Lines 4, 5, 16, 22, 25, 29, 32, 37, 44, 55 of fixtures/batch-translate-55-lines.txt (LLM column), as in run.mjs,
// without Gemini's <gasp> tag. --lines replaces them with one line per row of a UTF-8 text file.
const DEFAULT_LINES = [
  [4, 'Ông nói gì cơ?'],
  [5, 'Tân nương không sống qua ngày hôm nay đâu.'],
  [16, 'Cầm lấy, đốt nó trước mặt mọi người đi.'],
  [22, 'Chưởng quầy Thẩm, đây là không nỡ bỏ tình cũ sao?'],
  [25, 'Huệ Nương, mau gọi đại y!'],
  [29, 'Cản cô ta lại!'],
  [32, 'Chính là yêu phụ nhà cô.'],
  [37, 'Lửa cũng là cô bảo tôi châm.'],
  [44, 'Ái chà, có cắm kim!'],
  [55, 'Tẩm độc phong hầu Thiên Cơ Ẩm.'],
];
const linesFile = opt('lines', '');
const LINES = linesFile
  ? readFileSync(linesFile, 'utf8')
      .split(/\r?\n/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((text, i) => ({ n: i + 1, text, custom: true }))
  : DEFAULT_LINES.map(([n, text]) => ({ n, text, custom: false }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function headers(json) {
  const h = { Authorization: `Bearer ${KEY}` };
  if (json) h['Content-Type'] = 'application/json';
  if (API_VERSION) h['Speechify-Version'] = API_VERSION;
  return h;
}

/** fetch with retries on 429 and 5xx, honouring Retry-After. Errors carry the API's message, never the key. */
async function call(path, init) {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now();
    const res = await fetch(API + path, { ...init, redirect: 'error' });
    const raw = await res.text();
    const ms = performance.now() - started;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const wait = Number(res.headers.get('retry-after')) || [5, 15, 30][attempt];
      console.warn(`  HTTP ${res.status}, retrying in ${wait} s`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      let detail = raw.slice(0, 400);
      try {
        const e = JSON.parse(raw).error;
        if (e) detail = `${e.code}: ${e.message}`;
      } catch {
        // not JSON: keep the raw start
      }
      throw new Error(`HTTP ${res.status} ${detail}`);
    }
    return { json: JSON.parse(raw), ms };
  }
}

async function listVoices() {
  const voices = [];
  let cursor = '';
  do {
    const q = new URLSearchParams({ locale: 'vi', model: MODEL, limit: '200' });
    if (cursor) q.set('cursor', cursor);
    const { json } = await call(`/v1/voices?${q}`, { headers: headers(false) });
    voices.push(...(json.voices ?? []));
    cursor = json.has_more ? json.next_cursor : '';
  } while (cursor);
  return voices;
}

async function speak(text, voice) {
  const body = { input: text, voice_id: voice, model: MODEL, language: 'vi-VN', output_format: 'mp3_24000_128' };
  const { json, ms } = await call('/v1/audio/speech', {
    method: 'POST',
    headers: headers(true),
    body: JSON.stringify(body),
  });
  if (!json.audio_data) throw new Error('No audio_data in the reply');
  return { audio: Buffer.from(json.audio_data, 'base64'), chars: json.billable_characters_count ?? 0, ms };
}

if (args.includes('--list-voices')) {
  const voices = await listVoices();
  if (!voices.length) console.log(`No Vietnamese voices for ${MODEL}.`);
  for (const v of voices) {
    const pick = v.staff_pick_rank ? ` (staff pick ${v.staff_pick_rank})` : '';
    console.log(`${v.id.padEnd(24)} ${String(v.display_name).padEnd(20)} ${v.gender.padEnd(14)} ${v.locale}${pick}`);
  }
  process.exit(0);
}

mkdirSync(OUT, { recursive: true });
const timingsFile = join(OUT, 'timings.json');
const timings = existsSync(timingsFile) ? JSON.parse(readFileSync(timingsFile, 'utf8')) : {};
let chars = 0;
let calls = 0;
// A --lines file is named by a hash of the text, so another file's line 1 never reuses this one's audio.
const textId = (text) => createHash('sha256').update(text).digest('hex').slice(0, 10);
const fileName = (line, voice) =>
  line.custom ? `custom-${textId(line.text)}-${voice}.mp3` : `${String(line.n).padStart(2, '0')}-${voice}.mp3`;

if (!OFFLINE) {
  for (const line of LINES) {
    console.log(`Line ${line.n}: ${line.text}`);
    for (const voice of VOICES) {
      const name = fileName(line, voice);
      if (existsSync(join(OUT, name))) continue;
      try {
        const r = await speak(line.text, voice);
        writeFileSync(join(OUT, name), r.audio);
        timings[name] = Math.round(r.ms);
        chars += r.chars;
        calls++;
        console.log(`  ${voice}: ${Math.round(r.ms)} ms, ${r.chars} characters`);
      } catch (e) {
        console.error(`  ${voice}: ${e.message}`);
      }
    }
  }
  writeFileSync(timingsFile, JSON.stringify(timings, null, 2));
}

// The page: one row per line, one column per Speechify voice, then Linh and Gemini from run.mjs when present.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const cell = (rel, abs) => (existsSync(abs) ? `<audio controls preload="none" src="${rel}"></audio>` : '-');
const timed = (name) => (timings[name] !== undefined ? `<br><small>${timings[name]} ms</small>` : '');
const others = [
  ['Linh (macOS, 1,65x)', 'linh.wav'],
  ['Gemini (không chỉ dẫn)', 'plain.wav'],
];
const rows = LINES.map((line) => {
  const id = String(line.n).padStart(2, '0');
  const sp = VOICES.map((v) => {
    const name = fileName(line, v);
    return `<td>${cell(name, join(OUT, name))}${timed(name)}</td>`;
  });
  const ot = line.custom
    ? others.map(() => '<td>-</td>')
    : others.map(([, suffix]) => `<td>${cell(`../${id}-${suffix}`, join(TRIAL, `${id}-${suffix}`))}</td>`);
  return `<tr><td>${line.n}</td><td>${esc(line.text)}</td>${sp.join('')}${ot.join('')}</tr>`;
});
const all = Object.values(timings).sort((a, b) => a - b);
const median = all.length ? all[Math.floor(all.length / 2)] : null;
writeFileSync(
  join(OUT, 'index.html'),
  `<!doctype html><meta charset="utf-8"><title>Speechify TTS trial</title>
<style>body{font:15px system-ui;margin:24px}td,th{padding:6px 10px;border-bottom:1px solid #ddd;text-align:left}small{color:#666}audio{width:220px}</style>
<h1>Speechify TTS: ${esc(MODEL)}</h1>
<p>Thời gian mỗi lượt gọi (từ lúc gửi tới khi nhận đủ âm thanh): trung vị ${median ?? '-'} ms, chậm nhất ${all.at(-1) ?? '-'} ms, trên ${all.length} lượt.</p>
<table><tr><th>#</th><th>Câu</th>${VOICES.map((v) => `<th>${esc(v)}</th>`).join('')}${others.map(([h]) => `<th>${h}</th>`).join('')}</tr>
${rows.join('\n')}
</table>`,
);
if (!OFFLINE) console.log(`\n${calls} calls, ${chars} billable characters.`);
console.log(`Open ${join(OUT, 'index.html')} to listen.`);
