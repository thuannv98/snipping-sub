import { browser } from 'wxt/browser';
import { SAMPLE_LINES } from '../../lib/dataset';
import { parseGlossary, selectGlossary, withGlossary } from '../../lib/glossary';
import { t } from '../../lib/i18n';
import {
  BATCH_SYSTEM,
  DEFAULT_SYSTEM,
  LlmError,
  PRESETS,
  badOutput,
  buildBatchMessage,
  buildUserMessage,
  callLlm,
  isNormalFinish,
  parseBatch,
  type ContextLine,
  type Preset,
} from '../../lib/llm';
import { createStore } from '../../lib/store';
import { secureOriginOf } from '../../lib/base-url';
import { fromLlmProvider } from '../../lib/translate';

// API keys live in lib/store.ts only, shared with the popup. The key field starts empty and is emptied after a save,
// so a saved key is never shown again; leaving it empty uses the saved key.
const store = createStore(browser.storage.local);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const inp = (id: string) => $<HTMLInputElement>(id);
const presetSel = $<HTMLSelectElement>('preset');
const rows = $('rows');
const statusEl = $('status');
const summaryEl = $('summary');

type Row = {
  n: number;
  zh: string;
  vi: string;
  firstMs: number;
  totalMs: number;
  inTok: number | null;
  outTok: number | null;
  cut?: string;
  bad?: string;
  error?: string;
};
let results: Row[] = [];
let abort: AbortController | null = null;
/** Model and prices of the current run, fixed when Run is clicked. Editing the fields mid-run has no effect. */
let runInfo = { model: '', priceIn: 0, priceOut: 0, contextN: 0, batch: false };
/** Per-call stats in batch mode. */
let calls: { ms: number; inTok: number; outTok: number; lines: number }[] = [];

type Saved = {
  presetId?: string;
  system?: string;
  glossary?: string;
  lines?: string;
  contextN?: number;
  extras?: Record<string, string>;
  mode?: string;
  batchSize?: number;
  overrides?: Record<string, Partial<Preset>>;
};
let saved: Saved = {};

const currentPreset = () => PRESETS.find((p) => p.id === presetSel.value) ?? PRESETS[0]!;

function loadPreset(): void {
  const p = { ...currentPreset(), ...(saved.overrides?.[presetSel.value] ?? {}) };
  inp('model').value = p.model;
  inp('baseUrl').value = p.baseUrl;
  inp('priceIn').value = String(p.priceIn);
  inp('priceOut').value = String(p.priceOut);
  inp('delayMs').value = String(p.delayMs);
  inp('apiKey').value = '';
  void renderKeyPlaceholder();
  inp('extra').value = saved.extras?.[presetSel.value] ?? '';
  $('note').textContent = p.note ?? '';
}

/** The bench's base URL field, if it parses and uses https: a key is only read or saved for that server (rule 1). */
function benchBaseUrl(): string | undefined {
  const raw = inp('baseUrl').value.trim();
  return secureOriginOf(raw) ? raw : undefined;
}

async function renderKeyPlaceholder(): Promise<void> {
  const baseUrl = benchBaseUrl();
  const state = baseUrl ? await store.keyState(fromLlmProvider(currentPreset().provider), baseUrl) : undefined;
  inp('apiKey').placeholder = t(
    state?.status === 'ok'
      ? 'keyPlaceholderSaved'
      : state?.status === 'other-server'
        ? 'keyPlaceholderOtherServer'
        : 'keyPlaceholderEmpty',
  );
}

async function persist(): Promise<void> {
  const p = currentPreset();
  const typed = inp('apiKey').value.trim();
  inp('apiKey').value = '';
  const keyBaseUrl = benchBaseUrl();
  if (typed && keyBaseUrl) {
    // Bound to the server in the base URL field: the key is never read back for another one.
    await store.putKey(fromLlmProvider(p.provider), typed, keyBaseUrl);
    await renderKeyPlaceholder();
  } else if (typed) statusEl.textContent = 'Địa chỉ máy chủ không hợp lệ nên chưa lưu key.';
  saved = {
    presetId: p.id,
    system: $<HTMLTextAreaElement>('system').value,
    glossary: $<HTMLTextAreaElement>('glossary').value,
    lines: $<HTMLTextAreaElement>('lines').value,
    contextN: Number(inp('contextN').value) || 0,
    mode: $<HTMLSelectElement>('mode').value,
    batchSize: Number(inp('batchSize').value) || 100,
    extras: { ...saved.extras, [p.id]: inp('extra').value.trim() },
    overrides: {
      ...saved.overrides,
      [p.id]: {
        model: inp('model').value.trim(),
        baseUrl: inp('baseUrl').value.trim(),
        priceIn: Number(inp('priceIn').value) || 0,
        priceOut: Number(inp('priceOut').value) || 0,
        delayMs: Number(inp('delayMs').value) || 0,
      },
    },
  };
  await browser.storage.local.set({ bench: saved });
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : 0;
}

