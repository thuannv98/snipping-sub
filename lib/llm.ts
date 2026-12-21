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
  /** Longest wait for the first piece of reply text, from the request. Default FIRST_BYTE_TIMEOUT_MS. */
  firstByteTimeoutMs?: number;
  /** Once text has arrived, the longest silence between two pieces of the reply body. Default IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number;
};

/**
 * A provider that answers nothing for this long has stalled. Generous, since reasoning models may think for a while
 * before the first piece of text (Gemini sends nothing while it thinks).
 */
export const FIRST_BYTE_TIMEOUT_MS = 120_000;
/** Once reply text streams, this long without a new piece means the stream has stalled. */
export const IDLE_TIMEOUT_MS = 30_000;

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
  /** With `broken`: the stream did not break but went silent for `idleTimeoutMs` after some text. */
  stalled?: boolean;
};

/**
 * The provider sent no text within `firstByteTimeoutMs` (pieces of the body without text, such as keep-alive comments,
 * do not count). Not an LlmError: callers treat it like a network error, a temporary failure worth retrying.
 */
export class LlmTimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`No reply from the provider in ${Math.round(ms / 1000)} s`);
    this.name = 'LlmTimeoutError';
  }
}

/** Rejects once `signal` aborts, with its reason. Never resolves. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/**
 * Reads an SSE stream and calls onData with the JSON payload of each `data:` line, and onChunk on every piece of the
 * body once its lines were handled. Rejects when `signal` aborts, even if the stream itself never moves again, and
 * with whatever onData throws (the stream is cancelled).
 */
async function readSse(
  res: Response,
  onData: (json: any) => void,
  onChunk: () => void,
  signal: AbortSignal,
): Promise<void> {
  const reader = res.body!.getReader();
  const stop = aborted(signal);
  stop.catch(() => {});
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await Promise.race([reader.read(), stop]);
    } catch (e) {
      reader.cancel().catch(() => {});
      throw e;
    }
    const { done, value } = chunk;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let json: unknown;
      try {
        json = JSON.parse(payload);
      } catch {
        continue; // Not a JSON line: skip it.
      }
      try {
        onData(json);
      } catch (e) {
        reader.cancel().catch(() => {});
        throw e;
      }
    }
    onChunk();
  }
}

function buildFetch(req: LlmRequest): { url: string; init: RequestInit } {
  const base = req.baseUrl.replace(/\/+$/, '');
  const json = (headers: Record<string, string>, body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...(body as object), ...(req.extra ?? {}) }),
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

/**
 * An error event inside a stream that had answered 200, as an LlmError with an HTTP-like status so the callers' retry
 * rules apply: Anthropic `{"type":"error","error":{"type":"overloaded_error",...}}`, OpenAI-style `{"error":{...}}`,
 * Gemini `{"error":{"code":503,"status":"UNAVAILABLE",...}}`. Overloaded is 529, a numeric 429 or 5xx code is kept,
 * anything else is 500. Null when the event is not an error. The message holds only the provider's error type and
 * text, with the key masked; never the request or its headers.
 */
export function streamError(j: any, apiKey: string): LlmError | null {
  if (!j || typeof j !== 'object') return null;
  const err = j.type === 'error' ? (j.error ?? {}) : j.error;
  if (!err) return null;
  const type = typeof err === 'object' ? String(err.type ?? err.status ?? '') : '';
  const text = typeof err === 'object' ? String(err.message ?? '') : String(err);
  const code = typeof err === 'object' ? Number(err.code) : NaN;
  const status = /overloaded/i.test(type) ? 529 : code === 429 || (code >= 500 && code <= 599) ? code : 500;
  const detail = [type, text].filter(Boolean).join(': ');
  const safe = apiKey ? detail.split(apiKey).join('[key]') : detail;
  return new LlmError(status, `HTTP ${status} (error event in the stream): ${safe.slice(0, 400)}`);
}

/**
 * One streaming call. Rejects with the caller's abort reason when `req.signal` aborts, with LlmError when the provider
 * answers an HTTP error or sends an error event in the stream (see streamError), and with LlmTimeoutError when no text arrived before a timeout. A stream that breaks or
 * stalls after some text resolves with that text and `broken` set.
 */
