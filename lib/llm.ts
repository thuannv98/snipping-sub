/** Gọi LLM theo kiểu streaming, đo thời gian tới token đầu tiên và tổng thời gian. */

export type ProviderId = 'gemini' | 'anthropic' | 'openai';

export type Preset = {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  baseUrl: string;
  /** Giá USD cho mỗi triệu token, lấy từ các trang tổng hợp giá tháng 12/2026. Sửa được trong trang thử. */
  priceIn: number;
  priceOut: number;
  /** Nghỉ giữa hai lượt gọi (ms). Bậc miễn phí của Gemini giới hạn số lượt mỗi phút. */
  delayMs: number;
  note?: string;
};

export const PRESETS: Preset[] = [
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    priceIn: 0.25,
    priceOut: 1.5,
    delayMs: 4500,
    note: 'Có bậc miễn phí. Giới hạn được báo cáo: khoảng 15 lượt/phút, 500 lượt/ngày.',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    priceIn: 0.3,
    priceOut: 2.5,
    delayMs: 4500,
    note: 'Có bậc miễn phí. Giới hạn được báo cáo: khoảng 15 lượt/phút, 500 lượt/ngày.',
  },
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    baseUrl: 'https://api.anthropic.com/v1',
    priceIn: 0.1,
    priceOut: 0.5,
    delayMs: 0,
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI hoặc API tương thích (tự nhập model)',
    provider: 'openai',
    model: '',
    baseUrl: 'https://api.openai.com/v1',
    priceIn: 0.1,
    priceOut: 0.5,
    delayMs: 0,
    note: 'Nhập đúng mã model của nhà cung cấp. Dùng được với mọi API theo chuẩn chat/completions.',
  },
];

export type LlmRequest = {
  provider: ProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  system: string;
  user: string;
  maxTokens: number;
  /** Tham số thêm, trộn vào thân request. Ví dụ {"reasoning_effort":"low"} cho model có bước suy luận. */
  extra?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type LlmResult = {
  text: string;
  /** Thời gian tới đoạn chữ đầu tiên (ms). */
  firstMs: number;
  totalMs: number;
  inTokens: number | null;
  outTokens: number | null;
  /** Lý do model dừng, theo cách gọi của từng nhà cung cấp. Dùng để phát hiện câu bị cắt giữa chừng. */
  finish: string | null;
};

/** Đọc một luồng SSE, gọi onData với phần JSON của từng dòng `data:`. */
async function readSse(res: Response, onData: (json: any) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        onData(JSON.parse(payload));
      } catch {
        // dòng không phải JSON: bỏ qua
      }
    }
  }
}