function renderSummary(done: boolean): void {
  const ok = results.filter((r) => !r.error);
  if (!ok.length) return;
  if (runInfo.batch) return renderBatchSummary(done, ok);
  const first = ok.map((r) => r.firstMs);
  const total = ok.map((r) => r.totalMs);
  const inTok = ok.reduce((s, r) => s + (r.inTok ?? 0), 0);
  const outTok = ok.reduce((s, r) => s + (r.outTok ?? 0), 0);
  const cost = (inTok * runInfo.priceIn + outTok * runInfo.priceOut) / 1e6;
  const cut = ok.filter((r) => r.cut).length;
  const bad = ok.filter((r) => r.bad).length;
  const per1000 = (cost / ok.length) * 1000;
  summaryEl.textContent = [
    `${done ? 'XONG' : 'ĐANG CHẠY'}: ${runInfo.model}, ${ok.length} dòng, ${results.length - ok.length} lỗi, ${cut} dòng bị cắt giữa chừng, ${bad} dòng đầu ra hỏng (rỗng, còn chữ Hán, lẫn thẻ), ngữ cảnh ${runInfo.contextN} dòng`,
    `Dòng mất hơn 1 giây: ${total.filter((t) => t > 1000).length}/${ok.length}. Hơn 2 giây: ${total.filter((t) => t > 2000).length}/${ok.length}`,
    `Tới chữ đầu tiên: p50 ${pct(first, 50)} ms, p90 ${pct(first, 90)} ms`,
    `Tới khi xong câu:  p50 ${pct(total, 50)} ms, p90 ${pct(total, 90)} ms`,
    `Token: ${inTok} vào, ${outTok} ra (trung bình ${Math.round(inTok / ok.length)} vào, ${Math.round(outTok / ok.length)} ra mỗi dòng)`,
    `Chi phí theo giá ${runInfo.priceIn} / ${runInfo.priceOut} USD mỗi triệu token: ${cost.toFixed(4)} USD cho ${ok.length} dòng, tức khoảng ${per1000.toFixed(3)} USD cho 1.000 dòng`,
    `Lưu ý: thời gian đo từ máy này tới máy chủ của nhà cung cấp. Cộng thêm khoảng 250 ms của phần chụp và OCR để ra độ trễ người xem thấy.`,
  ].join('\n');
}

function renderBatchSummary(done: boolean, ok: Row[]): void {
  const inTok = calls.reduce((a, c) => a + c.inTok, 0);
  const outTok = calls.reduce((a, c) => a + c.outTok, 0);
  const ms = calls.reduce((a, c) => a + c.ms, 0);
  const cost = (inTok * runInfo.priceIn + outTok * runInfo.priceOut) / 1e6;
  const bad = ok.filter((r) => r.bad).length;
  summaryEl.textContent = [
    `${done ? 'XONG' : 'ĐANG CHẠY'} (CẢ LÔ): ${runInfo.model}, ${ok.length} dòng trong ${calls.length} lượt gọi, ${results.length - ok.length} dòng thiếu bản dịch, ${bad} dòng đầu ra hỏng`,
    `Tổng thời gian chờ model: ${(ms / 1000).toFixed(1)} giây (${calls.map((c) => (c.ms / 1000).toFixed(1)).join(' + ')})`,
    `Token: ${inTok} vào, ${outTok} ra (trung bình ${Math.round(inTok / ok.length)} vào, ${Math.round(outTok / ok.length)} ra mỗi dòng)`,
    `Chi phí theo giá ${runInfo.priceIn} / ${runInfo.priceOut} USD mỗi triệu token: ${cost.toFixed(4)} USD cho ${ok.length} dòng, tức khoảng ${((cost / ok.length) * 1000).toFixed(3)} USD cho 1.000 dòng`,
    `Số lượt gọi cho một tập 1.000 dòng với cỡ lô này: khoảng ${Math.ceil(1000 / Math.max(1, calls[0]?.lines ?? 1))}`,
  ].join('\n');
}

