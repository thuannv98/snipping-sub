// Cloud OCR, an experiment (exp/cloud-ocr): instead of reading each snapped frame on the machine, the offscreen document
// stacks a batch of subtitle crops into one image and the service worker asks the translation provider to read every strip. Meant for
// machines whose local OCR is slow. Uses the provider, key and model of the translation settings (Gemini, Anthropic or
// an OpenAI-compatible API); a model that cannot read images is caught by the check the popup runs when the option is
// turned on (CLOUD_CHECK_TEXT).
//
//   offscreen -> SW   chrome.runtime.sendMessage(CloudOcrMsg)   reply: CloudOcrReply
//
// Only the crop of the subtitle region is sent, never the whole frame.

/** `chrome.storage.local`: true when the user turned cloud OCR on (popup, advanced settings). */
export const CLOUD_OCR_ITEM = 'cloudOcr.v1';

/** Crops per request: one image of up to this many strips. */
export const CLOUD_BATCH = 24;
/** Requests in flight at once. */
export const CLOUD_PARALLEL = 3;
/** A partial batch is sent once its oldest crop has waited this long (ms), so the lines keep coming at a slow rate. */
export const CLOUD_WAIT_MS = 1500;
/**
 * Tries per batch before its frames are read on the machine instead. Short waits between them (CLOUD_RETRY_MAX_MS):
 * the local engine is ready, so a refused batch costs less read locally than waited for.
 */
export const CLOUD_TRIES = 3;
export const CLOUD_RETRY_MAX_MS = 8000;
/** Batches refused in a row after which the rest of the scan is read on the machine. */
export const CLOUD_GIVE_UP_IN_A_ROW = 3;
/** Height in pixels of the bar drawn between two strips. */
export const STRIP_GAP = 8;
/** Width in pixels of the numbered box at the left of each strip. */
export const LABEL_W = 44;

export const CLOUD_OCR_SYSTEM = `You read burned-in subtitles from video frames. You receive one image made of horizontal strips stacked top to bottom, separated by solid magenta bars. Each strip is the subtitle area of one video frame, in playback order, with its number in a black box at its left edge.

For each strip, write the subtitle text exactly as it appears, in its original language and script (usually Simplified Chinese), as one line, keeping its punctuation. Do not translate, correct or complete it.
Leave out anything that is not the subtitle: watermarks, channel or user names, logos, on-screen captions of signs or scenery, and the numbers in the black boxes.
If a strip shows no subtitle, or only part of one that you cannot read, use an empty string.

Reply with a JSON array of exactly N strings, one per strip, strip 1 first.`;

export type CloudOcrMsg = {
  to: 'bg';
  type: 'cloud-ocr';
  /** JPEG of the stacked strips, base64 without the data URL prefix. */
  image: string;
  /** Strips in the image. */
  count: number;
};

export type CloudOcrReply =
  | { ok: true; texts: string[]; inTokens?: number; outTokens?: number; ms: number }
  | { ok: false; error: string; status?: number; retryAfterMs?: number };

export function isCloudOcrMsg(m: unknown): m is CloudOcrMsg {
  const x = m as Partial<CloudOcrMsg> | null;
  return (
    !!x &&
    x.to === 'bg' &&
    x.type === 'cloud-ocr' &&
    typeof x.image === 'string' &&
    typeof x.count === 'number' &&
    Number.isInteger(x.count) &&
    x.count > 0 &&
    x.count <= 100
  );
}

/**
 * The texts of a reply, one per strip. A reply that is not a JSON array of strings, or of another length, is an error:
 * the strips cannot be matched to frames then.
 */
export function parseCloudOcrReply(text: string, count: number): string[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error('reply is not a JSON array');
  const arr: unknown = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error('reply is not a JSON array');
  if (arr.length !== count) throw new Error(`reply has ${arr.length} strips, expected ${count}`);
  return arr.map((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''));
}

function retryAfterMs(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : undefined;
}

export type CloudProvider = 'gemini' | 'anthropic' | 'openai';