function buildFetch(req: LlmRequest): { url: string; init: RequestInit } {
  const base = req.baseUrl.replace(/\/+$/, '');
  const json = (headers: Record<string, string>, body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...(body as object), ...(req.extra ?? {}) }),
    signal: req.signal,
  });
  switch (req.provider) {
    case 'gemini':
      return {
        url: `${base}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
        init: json(
          { 'x-goog-api-key': req.apiKey },
          {
            systemInstruction: { parts: [{ text: req.system }] },
            contents: [{ role: 'user', parts: [{ text: req.user }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens: req.maxTokens },
          },
        ),
      };
    case 'anthropic':
      return {
        url: `${base}/messages`,
        init: json(
          {
            'x-api-key': req.apiKey,
            'anthropic-version': '2023-06-01',
            // Cho phép gọi thẳng từ trình duyệt. Chỉ hợp với việc tự dùng: key nằm ngay trên máy.
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          {
            model: req.model,
            max_tokens: req.maxTokens,
            temperature: 0.3,
            system: req.system,
            messages: [{ role: 'user', content: req.user }],
            stream: true,
          },
        ),
      };
    case 'openai':
      return {
        url: `${base}/chat/completions`,
        init: json(
          { Authorization: `Bearer ${req.apiKey}` },
          {
            model: req.model,
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.user },
            ],
            stream: true,
            stream_options: { include_usage: true },
          },
        ),
      };
  }
}

export class LlmError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function callLlm(req: LlmRequest): Promise<LlmResult> {
  const { url, init } = buildFetch(req);
  const t0 = performance.now();
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new LlmError(res.status, `HTTP ${res.status}: ${body.slice(0, 400)}`);
  }
  let text = '';
  let firstMs = 0;
  let inTokens: number | null = null;
  let outTokens: number | null = null;
  let finish: string | null = null;
  const add = (piece: unknown) => {
    if (typeof piece !== 'string' || !piece) return;
    if (!text) firstMs = Math.round(performance.now() - t0);
    text += piece;
  };

  await readSse(res, (j) => {
    switch (req.provider) {
      case 'gemini': {
        for (const p of j.candidates?.[0]?.content?.parts ?? []) if (!p.thought) add(p.text);
        finish = j.candidates?.[0]?.finishReason ?? finish;
        const u = j.usageMetadata;
        if (u) {
          inTokens = u.promptTokenCount ?? inTokens;
          // Token suy luận (nếu có) bị tính tiền như output.
          outTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
        }
        break;
      }
      case 'anthropic': {
        if (j.type === 'content_block_delta') add(j.delta?.text);
        if (j.type === 'message_start') inTokens = j.message?.usage?.input_tokens ?? inTokens;
        if (j.type === 'message_delta') {
          outTokens = j.usage?.output_tokens ?? outTokens;
          finish = j.delta?.stop_reason ?? finish;
        }
        break;
      }
      case 'openai': {
        add(j.choices?.[0]?.delta?.content);
        finish = j.choices?.[0]?.finish_reason ?? finish;
        if (j.usage) {
          inTokens = j.usage.prompt_tokens ?? inTokens;
          outTokens = j.usage.completion_tokens ?? outTokens;
        }
        break;
      }
    }
  });

  return { text: text.trim(), firstMs, totalMs: Math.round(performance.now() - t0), inTokens, outTokens, finish };
}

export const DEFAULT_SYSTEM = `Bạn dịch phụ đề phim tiếng Trung sang tiếng Việt theo thời gian thực, từng dòng một.

Mỗi lượt bạn nhận: bảng tên riêng (có thể trống), vài dòng ngay trước đó kèm bản dịch đã hiển thị, và DÒNG HIỆN TẠI.

Quy tắc:
- Chỉ trả về bản dịch của DÒNG HIỆN TẠI, trên một dòng. Không giải thích, không ghi chú, không ngoặc kép.
- Phụ đề hay cắt một câu thành nhiều dòng. Nếu dòng hiện tại là phần nối tiếp của dòng trước, dịch sao cho đọc liền với bản dịch trước đó, không lặp lại phần đã dịch.
- Dùng ngữ cảnh để chọn xưng hô tự nhiên của tiếng Việt (ông, bà, anh, cô, tôi, tao, mày...) và giữ nhất quán giữa các dòng.
- Tên người phiên âm Hán-Việt và giữ nhất quán. Ưu tiên bảng tên riêng nếu có.
- Dịch ý của thành ngữ, không dịch từng chữ. Lời thoại ngắn gọn, tự nhiên như người Việt nói.
- Chữ do OCR đọc, có thể sai một hai ký tự. Hãy đoán chữ đúng theo ngữ cảnh.
- Bỏ qua watermark và chữ không thuộc lời thoại (ví dụ tên kênh, "抖音原创"). Nếu cả dòng chỉ là những thứ đó, trả về đúng một dấu gạch ngang: -`;

export type ContextLine = { zh: string; vi: string };

export function buildUserMessage(glossary: string, context: ContextLine[], current: string): string {
  const parts: string[] = [];
  parts.push(`BẢNG TÊN RIÊNG:\n${glossary.trim() || '(trống)'}`);
  parts.push(
    `CÁC DÒNG TRƯỚC:\n${context.length ? context.map((c) => `${c.zh} => ${c.vi}`).join('\n') : '(chưa có)'}`,
  );
  parts.push(`DÒNG HIỆN TẠI:\n${current}`);
  return parts.join('\n\n');
}

/** Model tự dừng bình thường hay bị cắt (hết token, bộ lọc nội dung, luồng đứt)? */
export function isNormalFinish(finish: string | null): boolean {
  return finish !== null && ['STOP', 'end_turn', 'stop_sequence', 'stop'].includes(finish);
}

/** Đầu ra không dùng được để hiển thị: rỗng, còn sót chữ Hán, hoặc lẫn thẻ kiểu <tool_call>. */
export function badOutput(text: string): string | null {
  if (!text.trim()) return 'rỗng';
  if (/[\u3400-\u9fff]/.test(text)) return 'còn chữ Hán';
  if (/<\/?[a-z_]+>?/i.test(text)) return 'lẫn thẻ';
  return null;
}

export const BATCH_SYSTEM = `Bạn dịch phụ đề phim tiếng Trung sang tiếng Việt. Bạn nhận toàn bộ các dòng phụ đề của một đoạn phim, đã đánh số, theo đúng thứ tự xuất hiện.

Cách trả lời:
- Trả về đúng số dòng đã nhận, mỗi dòng theo dạng "số. bản dịch", giữ nguyên số thứ tự. Không thêm dòng nào khác, không giải thích.
- Phụ đề hay cắt một câu thành nhiều dòng. Hãy đọc cả đoạn để hiểu câu, rồi chia bản dịch về đúng từng dòng sao cho đọc liền mạch khi các dòng hiện lần lượt.
- Đọc hết cả đoạn trước khi dịch để chọn xưng hô tự nhiên của tiếng Việt (ông, bà, anh, cô, tôi, tao, mày...) và giữ nhất quán cho từng nhân vật.
- Tên người phiên âm Hán-Việt, chức danh dịch một cách duy nhất, giữ nhất quán trong cả đoạn. Ưu tiên bảng tên riêng nếu có.
- Dịch ý của thành ngữ, không dịch từng chữ. Lời thoại ngắn gọn, tự nhiên như người Việt nói.
- Chữ do OCR đọc, có thể sai một hai ký tự, và một dòng có thể bị đọc lặp hai lần hơi khác nhau. Dòng lặp thì dịch giống hệt dòng trước nó.
- Bỏ watermark và chữ không thuộc lời thoại (tên kênh, tên tài khoản có ký hiệu @, lời cảnh báo nội dung, quảng cáo). Nếu dòng còn lời thoại thì chỉ dịch lời thoại. Nếu cả dòng chỉ là những thứ đó, trả về "số. -".
- Chỉ viết tiếng Việt. Không để sót chữ Hán hay từ tiếng Anh.`;

export function buildBatchMessage(glossary: string, previous: ContextLine[], lines: string[], firstNumber: number): string {
  const parts: string[] = [];
  parts.push(`BẢNG TÊN RIÊNG:\n${glossary.trim() || '(trống)'}`);
  if (previous.length) parts.push(`CÁC DÒNG NGAY TRƯỚC ĐOẠN NÀY (đã dịch, chỉ để tham khảo, không dịch lại):\n${previous.map((c) => `${c.zh} => ${c.vi}`).join('\n')}`);
  parts.push(`CÁC DÒNG CẦN DỊCH:\n${lines.map((l, i) => `${firstNumber + i}. ${l}`).join('\n')}`);
  return parts.join('\n\n');
}

/** Tách câu trả lời dạng "số. bản dịch" thành bảng số -> bản dịch. */
export function parseBatch(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const raw of text.split('\n')) {
    const m = /^\s*(\d+)\s*[.):\-]\s*(.*)$/.exec(raw);
    if (m) out.set(Number(m[1]), m[2]!.trim());
  }
  return out;
}