const label = (r: Row) => `${r.vi}${r.bad ? ` [HỎNG: ${r.bad}]` : ''}${r.cut ? ` [BỊ CẮT: ${r.cut}]` : ''}`;

function addRow(r: Row): void {
  const tr = document.createElement('tr');
  if (r.error) tr.className = 'err';
  const cell = (text: string, cls = '') => {
    const td = document.createElement('td');
    td.textContent = text;
    if (cls) td.className = cls;
    tr.appendChild(td);
  };
  cell(String(r.n), 'n');
  cell(r.zh, 'zh');
  cell(r.error ?? label(r));
  cell(r.error ? '' : String(r.firstMs), 'n');
  cell(r.error ? '' : String(r.totalMs), 'n');
  cell(r.error ? '' : `${r.inTok ?? '?'} / ${r.outTok ?? '?'}`, 'n');
  rows.appendChild(tr);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

async function run(): Promise<void> {
  await persist();
  const p = currentPreset();
  const model = inp('model').value.trim();
  const baseUrl = inp('baseUrl').value.trim();
  const baseOrigin = secureOriginOf(baseUrl);
  if (!baseOrigin) return void (statusEl.textContent = 'Địa chỉ máy chủ không hợp lệ (cần https).');
  // Only a key saved for this very server (rule 1).
  const keyState = await store.keyState(fromLlmProvider(p.provider), baseUrl);
  const apiKey = (await store.getKey(fromLlmProvider(p.provider), baseUrl)) ?? '';
  if (!model) return void (statusEl.textContent = 'Thiếu mã model.');
  if (keyState.status === 'other-server') return void (statusEl.textContent = t('keyOtherServer'));
  if (!apiKey) return void (statusEl.textContent = 'Thiếu API key.');
  let extra: Record<string, unknown> | undefined;
  try {
    extra = inp('extra').value.trim() ? JSON.parse(inp('extra').value) : undefined;
  } catch {
    return void (statusEl.textContent = 'Ô "Tham số thêm" không phải JSON hợp lệ.');
  }

  // A base URL outside the three built-in providers needs its own host permission.
  // A request that throws was not granted: never send the key on a guess.
  const origin = baseOrigin + '/*';
  const granted = await browser.permissions.request({ origins: [origin] }).catch(() => false);
  if (!granted) return void (statusEl.textContent = `Chưa được cấp quyền truy cập ${origin}.`);

  const lines = $<HTMLTextAreaElement>('lines')
    .value.split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const system = $<HTMLTextAreaElement>('system').value;
  const glossary = $<HTMLTextAreaElement>('glossary').value;
  // Batch mode sends a glossary the way the extension does (lib/glossary.ts) when every line of it parses; otherwise,
  // and in line mode, the text goes as it is under NAME GLOSSARY, as before.
  const parsedGlossary = parseGlossary(glossary);
  const glossaryEntries = parsedGlossary.ok ? parsedGlossary.entries : [];
  const contextN = Number(inp('contextN').value) || 0;
  const delayMs = Number(inp('delayMs').value) || 0;

  const batch = $<HTMLSelectElement>('mode').value === 'batch';
  const batchSize = Math.max(5, Number(inp('batchSize').value) || 100);
  runInfo = {
    model,
    priceIn: Number(inp('priceIn').value) || 0,
    priceOut: Number(inp('priceOut').value) || 0,
    contextN,
    batch,
  };
  calls = [];
  presetSel.disabled = true;
  results = [];
  rows.textContent = '';
  summaryEl.textContent = 'Đang chạy, chưa có dòng nào xong.';
  abort = new AbortController();
  $<HTMLButtonElement>('run').disabled = true;
  $<HTMLButtonElement>('stop').disabled = false;
  const context: ContextLine[] = [];
  let retries = 0;
  let failStreak = 0;
  let halted = '';

  if (batch) {
    for (let start = 0; start < lines.length && !abort.signal.aborted && !halted; start += batchSize) {
      const chunk = lines.slice(start, start + batchSize);
      statusEl.textContent = `Lô ${Math.floor(start / batchSize) + 1}/${Math.ceil(lines.length / batchSize)} (${chunk.length} dòng). Model đang dịch, có thể mất vài chục giây.`;
      const user = glossaryEntries.length
        ? withGlossary(
            selectGlossary(glossaryEntries, chunk),
            buildBatchMessage('', context.slice(-5), chunk, start + 1),
          )
        : buildBatchMessage(glossary, context.slice(-5), chunk, start + 1);
      let map = new Map<number, string>();
      let err = '';
      let res: Awaited<ReturnType<typeof callLlm>> | null = null;
      const waits = [3000, 10000];
      for (let attempt = 0; ; attempt++) {
        try {
          // Each translated line is about 15 to 25 tokens, plus headroom for models that reason first.
          res = await callLlm({
            provider: p.provider,
            baseUrl,
            model,
            apiKey,
            system: BATCH_SYSTEM,
            user,
            maxTokens: chunk.length * 40 + 2000,
            extra,
            signal: abort.signal,
          });
          map = parseBatch(res.text);
          err = '';
          break;
        } catch (e) {
          if (abort.signal.aborted) break;
          err = e instanceof Error ? e.message : String(e);
          const transient = !(e instanceof LlmError) || e.status >= 500;
          if (!transient || attempt >= waits.length) break;
          retries++;
          await sleep(waits[attempt]!, abort.signal);
        }
      }
      if (abort.signal.aborted) break;
      if (res)
        calls.push({ ms: res.totalMs, inTok: res.inTokens ?? 0, outTok: res.outTokens ?? 0, lines: chunk.length });
      const cutNote = res && !isNormalFinish(res.finish) ? (res.finish ?? 'luồng kết thúc không báo lý do') : undefined;
      for (let k = 0; k < chunk.length; k++) {
        const n = start + k + 1;
        const zh = chunk[k]!;
        const vi = map.get(n);
        const row: Row = {
          n,
          zh,
          vi: vi ?? '',
          firstMs: k === 0 && res ? res.firstMs : 0,
          totalMs: k === 0 && res ? res.totalMs : 0,
          inTok: k === 0 && res ? res.inTokens : 0,
          outTok: k === 0 && res ? res.outTokens : 0,
        };
        if (err) row.error = err;
        else if (vi === undefined)
          row.error = cutNote ? `Thiếu bản dịch (model dừng sớm: ${cutNote})` : 'Thiếu bản dịch cho dòng này';
        else {
          row.bad = vi === '-' ? undefined : (badOutput(vi) ?? undefined);
          if (vi && vi !== '-' && !row.bad) context.push({ zh, vi });
        }
        results.push(row);
        addRow(row);
      }
      renderSummary(false);
      if (err) {
        const status = /HTTP (\d+)/.exec(err)?.[1];
        halted =
          status === '429'
            ? 'Vượt giới hạn lượt gọi (429). Thử lại sau, hoặc giảm số dòng mỗi lô.'
            : `Dừng vì lỗi: ${err.slice(0, 160)}`;
      }
      if (delayMs && start + batchSize < lines.length) await sleep(delayMs, abort.signal);
    }
  } else
    for (let i = 0; i < lines.length && !abort.signal.aborted; i++) {
      const zh = lines[i]!;
      statusEl.textContent = `Dòng ${i + 1}/${lines.length}`;
      const row: Row = { n: i + 1, zh, vi: '', firstMs: 0, totalMs: 0, inTok: null, outTok: null };
      const user = buildUserMessage(glossary, context.slice(-contextN), zh);
      // 5xx and network errors are usually transient (overloaded server): retry twice with growing pauses.
      const waits = [2000, 6000];
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await callLlm({
            provider: p.provider,
            baseUrl,
            model,
            apiKey,
            system,
            user,
            maxTokens: 200,
            extra,
            signal: abort.signal,
          });
          Object.assign(row, {
            vi: r.text,
            firstMs: r.firstMs,
            totalMs: r.totalMs,
            inTok: r.inTokens,
            outTok: r.outTokens,
            error: undefined,
            bad: badOutput(r.text) ?? undefined,
            cut: isNormalFinish(r.finish) ? undefined : (r.finish ?? 'luồng kết thúc không báo lý do'),
          });
          // Lines judged as junk ("-") are not added to the context.
          if (r.text && r.text !== '-' && !badOutput(r.text)) context.push({ zh, vi: r.text });
          break;
        } catch (e) {
          if (abort.signal.aborted) break;
          row.error = e instanceof Error ? e.message : String(e);
          const transient = !(e instanceof LlmError) || e.status >= 500;
          if (!transient || attempt >= waits.length) break;
          retries++;
          statusEl.textContent = `Dòng ${i + 1}/${lines.length}: máy chủ bận, thử lại lần ${attempt + 1}`;
          await sleep(waits[attempt]!, abort.signal);
        }
      }
      if (abort.signal.aborted) break;
      failStreak = row.error ? failStreak + 1 : 0;
      results.push(row);
      addRow(row);
      renderSummary(false);
      if (row.error) {
        const status = /HTTP (\d+)/.exec(row.error)?.[1];
        if (status === '429') halted = 'Vượt giới hạn lượt gọi (429). Tăng "Nghỉ giữa hai lượt" rồi chạy lại.';
        else if (status?.startsWith('4')) halted = `Dừng vì lỗi ${status}. Kiểm tra API key và mã model.`;
        else if (failStreak >= 3)
          halted =
            'Dừng: 3 dòng liên tiếp lỗi dù đã thử lại. Máy chủ của model này đang quá tải hoặc mạng có vấn đề. Thử model khác hoặc chạy lại sau.';
        if (halted) break;
      }
      if (delayMs && i < lines.length - 1) await sleep(delayMs, abort.signal);
    }

  renderSummary(true);
  if (!results.some((r) => !r.error)) summaryEl.textContent = `Không dòng nào dịch được với ${model}.`;
  else if (retries) summaryEl.textContent += `\nSố lần phải thử lại vì máy chủ bận: ${retries}`;
  statusEl.textContent = halted || (abort.signal.aborted ? 'Đã dừng.' : 'Xong.');
  $<HTMLButtonElement>('run').disabled = false;
  $<HTMLButtonElement>('stop').disabled = true;
  presetSel.disabled = false;
}

