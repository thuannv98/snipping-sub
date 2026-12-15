/** Vùng crop, tính theo phần trăm của khung hình tab (0 đến 100). */
export type Region = { x: number; y: number; w: number; h: number };

export type Settings = {
  region: Region;
  /** Số lần chụp mỗi giây. */
  fps: number;
  /** Bỏ các đoạn chữ có độ tin cậy thấp hơn mức này. */
  minConfidence: number;
  /** Thu nhỏ vùng crop về tối đa chừng này pixel chiều rộng trước khi OCR. */
  ocrMaxWidth: number;
  /** Trần thời gian chờ hình ổn định. Quá mức này thì OCR luôn. */
  maxWaitMs: number;
  /** Chạy phát hiện chữ và nhận dạng chữ thành hai bước riêng để đo từng pha. */
  splitPhases: boolean;
  /** Bỏ đoạn chữ lặp lại qua nhiều câu khác nhau (watermark). */
  dropWatermark: boolean;
  /** Dịch từng câu sang tiếng Việt bằng Translator API nếu tạo được. */
  translate: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  region: { x: 10, y: 72, w: 80, h: 20 },
  fps: 8,
  minConfidence: 0.8,
  ocrMaxWidth: 1280,
  maxWaitMs: 250,
  splitPhases: false,
  dropWatermark: true,
  translate: true,
};

export type Action =
  | { type: 'start'; tabId: number; settings: Settings }
  | { type: 'stop' }
  | { type: 'frame' }
  | { type: 'set-settings'; settings: Settings }
  | { type: 'translator-test' }
  | { type: 'state' }
  | { type: 'scan-start'; tabId: number; settings: Settings; rate: number; seconds: number }
  | { type: 'scan-stop' }
  | { type: 'scan-state' };

/** Popup -> background. */
export type PopupMsg = { to: 'bg' } & Action;

/** Background -> offscreen. `start` mang stream ID thay cho tab ID. */
export type OffscreenMsg = { to: 'offscreen' } & (
  | { type: 'start'; streamId: string; settings: Settings }
  | { type: 'scan-start'; streamId: string; settings: Settings }
  | { type: 'scan-abort'; error: string }
  | Exclude<Action, { type: 'start' } | { type: 'scan-start' }>
);

/**
 * Đồng hồ của video trong lúc quét trước. Trang video gửi cho background (to: 'bg'),
 * background chuyển tiếp cho offscreen (to: 'offscreen').
 */
export type VideoTimeMsg = { to: 'bg' | 'offscreen'; type: 'vt'; t: number; rate: number; req: number; done: boolean; note?: string };

/** Một câu phụ đề thu được khi quét trước, kèm mốc thời gian của video (giây). */
export type ScanCaption = { start: number; end: number; text: string; reads: number };

export type ScanResult = {
  /** Trang video của lượt quét và thời điểm quét xong. Popup điền vào để không trộn kết quả của các video khác nhau. */
  url?: string;
  at?: number;
  captions: ScanCaption[];
  requestedRate: number;
  /** Tốc độ thật đo được: số giây video trôi qua trên mỗi giây thực. */
  measuredRate: number;
  videoSeconds: number;
  scanWallSeconds: number;
  ocrWallSeconds: number;
  frames: number;
  /** Số đoạn chữ bị bỏ vì nằm ngoài dải ngang của phụ đề (watermark, chữ trong cảnh). */
  droppedByBand: number;
  /** Ghi chú từ trang video: tốc độ thật, số lần trang đặt lại tốc độ, tình trạng vùng đệm. */
  pageNote?: string;
  ocrP50: number;
  ocrP90: number;
  stream: string;
  ocrInput: string;
};

export type ScanState = { phase: 'idle' | 'scanning' | 'ocr' | 'done'; frames: number; queued: number; captions: number; videoTime: number; error?: string; result?: ScanResult };

/** Độ giống nhau của hai chuỗi, từ 0 đến 1, theo khoảng cách Levenshtein. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[n]! / Math.max(m, n);
}

export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

export type TranslatorReport = {
  context: string;
  apiPresent: boolean;
  availability?: string;
  created?: boolean;
  createMs?: number;
  sample?: string;
  translation?: string;
  translateMs?: number;
  error?: string;
};

export const SAMPLE_ZH = '你怎么现在才来？我们等了你很久。';

export type ZhViTranslator = { translate(text: string): Promise<string> };

export async function createZhViTranslator(): Promise<ZhViTranslator> {
  const T = (globalThis as any).Translator;
  if (!T) throw new Error('Trình duyệt không có Translator API (cần Chrome 138 trở lên, bản desktop).');
  return T.create({ sourceLanguage: 'zh', targetLanguage: 'vi' });
}

/** Chạy thử Translator API trong context hiện tại. Dùng chung cho popup và offscreen. */
export async function probeTranslator(context: string): Promise<TranslatorReport> {
  const T = (globalThis as any).Translator;
  const report: TranslatorReport = { context, apiPresent: !!T };
  if (!T) return report;
  try {
    report.availability = await T.availability({ sourceLanguage: 'zh', targetLanguage: 'vi' });
    const t0 = performance.now();
    const translator = await createZhViTranslator();
    report.created = true;
    report.createMs = Math.round(performance.now() - t0);
    const t1 = performance.now();
    report.sample = SAMPLE_ZH;
    report.translation = await translator.translate(SAMPLE_ZH);
    report.translateMs = Math.round(performance.now() - t1);
  } catch (e) {
    report.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  return report;
}

/** Trình bày kết quả thử Translator thành vài dòng dễ đọc. */
export function describeReport(r: TranslatorReport): string {
  const lines = [`Thử Translator trong: ${r.context}`];
  if (!r.apiPresent) return [...lines, 'KẾT QUẢ: không có Translator API ở đây.'].join('\n');
  lines.push(`Trạng thái model Trung sang Việt: ${r.availability ?? 'không rõ'}`);
  if (r.created) {
    lines.push(`KẾT QUẢ: tạo được translator (${r.createMs} ms).`);
    lines.push(`Câu mẫu: ${r.sample}`);
    lines.push(`Bản dịch: ${r.translation}`);
    lines.push(`Thời gian dịch: ${r.translateMs} ms`);
  } else {
    lines.push('KẾT QUẢ: không tạo được translator.');
  }
  if (r.error) lines.push(`Lỗi: ${r.error}`);
  return lines.join('\n');
}