export interface CloudOcrTarget {
  provider: CloudProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** The request for one stacked image, in the API style of `target.provider`. Not streamed. */
export function buildCloudOcrRequest(
  target: CloudOcrTarget,
  image: string,
  count: number,
): { url: string; init: RequestInit } {
  const base = target.baseUrl.replace(/\/+$/, '');
  const ask = `N = ${count}. Read the ${count} strips.`;
  const post = (headers: Record<string, string>, body: unknown): RequestInit => ({
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  switch (target.provider) {
    case 'gemini':
      return {
        url: `${base}/models/${encodeURIComponent(target.model)}:generateContent`,
        init: post(
          { 'x-goog-api-key': target.apiKey },
          {
            systemInstruction: { parts: [{ text: CLOUD_OCR_SYSTEM }] },
            contents: [
              { role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: image } }, { text: ask }] },
            ],
            generationConfig: { temperature: 0, maxOutputTokens: 4096, responseMimeType: 'application/json' },
          },
        ),
      };
    case 'anthropic':
      return {
        url: `${base}/messages`,
        init: post(
          {
            'x-api-key': target.apiKey,
            'anthropic-version': '2023-06-01',
            // Same as the translation calls (lib/llm.ts): the key is the user's own, on their machine.
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          {
            model: target.model,
            max_tokens: 4096,
            temperature: 0,
            system: CLOUD_OCR_SYSTEM,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
                  { type: 'text', text: ask },
                ],
              },
            ],
          },
        ),
      };
    case 'openai':
      // No temperature or token limit: some OpenAI-compatible models (reasoning ones) refuse any but their defaults.
      return {
        url: `${base}/chat/completions`,
        init: post(
          { Authorization: `Bearer ${target.apiKey}` },
          {
            model: target.model,
            messages: [
              { role: 'system', content: CLOUD_OCR_SYSTEM },
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } },
                  { type: 'text', text: ask },
                ],
              },
            ],
          },
        ),
      };
  }
}

/** The reply text and token counts of a successful call, in any of the three API styles. */
function readReply(j: any): { text: string; inTokens?: number; outTokens?: number } {
  if (Array.isArray(j?.candidates)) {
    const parts: { text?: string; thought?: boolean }[] = j.candidates[0]?.content?.parts ?? [];
    const u = j.usageMetadata;
    return {
      text: parts
        .filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join(''),
      inTokens: u?.promptTokenCount,
      outTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) || undefined,
    };
  }
  if (Array.isArray(j?.content)) {
    const blocks: { type?: string; text?: string }[] = j.content;
    return {
      text: blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join(''),
      inTokens: j.usage?.input_tokens,
      outTokens: j.usage?.output_tokens,
    };
  }
  const c = j?.choices?.[0]?.message?.content;
  const text =
    typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? '').join('') : '';
  return { text, inTokens: j?.usage?.prompt_tokens, outTokens: j?.usage?.completion_tokens };
}

/** The provider's error type and message, key masked, from any of the three error envelopes. */
function errorDetail(j: any, apiKey: string): string {
  const e = j?.error;
  const parts = [e?.status ?? e?.type ?? e?.code, e?.message].filter(
    (x) => typeof x === 'string' || typeof x === 'number',
  );
  return parts.join(': ').replaceAll(apiKey, '***').slice(0, 200);
}

/** One call for one stacked image. Never throws: errors come back as `{ ok: false }`. */
export async function fetchCloudOcr(
  target: CloudOcrTarget,
  image: string,
  count: number,
  fetchFn: typeof fetch = fetch,
  now: () => number = () => performance.now(),
): Promise<CloudOcrReply> {
  const t0 = now();
  const { url, init } = buildCloudOcrRequest(target, image, count);
  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = errorDetail(await res.json(), target.apiKey);
    } catch {
      // no JSON body
    }
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      retryAfterMs: retryAfterMs(res.headers.get('retry-after')),
    };
  }
  try {
    const r = readReply(await res.json());
    return {
      ok: true,
      texts: parseCloudOcrReply(r.text, count),
      inTokens: r.inTokens,
      outTokens: r.outTokens,
      ms: Math.round(now() - t0),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The check run when the user turns cloud OCR on: one strip with a known line, read by the translation model. The
 * digits decide (a machine without a Chinese font draws only them); the Chinese part shows how the model reads it.
 */
export const CLOUD_CHECK_TEXT = '我们今天一起去看电影 2468';
export const CLOUD_CHECK_DIGITS = '2468';

/** The check strip as a JPEG, base64 without the prefix: white text with a dark outline, like a burned-in subtitle. */
export async function cloudCheckImage(): Promise<string> {
  const c = new OffscreenCanvas(720, 80);
  const g = c.getContext('2d')!;
  g.fillStyle = '#2d3340';
  g.fillRect(0, 0, c.width, c.height);
  g.font = 'bold 36px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineWidth = 5;
  g.strokeStyle = '#000';
  g.fillStyle = '#fff';
  g.strokeText(CLOUD_CHECK_TEXT, c.width / 2, c.height / 2);
  g.fillText(CLOUD_CHECK_TEXT, c.width / 2, c.height / 2);
  const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Whether a check reply shows the model read the image. */
export function cloudCheckPassed(reply: CloudOcrReply): boolean {
  return reply.ok && (reply.texts[0] ?? '').replace(/\s+/g, '').includes(CLOUD_CHECK_DIGITS);
}