$('run').addEventListener('click', () => void run());
$('stop').addEventListener('click', () => abort?.abort());
$('copy').addEventListener('click', async () => {
  const head = ['#', 'Gốc', 'LLM', 'Chữ đầu (ms)', 'Xong (ms)', 'Token vào', 'Token ra'].join('\t');
  const body = results.map((r) =>
    [r.n, r.zh, r.error ?? label(r), r.firstMs, r.totalMs, r.inTok ?? '', r.outTok ?? ''].join('\t'),
  );
  await navigator.clipboard.writeText([summaryEl.textContent, '', head, ...body].join('\n'));
  statusEl.textContent = 'Đã chép tổng kết và bảng kết quả (không gồm API key).';
});
presetSel.addEventListener('change', loadPreset);

/**
 * Older builds kept keys in `bench.keys`, one per provider. The server each was used with is unknown (one OpenAI key
 * may have served several presets, each with its own base URL override), so binding it to any server is a guess that
 * could send it to the wrong origin (rule 1). Drop them; the user types the key again. Returns true if any was dropped.
 */
async function dropLegacyKeys(stored: Saved & { keys?: unknown }): Promise<boolean> {
  if (!('keys' in stored)) return false;
  const keys = stored.keys && typeof stored.keys === 'object' ? Object.values(stored.keys as object) : [];
  delete stored.keys;
  await browser.storage.local.set({ bench: stored });
  return keys.some((k) => typeof k === 'string' && k.trim() !== '');
}

async function init(): Promise<void> {
  for (const p of PRESETS) presetSel.add(new Option(p.label, p.id));
  const stored = ((await browser.storage.local.get('bench')).bench as (Saved & { keys?: unknown }) | undefined) ?? {};
  const dropped = await dropLegacyKeys(stored);
  saved = stored;
  if (saved.presetId && PRESETS.some((p) => p.id === saved.presetId)) presetSel.value = saved.presetId;
  $<HTMLTextAreaElement>('system').value = saved.system || DEFAULT_SYSTEM;
  $<HTMLTextAreaElement>('glossary').value = saved.glossary ?? '';
  $<HTMLTextAreaElement>('lines').value = saved.lines || SAMPLE_LINES.join('\n');
  inp('contextN').value = String(saved.contextN ?? 8);
  $<HTMLSelectElement>('mode').value = saved.mode ?? 'line';
  inp('batchSize').value = String(saved.batchSize ?? 100);
  loadPreset();
  if (dropped) statusEl.textContent = 'Key cũ của trang thử đã bị xoá vì không rõ máy chủ đi kèm. Hãy nhập lại key.';
}

void init();
