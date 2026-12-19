/** Streaming LLM calls for the three supported API styles, with time to first token and total time. */

export type ProviderId = 'gemini' | 'anthropic' | 'openai';

export type Preset = {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  baseUrl: string;
  /** USD per million tokens, checked against the providers' official pricing pages on 18 Dec 2026 (docs/SPEC.md, B-10). Editable on the bench page. */
  priceIn: number;
  priceOut: number;
  /** Pause between two calls (ms). The Gemini free tier limits calls per minute. */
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
    note: 'Has a free tier. Reported limits: about 15 calls/minute, 500 calls/day.',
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
    note: 'Has a free tier. Reported limits: about 15 calls/minute, 500 calls/day.',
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
    label: 'OpenAI or compatible API (enter the model)',
    provider: 'openai',
    model: '',
    baseUrl: 'https://api.openai.com/v1',
    priceIn: 0.1,
    priceOut: 0.5,
    delayMs: 0,
    note: "Enter the provider's exact model id. Works with any API that follows the chat/completions standard.",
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
  /**
   * Ask for a JSON reply. Only Gemini gets a JSON mode (responseMimeType); Anthropic has none, and many
   * OpenAI-compatible servers reject `response_format`, so there the prompt alone asks for JSON.
   */
  json?: boolean;
  /** Extra parameters merged into the request body, e.g. {"reasoning_effort":"low"} for reasoning models. */
  extra?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type LlmResult = {
  text: string;
  /** Time to the first piece of text (ms). */
  firstMs: number;
  totalMs: number;
  inTokens: number | null;
  outTokens: number | null;
  /** Why the model stopped, in each provider's own terms. Used to detect output cut off midway. */
  finish: string | null;
  /**
   * The stream broke after the provider had answered 200 (connection reset, server gone). `text` then holds what
   * arrived before the break and `finish` is usually null, so a caller can keep the lines it got.
   */
  broken?: boolean;
};

/** Reads an SSE stream and calls onData with the JSON payload of each `data:` line. */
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
        // Not a JSON line: skip it.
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
            generationConfig: {
              temperature: 0.3,
              maxOutputTokens: req.maxTokens,
              ...(req.json ? { responseMimeType: 'application/json' } : {}),
            },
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
            // Allows calling straight from the browser. Only fits personal use: the key is on the user's machine.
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
    // Some providers echo the key (or part of it) in their error body. Never let it into the message.
    const safe = req.apiKey ? body.split(req.apiKey).join('[key]') : body;
    throw new LlmError(res.status, `HTTP ${res.status}: ${safe.slice(0, 400)}`);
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

  let broken = false;
  const reading = readSse(res, (j) => {
    switch (req.provider) {
      case 'gemini': {
        for (const p of j.candidates?.[0]?.content?.parts ?? []) if (!p.thought) add(p.text);
        finish = j.candidates?.[0]?.finishReason ?? finish;
        const u = j.usageMetadata;
        if (u) {
          inTokens = u.promptTokenCount ?? inTokens;
          // Reasoning tokens (if any) are billed as output.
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
  try {
    await reading;
  } catch (e) {
    // Aborting is the caller's doing and must still reject. Any other read error is a stream cut midway: return
    // what arrived, so the lines already streamed are not lost.
    if (req.signal?.aborted) throw e;
    broken = true;
  }

  const result: LlmResult = {
    text: text.trim(),
    firstMs,
    totalMs: Math.round(performance.now() - t0),
    inTokens,
    outTokens,
    finish,
  };
  if (broken) result.broken = true;
  return result;
}

/** System prompt for the bench page's line-by-line mode. Not used by the product. */
export const DEFAULT_SYSTEM = `You translate Chinese film and drama subtitles into Vietnamese in real time, one line at a time.

Each turn you receive: a name glossary (may be empty), a few lines just before with the translation already shown, and the CURRENT LINE.

Rules:
- Return only the Vietnamese translation of the CURRENT LINE, on one line. No explanations, no notes, no quotation marks.
- Subtitles often split one sentence over several lines. If the current line continues the previous one, translate it so it reads on from the previous translation, without repeating what was already translated.
- Use the context to choose natural Vietnamese forms of address (ông, bà, anh, cô, tôi, tao, mày...) and keep them consistent across lines.
- Render personal names in their Sino-Vietnamese (Hán-Việt) reading and keep them consistent. Follow the name glossary if there is one.
- Translate idioms by meaning, not word by word. Keep dialogue short and natural, the way Vietnamese people speak.
- Write in Vietnamese word order, not Chinese word order: describing words come after the noun they describe, and each line should sound like something a Vietnamese speaker would say. Do not carry the Chinese over word for word as Sino-Vietnamese (Hán-Việt) words. Prefer everyday Vietnamese words, and keep a Hán-Việt term only when it is the established term of the genre that Vietnamese viewers already know, or when no everyday word fits.
- The text was read by OCR and may have one or two characters wrong. Work out the right characters from the context.
- Ignore watermarks and text that is not dialogue (channel names, "抖音原创" and the like). If the whole line is only that, return a single hyphen: -`;

export type ContextLine = { zh: string; vi: string };

/** User message for the bench page's line-by-line mode. */
export function buildUserMessage(glossary: string, context: ContextLine[], current: string): string {
  const parts: string[] = [];
  parts.push(`NAME GLOSSARY:\n${glossary.trim() || '(empty)'}`);
  parts.push(`PREVIOUS LINES:\n${context.length ? context.map((c) => `${c.zh} => ${c.vi}`).join('\n') : '(none)'}`);
  parts.push(`CURRENT LINE:\n${current}`);
  return parts.join('\n\n');
}

/** Did the model stop normally, or was it cut off (token limit, content filter, broken stream)? */
export function isNormalFinish(finish: string | null): boolean {
  return finish !== null && ['STOP', 'end_turn', 'stop_sequence', 'stop'].includes(finish);
}

/** Why a translation cannot be shown, or null if it can. */
export type BadOutputReason = 'empty' | 'han-chars' | 'markup' | 'english';

/**
 * English function words that mark a line as English. Words that are also everyday Vietnamese written without marks
 * (do, an, in, no, me, say, can, con, a...) are left out, so a short unaccented Vietnamese line is not caught.
 */
const ENGLISH_WORDS = new Set(
  (
    'the and later you your yours is are was were am be been of to what who why how where when which this that these ' +
    "those it it's its i i'm i'll my we we're our they they're their them he he's his him she she's her will " +
    "would should could not don't doesn't didn't won't can't isn't aren't have has had with for from at by please " +
    "yes there here just then now let's about into because"
  ).split(' '),
);

/** Any Latin letter with a mark: Vietnamese text almost always has some. */
const MARKED_LETTER = /[À-ỹ]/i;

/**
 * Output unfit for display: empty, Chinese characters left over, markup such as <tool_call>, or English (two words
 * or more, no marked letter at all, and at least one English function word).
 */
export function badOutput(text: string): BadOutputReason | null {
  if (!text.trim()) return 'empty';
  if (/[㐀-鿿]/.test(text)) return 'han-chars';
  if (/<\/?[a-z_]+>?/i.test(text)) return 'markup';
  if (isEnglish(text)) return 'english';
  return null;
}

function isEnglish(text: string): boolean {
  if (MARKED_LETTER.test(text)) return false;
  const words = text.toLowerCase().match(/[a-z]+(?:['’][a-z]+)*/g) ?? [];
  return words.length >= 2 && words.some((w) => ENGLISH_WORDS.has(w.replace('’', "'")));
}

// The prompts below must stay free of examples taken from a specific film.
export const BATCH_SYSTEM = `You translate Chinese film and drama subtitles into Vietnamese. You receive the subtitle lines of a stretch of video, numbered, in the order they appear on screen.

How to answer:
- Return exactly one line for each numbered line you received, in the form "number. translation", keeping the same number. Add no other lines and no explanations.
- Lines that start with ">" are context only. They come from just before or around the numbered lines, sometimes followed by "=>" and their existing translation. Use them to understand the scene, but never translate them or return them.
- Subtitles often split one sentence over several lines. Read the whole passage to understand each sentence, then spread the translation over the same lines so it reads smoothly as the lines appear one after another.
- Read everything before you translate, so you can choose natural Vietnamese forms of address (ông, bà, anh, cô, tôi, tao, mày...) and keep them consistent for each character.
- Render personal names in their Sino-Vietnamese (Hán-Việt) reading, translate each title one way only, and keep both consistent throughout. Follow the name glossary if there is one.
- Translate idioms by meaning, not word by word. Keep dialogue short and natural, the way Vietnamese people speak.
- Write in Vietnamese word order, not Chinese word order: describing words come after the noun they describe, and each line should sound like something a Vietnamese speaker would say. Do not carry the Chinese over word for word as Sino-Vietnamese (Hán-Việt) words. Prefer everyday Vietnamese words, and keep a Hán-Việt term only when it is the established term of the genre that Vietnamese viewers already know, or when no everyday word fits.
- The text was read from the video by OCR. Characters may be misread, and the same line may appear twice with small differences. Translate a repeated line exactly like the line before it.
- Subtitles sometimes replace a sensitive word with a homophone, a look-alike character, pinyin or a symbol to get past censorship. When a character makes no sense taken literally, work out which word it stands for, and translate the meaning that fits the context rather than the literal character.
- Drop watermarks and text that is not dialogue (channel names, account names with @, content warnings, ads). If a line still has dialogue, translate only the dialogue. If a line has nothing else, return "number. -".
- Write only Vietnamese. Leave no Chinese characters and no English words.`;

function contextLine(c: ContextLine): string {
  return c.vi ? `> ${c.zh} => ${c.vi}` : `> ${c.zh}`;
}

/**
 * User message for one batch: the lines numbered from `firstNumber`, after the `previous` lines as context.
 * Only subtitle text goes in, never timestamps.
 */
export function buildBatchMessage(
  glossary: string,
  previous: ContextLine[],
  lines: string[],
  firstNumber: number,
): string {
  const parts: string[] = [];
  if (glossary.trim()) parts.push(`NAME GLOSSARY:\n${glossary.trim()}`);
  if (previous.length)
    parts.push(
      `CONTEXT (the lines just before this passage, already translated; do not translate them again):\n${previous.map(contextLine).join('\n')}`,
    );
  parts.push(`LINES TO TRANSLATE:\n${lines.map((l, i) => `${firstNumber + i}. ${l}`).join('\n')}`);
  return parts.join('\n\n');
}

/** One line of a repair excerpt: numbered lines are to be translated, the rest are context. */
export type RepairLine = { number?: number; zh: string; vi?: string };

/**
 * User message for the repair round: short excerpts in on-screen order, each holding one or more lines to
 * translate again among their neighbours as context.
 */
export function buildRepairMessage(excerpts: RepairLine[][]): string {
  const blocks = excerpts.map((ex) =>
    ex
      .map((l) => (l.number !== undefined ? `${l.number}. ${l.zh}` : contextLine({ zh: l.zh, vi: l.vi ?? '' })))
      .join('\n'),
  );
  return `Some lines need translating again. Each block below is a short excerpt in on-screen order; blocks are separated by "---". Translate only the numbered lines.\n\n${blocks.join('\n---\n')}`;
}

/** Splits a reply of "number. translation" lines (LF, CRLF or CR endings) into a map of number to translation. */
export function parseBatch(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const m = /^\s*(\d+)\s*[.):-]\s*(.*)$/.exec(raw);
    if (m) out.set(Number(m[1]), m[2]!.trim());
  }
  return out;
}