export async function callLlm(req: LlmRequest): Promise<LlmResult> {
  const { url, init } = buildFetch(req);
  const firstByteMs = req.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS;
  const idleMs = req.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  // One controller for the fetch and the body: aborted by the caller's signal or by a timeout.
  const ac = new AbortController();
  const onCallerAbort = () => ac.abort(req.signal!.reason);
  if (req.signal?.aborted) onCallerAbort();
  else req.signal?.addEventListener('abort', onCallerAbort, { once: true });
  let timedOutAfter = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOutAfter = ms;
      ac.abort(new LlmTimeoutError(ms));
    }, ms);
  };
  /** The caller's abort wins over a timeout that fired at about the same time. */
  const rethrow = (e: unknown): never => {
    if (req.signal?.aborted) throw req.signal.reason;
    if (timedOutAfter) throw new LlmTimeoutError(timedOutAfter);
    throw e;
  };
  arm(firstByteMs);
  // One abort promise for the whole call, with a handler, so an abort after the race it served is never unhandled.
  const stop = aborted(ac.signal);
  stop.catch(() => {});
  try {
    const t0 = performance.now();
    let res: Response;
    try {
      res = await Promise.race([fetch(url, { ...init, redirect: 'error', signal: ac.signal }), stop]);
    } catch (e) {
      return rethrow(e);
    }
    if (!res.ok) {
      let body = '';
      try {
        body = await Promise.race([res.text(), stop]);
      } catch {
        if (req.signal?.aborted) throw req.signal.reason;
      }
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
    const reading = readSse(
      res,
      (j) => {
        const err = streamError(j, req.apiKey);
        if (err) throw err;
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
      },
      // Only text counts as progress: an empty role chunk or a keep-alive comment leaves the first-byte limit running
      // (reasoning models may think for minutes behind them); once text flows, each piece restarts the idle limit.
      () => {
        if (text) arm(idleMs);
      },
      ac.signal,
    );
    let stalled = false;
    try {
      await reading;
    } catch (e) {
      // Aborting is the caller's doing and must still reject. A timeout with no text yet is a failed call. Any other
      // read error, or a timeout once text arrived, is a stream cut midway: return what arrived, so the lines already
      // streamed are not lost.
      if (req.signal?.aborted) throw req.signal.reason;
      // An error event from the provider fails the whole call, so the retry rules apply as for an HTTP error.
      if (e instanceof LlmError) throw e;
      if (timedOutAfter && !text.trim()) throw new LlmTimeoutError(timedOutAfter);
      broken = true;
      stalled = timedOutAfter > 0;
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
    if (stalled) result.stalled = true;
    return result;
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onCallerAbort);
  }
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

/**
 * Finish reasons that mean the reply was cut off: a token or context limit, a filter, a refusal, or a stop that is
 * not the end of the answer. Gemini: every documented value but STOP. Anthropic: max_tokens, refusal, pause_turn,
 * model_context_window_exceeded. OpenAI: length, content_filter. OpenAI-compatible servers: model_length and error
 * (Mistral), abort (vLLM).
 */
const CUT_FINISHES = new Set([
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'OTHER',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
  'IMAGE_SAFETY',
  'FINISH_REASON_UNSPECIFIED',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
  'max_tokens',
  'refusal',
  'pause_turn',
  'model_context_window_exceeded',
  'length',
  'content_filter',
  'model_length',
  'error',
  'abort',
]);

/** Was the reply cut off by a known cut-off reason? Unknown reasons are a normal end. */
export function isCutFinish(finish: string | null): boolean {
  return finish !== null && CUT_FINISHES.has(finish);
}

/**
 * Did the model say it stopped normally? Any reason but a known cut-off counts (OpenAI-compatible servers name a
 * normal end eos_token, eos and the like). No reason at all is not a normal end.
 */
export function isNormalFinish(finish: string | null): boolean {
  return finish !== null && !isCutFinish(finish);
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
- Drop watermarks and text that is not dialogue (channel names, account names with @, content warnings, ads). If a line still has dialogue, translate only the dialogue. If a line has nothing else, return "number. -", except when that line is an advertisement or sponsor message: then return "number. [QC]".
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

/**
 * Splits a reply of "number. translation" lines (LF, CRLF or CR endings) into a map of number to translation.
 *
 * With `expected` (the numbers the call asked for):
 * - a numbered line whose number is expected and not yet read starts a new entry, in any order, so a reply in
 *   reverse or shuffled order still lands on the right lines;
 * - a number already read starts over (the last answer wins) only if it is written in the reply's list style (the
 *   separator of its first entry, "9." or "9)") and is not lower than the entry before it, or is the first expected
 *   number (the model restating the whole list). A duplicate never shows both versions on screen;
 * - any other non-blank line continues the entry before it, so a translation wrapped over two lines stays whole and a
 *   continuation such as "3:00 chiều" or "4. giờ sáng" after line 5 never overwrites line 3 or 4.
 * A blank line ends the entry, so a note after the answer is not glued to the last line. Lines before the first entry
 * are ignored. Without `expected` (the bench page), every numbered line is an entry, the last of duplicates wins, and
 * lines without a number are ignored.
 *
 * The map's keys are in the order the reply wrote them (a restated line moves to its new place), so the last key is
 * the entry the reply ended on.
 */
export function parseBatch(text: string, expected?: Iterable<number>): Map<number, string> {
  const out = new Map<number, string>();
  const want = expected ? new Set(expected) : null;
  const first = want && want.size ? Math.min(...want) : NaN;
  /** The entry that unnumbered lines continue, or null after a blank line. */
  let open: number | null = null;
  /** The entry started last (kept across blank lines), and the separator of the reply's first entry. */
  let prev = -Infinity;
  let listSep: string | null = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const m = /^\s*(\d+)\s*([.):-])\s*(.*)$/.exec(raw);
    if (!want) {
      if (m) out.set(Number(m[1]), m[3]!.trim());
      continue;
    }
    const n = m ? Number(m[1]) : NaN;
    const fresh = m !== null && want.has(n) && !out.has(n);
    // Only "." and ")" are list styles: "3:00" and "3 - 2" read as text even in a reply numbered "1:" or "1 -".
    const restated = m !== null && out.has(n) && m[2] === listSep && /[.)]/.test(listSep) && (n >= prev || n === first);
    if (fresh || restated) {
      // Re-inserted so the map's order is the order the reply wrote its entries: its last key is where it ended.
      out.delete(n);
      out.set(n, m[3]!.trim());
      listSep ??= m[2]!;
      open = prev = n;
    } else if (!raw.trim()) open = null;
    else if (open !== null) out.set(open, `${out.get(open)!} ${raw.trim()}`.trim());
  }
  return out;
}
