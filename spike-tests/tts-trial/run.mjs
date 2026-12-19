// Gemini TTS listening trial (follow-up to B-11): 10 translated lines read with a style hint and without, plus the
// macOS Linh voice for comparison. Writes WAV files and an index.html to listen side by side. Files already in out/
// are kept, so a second run (e.g. the next day, once the free-tier daily quota resets) only fetches what is missing.
//
//   GEMINI_API_KEY=... node spike-tests/tts-trial/run.mjs [--model gemini-3.8-flash-tts] [--voice Kore] [--no-plain] [--offline]
//
// Request shape from https://aistudio.google.com/docs/speech-generation (viewed 18/12/2026): Interactions API,
// POST /v1beta/interactions, `speech_metadata` style annotation, WAV (24 kHz mono 16-bit) returned by default.
// Only the subtitle text below is sent to Google (HANDOFF rule 4). The key is read from the environment and never
// printed or written anywhere.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const MODEL = opt('model', 'gemini-3.8-flash-tts');
const VOICE = opt('voice', 'Kore');
const PLAIN = !args.includes('--no-plain');
/** Gap between calls: the free-tier limits for TTS are not published (B-10), so stay slow. */
const GAP_MS = Number(opt('gap', '7000'));
const OUT = join(dirname(fileURLToPath(import.meta.url)), 'out');

/** --offline: make the Linh files and the page from what is already in out/, without calling Gemini. */
const OFFLINE = args.includes('--offline');
const KEY = process.env.GEMINI_API_KEY;
if (!KEY && !OFFLINE) {
  console.error('Set GEMINI_API_KEY in the environment first (it is not stored or printed).');
  process.exit(1);
}

// Lines 4, 5, 16, 22, 25, 29, 32, 37, 44, 55 of fixtures/batch-translate-55-lines.txt (LLM column). The style hints
// are written by hand for this trial; in a real pipeline the translation call would produce them per line.
const LINES = [
  { n: 4, text: 'Ông nói gì cơ?', style: 'startled and disbelieving, a sharp question' },
  { n: 5, text: 'Tân nương không sống qua ngày hôm nay đâu.', style: 'low, ominous warning, slow and deliberate' },
  { n: 16, text: 'Cầm lấy, đốt nó trước mặt mọi người đi.', style: 'cold, contemptuous command' },
  { n: 22, text: 'Chưởng quầy Thẩm, đây là không nỡ bỏ tình cũ sao?', style: 'mocking and sarcastic' },
  { n: 25, text: 'Huệ Nương, mau gọi đại y!', style: 'panicked shout, speaking rapidly' },
  { n: 29, text: 'Cản cô ta lại!', style: 'loud urgent shout' },
  { n: 32, text: 'Chính là yêu phụ nhà cô.', style: 'furious accusation' },
  { n: 37, text: 'Lửa cũng là cô bảo tôi châm.', style: 'calm, firm, quietly defiant' },
  { n: 44, text: '<gasp> Ái chà, có cắm kim!', style: 'shocked discovery' },
  { n: 55, text: 'Tẩm độc phong hầu Thiên Cơ Ẩm.', style: 'grave and slow, revealing a deadly secret' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class QuotaError extends Error {}

async function tts(text, style) {
  const content = { type: 'text', text };
  if (style) content.annotations = [{ type: 'speech_metadata', style }];
  const body = {
    model: MODEL,
    input: [{ type: 'user_input', content: [content] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: VOICE }] },
  };
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    // A daily quota will not recover within the retry window: stop the whole run instead of waiting.
    if (res.status === 429 && /per day/i.test(raw)) throw new QuotaError(raw.slice(0, 300));
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const wait = [15, 30, 60][attempt];
      console.warn(`  HTTP ${res.status}, retrying in ${wait} s`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 500)}`);
    const json = JSON.parse(raw);
    const audio = (json.steps ?? [])
      .filter((s) => s.type === 'model_output')
      .flatMap((s) => s.content ?? [])
      .filter((c) => c.type === 'audio')
      .pop();
    if (!audio?.data) {
      writeFileSync(join(OUT, 'last-response.json'), raw);
      throw new Error('No audio in the reply; saved it to out/last-response.json');
    }
    return Buffer.from(audio.data, 'base64');
  }
}

/**
 * The macOS Linh voice at about the speed chosen in the extension (1.65x), as WAV because Chrome does not play AIFF.
 * Skipped off macOS or without Linh.
 */
function linh(text, file) {
  try {
    const rate = String(Math.round(175 * 1.65));
    const spoken = text.replace(/<[^>]+>\s*/g, '');
    execFileSync('say', ['-v', 'Linh', '-r', rate, '--file-format=WAVE', '--data-format=LEI16@22050', '-o', file, spoken]);
    return true;
  } catch {
    return false;
  }
}

mkdirSync(OUT, { recursive: true });
const rows = [];
let calls = 0;
let quotaHit = OFFLINE;
for (const line of LINES) {
  const id = String(line.n).padStart(2, '0');
  console.log(`Line ${line.n}: ${line.text}`);
  const row = { ...line, files: {} };
  for (const [kind, style] of PLAIN ? [['styled', line.style], ['plain', '']] : [['styled', line.style]]) {
    const name = `${id}-${kind}.wav`;
    if (!existsSync(join(OUT, name)) && !quotaHit) {
      if (calls++) await sleep(GAP_MS);
      try {
        writeFileSync(join(OUT, name), await tts(line.text, style));
      } catch (e) {
        if (e instanceof QuotaError) {
          quotaHit = true;
          console.error(`  Daily quota reached, skipping the remaining calls: ${e.message}`);
        } else console.error(`  ${kind}: ${e.message}`);
      }
    }
    row.files[kind] = existsSync(join(OUT, name)) ? name : null;
  }
  rmSync(join(OUT, `${id}-linh.aiff`), { force: true }); // left over from the first version of this script
  if (existsSync(join(OUT, `${id}-linh.wav`)) || linh(line.text, join(OUT, `${id}-linh.wav`))) {
    row.files.linh = `${id}-linh.wav`;
  }
  rows.push(row);
}

const cell = (f) => (f ? `<audio controls preload="none" src="${f}"></audio>` : '—');
writeFileSync(
  join(OUT, 'index.html'),
  `<!doctype html><meta charset="utf-8"><title>Gemini TTS trial</title>
<style>body{font:15px system-ui;margin:24px}td,th{padding:6px 10px;border-bottom:1px solid #ddd;text-align:left}small{color:#666}</style>
<h1>Gemini TTS: ${MODEL}, voice ${VOICE}</h1>
<table><tr><th>#</th><th>Câu</th><th>Có chỉ dẫn giọng điệu</th><th>Không chỉ dẫn</th><th>Linh (macOS, 1,65x)</th></tr>
${rows
  .map(
    (r) =>
      `<tr><td>${r.n}</td><td>${r.text.replace(/</g, '&lt;')}<br><small>${r.style}</small></td><td>${cell(r.files.styled)}</td><td>${cell(r.files.plain)}</td><td>${cell(r.files.linh)}</td></tr>`,
  )
  .join('\n')}
</table>`,
);
const missing = rows.filter((r) => r.files.styled === null || r.files.plain === null).map((r) => r.n);
if (missing.length) console.log(`\nStill missing Gemini audio for lines ${missing.join(', ')}: run again later.`);
console.log(`\n${calls} TTS calls. Open ${join(OUT, 'index.html')} to listen.`);
