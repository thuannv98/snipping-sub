// Cloud OCR, an experiment (exp/cloud-ocr): instead of reading each snapped frame on the machine, the offscreen document
// stacks a batch of subtitle crops into one image and the service worker asks Gemini to read every strip. Meant for
// machines whose local OCR is slow. Uses the Gemini key and model of the translation settings.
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

export interface CloudOcrTarget {
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** One Gemini call (not streamed) for one stacked image. Never throws: errors come back as `{ ok: false }`. */
export async function fetchCloudOcr(
  target: CloudOcrTarget,
  image: string,
  count: number,
  fetchFn: typeof fetch = fetch,
  now: () => number = () => performance.now(),
): Promise<CloudOcrReply> {
  const t0 = now();
  const base = target.baseUrl.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetchFn(`${base}/models/${encodeURIComponent(target.model)}:generateContent`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': target.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: CLOUD_OCR_SYSTEM }] },
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/jpeg', data: image } },
              { text: `N = ${count}. Read the ${count} strips.` },
            ],
          },
        ],
        generationConfig: { temperature: 0, maxOutputTokens: 4096, responseMimeType: 'application/json' },
      }),
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) {
    let detail = '';
    try {
      const j = (await res.json()) as { error?: { status?: string; message?: string } };
      detail = [j.error?.status, j.error?.message].filter(Boolean).join(': ').replaceAll(target.apiKey, '***');
    } catch {
      // no JSON body
    }
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`,
      retryAfterMs: retryAfterMs(res.headers.get('retry-after')),
    };
  }
  try {
    const j = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
    };
    const text = (j.candidates?.[0]?.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? '')
      .join('');
    const texts = parseCloudOcrReply(text, count);
    const u = j.usageMetadata;
    return {
      ok: true,
      texts,
      inTokens: u?.promptTokenCount,
      outTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) || undefined,
      ms: Math.round(now() - t0),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
