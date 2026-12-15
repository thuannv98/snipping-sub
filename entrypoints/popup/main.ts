import { browser } from 'wxt/browser';
import {
  DEFAULT_SETTINGS,
  describeReport,
  probeTranslator,
  type Action,
  similarity,
  type Region,
  type Reply,
  type ScanResult,
  type ScanState,
  type Settings,
} from '../../lib/messages';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const out = $('out');
const stage = $('stage');
const img = $<HTMLImageElement>('img');
const box = $('box');
const num = (id: string) => $<HTMLInputElement>(id);

const show = (v: unknown) => {
  out.textContent = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

function readSettings(): Settings {
  const n = (id: string, lo: number, hi: number) => clamp(Number(num(id).value) || 0, lo, hi);
  const x = n('x', 0, 99);
  const y = n('y', 0, 99);
  return {
    region: { x, y, w: n('w', 1, 100 - x), h: n('h', 1, 100 - y) },
    fps: n('fps', 1, 30),
    minConfidence: n('minConfidence', 0, 1),
    ocrMaxWidth: n('ocrMaxWidth', 200, 4000),
    maxWaitMs: n('maxWaitMs', 0, 5000),
    dropWatermark: num('dropWatermark').checked,
    translate: num('translate').checked,
    splitPhases: num('splitPhases').checked,
  };
}

function writeSettings(s: Settings): void {
  for (const k of ['x', 'y', 'w', 'h'] as const) num(k).value = String(s.region[k]);
  for (const k of ['fps', 'minConfidence', 'ocrMaxWidth', 'maxWaitMs'] as const) num(k).value = String(s[k]);
  for (const k of ['dropWatermark', 'translate', 'splitPhases'] as const) num(k).checked = s[k];
  drawBox(s.region);
}

function drawBox(r: Region): void {
  box.style.left = `${r.x}%`;
  box.style.top = `${r.y}%`;
  box.style.width = `${r.w}%`;
  box.style.height = `${r.h}%`;
}

const send = (action: Action) => browser.runtime.sendMessage({ to: 'bg', ...action }) as Promise<Reply<any>>;

async function save(): Promise<Settings> {
  const settings = readSettings();
  writeSettings(settings);
  await browser.storage.local.set({ settings });
  return settings;
}

async function refreshFrame(quiet = false): Promise<void> {
  const r = await send({ type: 'frame' });
  if (!r.ok) {
    if (!quiet) show(`Lỗi: ${r.error}`);
    return;
  }
  img.src = r.data.dataUrl;
  stage.style.display = 'block';
}

/** Áp cài đặt mới vào phiên đang chạy, không cần bấm Bắt đầu lại. */
async function applyLive(): Promise<void> {
  const settings = await save();
  const r = await send({ type: 'set-settings', settings });
  if (r.ok) show(`Đã áp dụng. Ảnh đưa vào OCR: ${r.data.ocrInput} px.`);
}

// Kéo chuột trên ảnh để khoanh vùng, giống công cụ chụp màn hình.
let dragFrom: { x: number; y: number } | null = null;
const pos = (e: MouseEvent) => {
  const b = stage.getBoundingClientRect();
  return { x: clamp(((e.clientX - b.left) / b.width) * 100, 0, 100), y: clamp(((e.clientY - b.top) / b.height) * 100, 0, 100) };
};
const regionFrom = (a: { x: number; y: number }, b: { x: number; y: number }): Region => ({
  x: round1(Math.min(a.x, b.x)),
  y: round1(Math.min(a.y, b.y)),
  w: round1(Math.max(1, Math.abs(a.x - b.x))),
  h: round1(Math.max(1, Math.abs(a.y - b.y))),
});
stage.addEventListener('mousedown', (e) => {
  dragFrom = pos(e);
  e.preventDefault();
});
window.addEventListener('mousemove', (e) => {
  if (dragFrom) drawBox(regionFrom(dragFrom, pos(e)));
});
window.addEventListener('mouseup', (e) => {
  if (!dragFrom) return;
  const r = regionFrom(dragFrom, pos(e));
  dragFrom = null;
  if (r.w < 2 || r.h < 2) return drawBox(readSettings().region); // bấm nhầm, không phải kéo
  for (const k of ['x', 'y', 'w', 'h'] as const) num(k).value = String(r[k]);
  void applyLive();
});

document.querySelectorAll('input').forEach((el) => {
  if (el.id !== 'scanSeconds') el.addEventListener('change', () => void applyLive());
});

$('start').addEventListener('click', async () => {
  const settings = await save();
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return show('Không tìm thấy tab đang mở.');
  show('Đang khởi động. Lần đầu phải tải model OCR (khoảng 6 MB), có thể mất vài chục giây.');
  const r = await send({ type: 'start', tabId: tab.id, settings });
  if (!r.ok) return show(`Lỗi: ${r.error}`);
  show(
    [
      'Đã bắt đầu.',
      `Stream: ${r.data.stream}. Ảnh đưa vào OCR: ${r.data['ảnh đưa vào OCR']} px.`,
      `WebGPU: ${r.data.webgpu ? 'có' : 'không'}.`,
      `Translator: ${r.data.translator}.`,
      'Xem log: chrome://extensions > Hardsub spike > offscreen.html',
    ].join('\n'),
  );
  await refreshFrame(true);
});

$('stop').addEventListener('click', async () => {
  const state = await send({ type: 'state' }).catch(() => null);
  const r = await send({ type: 'stop' });
  stage.style.display = 'none';
  const text = r.ok ? `Đã dừng.\n${state?.ok ? state.data.summary : ''}` : `Lỗi: ${r.error}`;
  if (r.ok) await browser.storage.local.set({ lastSummary: text });
  show(text);
});

$('frame').addEventListener('click', () => void refreshFrame());

$('tr-popup').addEventListener('click', async () => {
  show('Đang thử trong popup. Nếu Chrome phải tải model dịch thì sẽ mất một lúc, giữ popup mở.');
  show(describeReport(await probeTranslator('popup')));
});

$('tr-off').addEventListener('click', async () => {
  show('Đang thử trong offscreen document.');
  const r = await send({ type: 'translator-test' });
  show(r.ok ? describeReport(r.data) : `Lỗi: ${r.error}`);
});


// ---------- Quét trước ----------

let scanPoll: ReturnType<typeof setInterval> | null = null;

function describeScan(r: ScanResult, baseline: ScanResult | null): string {
  const lines = [
    `QUÉT XONG ở ${r.requestedRate}x${r.at ? ` lúc ${new Date(r.at).toLocaleTimeString('vi-VN')}` : ''}: ${r.captions.length} câu trong ${r.videoSeconds} giây video`,
    `Tốc độ thật đo được: ${r.measuredRate}x (yêu cầu ${r.requestedRate}x)`,
    `Thời gian tua: ${r.scanWallSeconds} giây. Tới khi OCR xong hết: ${r.ocrWallSeconds} giây`,
    `Khung hình đưa vào OCR: ${r.frames} (trung bình ${(r.frames / Math.max(1, r.captions.length)).toFixed(1)} khung mỗi câu). OCR mỗi khung: p50 ${r.ocrP50} ms, p90 ${r.ocrP90} ms`,
    `Đoạn chữ bị bỏ vì nằm ngoài dải phụ đề (watermark, chữ trong cảnh): ${r.droppedByBand ?? 0}`,
    r.videoSeconds > 0 ? `Ước tính cho một tập 45 phút ở tốc độ này: khoảng ${Math.round(((r.ocrWallSeconds / r.videoSeconds) * 2700) / 6) / 10} phút` : 'Không quét được giây video nào.',
    `Stream ${r.stream}, ảnh đưa vào OCR ${r.ocrInput}`,
    ...(r.pageNote ? [`Trang video: ${r.pageNote}`] : []),
  ];
  if (baseline && baseline.requestedRate !== r.requestedRate) {
    const missed = baseline.captions.filter((b) => !r.captions.some((c) => similarity(b.text, c.text) >= 0.7));
    const extra = r.captions.filter((c) => !baseline.captions.some((b) => similarity(b.text, c.text) >= 0.7));
    const found = baseline.captions.length - missed.length;
    lines.push('', `SO VỚI LẦN QUÉT ${baseline.requestedRate}x (${baseline.captions.length} câu): bắt được ${found}/${baseline.captions.length} (${Math.round((found / Math.max(1, baseline.captions.length)) * 100)}%)`);
    if (missed.length) lines.push(`Bị sót ${missed.length} câu:`, ...missed.slice(0, 15).map((m) => `  ${m.start.toFixed(1)}s ${m.text}`));
    if (extra.length) lines.push(`Có thêm ${extra.length} câu mà lần ${baseline.requestedRate}x không có:`, ...extra.slice(0, 8).map((m) => `  ${m.start.toFixed(1)}s ${m.text}`));
  } else if (!baseline) {
    lines.push('', 'Chưa có lần quét nào chậm hơn và đủ dài để so. Quét trọn đoạn này ở 1x hoặc 2x để làm mốc.');
  }
  return lines.join('\n');
}

/** Mốc so sánh: lần quét chậm nhất đã đi được ít nhất 90% quãng video của lần đang xét. Lần bị dừng sớm không làm mốc được. */
function pickBaseline(scans: Record<string, ScanResult>, r: ScanResult): ScanResult | null {
  return Object.values(scans).filter((s) => s.videoSeconds >= r.videoSeconds * 0.9).sort((a, b) => a.requestedRate - b.requestedRate)[0] ?? null;
}

async function loadScans(): Promise<Record<string, ScanResult>> {
  return ((await browser.storage.local.get('scans')).scans as Record<string, ScanResult> | undefined) ?? {};
}

async function scanDiag(): Promise<string> {
  const d = (await browser.storage.local.get('scanDiag')).scanDiag as string | undefined;
  return d ? `\n\nVideo đã điều khiển: ${d}` : '';
}

async function onScanDone(r: ScanResult): Promise<void> {
  // Mỗi lần quét được gắn với trang video của nó. Kết quả của video khác, hoặc của bản tool cũ
  // (không có địa chỉ trang), bị bỏ để không lẫn vào phép so sánh.
  const url = ((await browser.storage.local.get('scanUrl')).scanUrl as string | undefined) ?? '';
  const all = await loadScans();
  const scans: Record<string, ScanResult> = {};
  for (const [k, v] of Object.entries(all)) if (v.url && v.url === url) scans[k] = v;
  // Popup mở lại sau khi quét xong sẽ nhận lại đúng kết quả cũ từ offscreen: giữ nguyên giờ đã ghi.
  const prev = scans[String(r.requestedRate)];
  const same = !!prev && prev.frames === r.frames && prev.captions.length === r.captions.length && prev.scanWallSeconds === r.scanWallSeconds;
  r.url = url;
  r.at = same ? prev!.at : Date.now();
  scans[String(r.requestedRate)] = r;
  await browser.storage.local.set({ scans, lastScanRate: r.requestedRate });
  show(describeScan(r, pickBaseline(scans, r)) + (await scanDiag()));
}

function startScanPolling(): void {
  if (scanPoll) clearInterval(scanPoll);
  scanPoll = setInterval(async () => {
    const r = await send({ type: 'scan-state' }).catch(() => null);
    if (!r?.ok) return;
    const st = r.data as ScanState;
    if (st.phase === 'scanning') show(`Đang quét: video ở giây ${st.videoTime}, đã chụp ${st.frames} khung, còn ${st.queued} khung chờ OCR, ${st.captions} câu.`);
    if (st.phase === 'ocr') show(`Đã tua xong. OCR đang xử lý nốt ${st.queued} khung, ${st.captions} câu.`);
    if (st.phase === 'done') {
      clearInterval(scanPoll!);
      scanPoll = null;
      if (st.error) show(`Quét không thành công: ${st.error}` + (await scanDiag()));
      else if (st.result) await onScanDone(st.result);
    }
  }, 500);
}

$('scan').addEventListener('click', async () => {
  const settings = await save();
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return show('Không tìm thấy tab đang mở.');
  const rate = Number($<HTMLSelectElement>('scanRate').value);
  const seconds = Math.max(10, Number(num('scanSeconds').value) || 180);
  await browser.storage.local.set({ scanUi: { rate, seconds }, scanUrl: (tab.url ?? '').split('#')[0] });
  stage.style.display = 'none';
  show('Đang chuẩn bị quét. Popup này có thể đóng, việc quét vẫn chạy.');
  // Background lo toàn bộ: mở stream, rồi cho trang video tua. Đóng popup giữa chừng không làm hỏng lượt quét.
  void send({ type: 'scan-start', tabId: tab.id, settings, rate, seconds }).then((r) => {
    if (!r.ok) show(`Lỗi: ${r.error}`);
  });
  startScanPolling();
});

$('scanStop').addEventListener('click', async () => {
  await send({ type: 'scan-stop' });
  startScanPolling();
});

const fmtTime = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

$('scanCopy').addEventListener('click', async () => {
  const scans = await loadScans();
  const rates = Object.keys(scans).map(Number).sort((a, b) => a - b);
  if (!rates.length) return show('Chưa có lần quét nào.');
  const parts = rates.map((rate) => {
    const r = scans[String(rate)]!;
    return [describeScan(r, pickBaseline(scans, r)), '', ...r.captions.map((c) => `${fmtTime(c.start)}\t${fmtTime(c.end)}\t${c.reads}\t${c.text}`)].join('\n');
  });
  await navigator.clipboard.writeText(parts.join('\n\n==========\n\n'));
  show(`Đã chép kết quả của ${rates.length} lần quét (${rates.map((r) => `${r}x`).join(', ')}).`);
});

$('scanClear').addEventListener('click', async () => {
  await browser.storage.local.remove(['scans', 'lastScanRate']);
  show('Đã xoá các lần quét đã lưu.');
});

$('scanToBench').addEventListener('click', async () => {
  const scans = await loadScans();
  const last = (await browser.storage.local.get('lastScanRate')).lastScanRate as number | undefined;
  const r = last !== undefined ? scans[String(last)] : undefined;
  if (!r) return show('Chưa có lần quét nào.');
  const bench = ((await browser.storage.local.get('bench')).bench as Record<string, unknown> | undefined) ?? {};
  await browser.storage.local.set({ bench: { ...bench, lines: r.captions.map((c) => c.text).join('\n'), mode: 'batch' } });
  await browser.tabs.create({ url: browser.runtime.getURL('/bench.html' as any) });
});

$('bench').addEventListener('click', () => void browser.tabs.create({ url: browser.runtime.getURL('/bench.html' as any) }));

async function scanInProgress(): Promise<boolean> {
  const r = await send({ type: 'scan-state' }).catch(() => null);
  return !!r && r.ok && ['scanning', 'ocr', 'done'].includes((r.data as ScanState).phase);
}

async function init(): Promise<void> {
  const stored = await browser.storage.local.get('settings');
  writeSettings({ ...DEFAULT_SETTINGS, ...(stored.settings as Partial<Settings> | undefined) });
  const scanUi = (await browser.storage.local.get('scanUi')).scanUi as { rate: number; seconds: number } | undefined;
  if (scanUi) {
    $<HTMLSelectElement>('scanRate').value = String(scanUi.rate);
    num('scanSeconds').value = String(scanUi.seconds);
  }
  const state = await send({ type: 'state' }).catch(() => null);
  if (state?.ok && state.data.running) {
    show(`Đang chạy. Câu gần nhất: ${state.data.lastText || '(chưa có)'}\n${state.data.summary}`);
    await refreshFrame(true);
  } else if (await scanInProgress()) {
    startScanPolling();
  } else {
    const last = (await browser.storage.local.get('lastSummary')).lastSummary as string | undefined;
    if (last) show(`Lần chạy gần nhất:\n${last}`);
  }
}

void init();
