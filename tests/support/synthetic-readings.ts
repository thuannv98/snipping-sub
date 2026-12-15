/**
 * Deterministic generator of raw OCR readings, built from the captions of a real scan in `fixtures/`.
 *
 * The fixtures only keep merged captions, not the per-frame readings that produced them. To exercise the merging and
 * band logic on realistic input, this replays each caption as a stream of frames with the kinds of noise seen in M0
 * logs: a character misread, a frame read mid-fade (truncated or empty), a line split into two segments, a watermark
 * in another band, scene text, and a stray single character. Same seed, same output.
 */

export interface SyntheticItem {
  text: string;
  /** Vertical centre and height of the segment, as fractions of the OCR image height. */
  cy: number;
  h: number;
}

export interface SyntheticReading {
  vt: number;
  items: SyntheticItem[];
}

export interface SyntheticOptions {
  seed: number;
  /** Seconds of video between two captured frames. */
  step: number;
  /** Add a watermark segment in another band. */
  watermark?: boolean;
}

/** mulberry32: small seeded PRNG, good enough for test data. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Characters OCR tends to swap in, taken from misreads in the fixtures (拦佳她, 慧娘就三了, 槽內). */
const CONFUSABLE = '佳三內元人入己已未末';
const WATERMARKS = ['抖音原创：云梦说', '抖音原创：云梦', '抖音原创：云', '抖音原创'];
const SCENE_TEXT = ['喜', '福', '沈记纸扎'];

export function syntheticReadings(
  captions: { start: number; end: number; text: string }[],
  opts: SyntheticOptions,
): SyntheticReading[] {
  const rand = rng(opts.seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const band = 0.7;
  const out: SyntheticReading[] = [];
  const last = captions.length ? captions[captions.length - 1]!.end + 1 : 0;
  for (let t = 0; t < last; t += opts.step * (0.6 + rand() * 0.8)) {
    const vt = Math.round(t * 1000) / 1000;
    const items: SyntheticItem[] = [];
    const cap = captions.find((c) => c.start <= vt && vt < c.end);
    const h = 0.22 + rand() * 0.04;
    const cy = () => band + (rand() - 0.5) * 0.04;
    if (cap) {
      const r = rand();
      let text = cap.text;
      if (r < 0.02)
        text = ''; // frame read mid-fade, nothing recognised
      else if (r < 0.05 && text.length > 2) text = text.slice(0, text.length - 1 - Math.floor(rand() * 2));
      else if (r < 0.15 && text.length > 1) {
        const i = Math.floor(rand() * text.length);
        text = text.slice(0, i) + pick([...CONFUSABLE]) + text.slice(i + 1);
      }
      if (text && rand() < 0.15 && text.length > 3) {
        const cut = 1 + Math.floor(rand() * (text.length - 1));
        items.push({ text: text.slice(0, cut), cy: cy(), h }, { text: ` ${text.slice(cut)} `, cy: cy(), h });
      } else if (text) items.push({ text, cy: cy(), h });
    } else if (rand() < 0.04) {
      items.push({ text: pick([...CONFUSABLE]), cy: cy(), h }); // a stray character between lines
    }
    if (opts.watermark && rand() < 0.35) items.push({ text: pick(WATERMARKS), cy: 0.12, h: 0.15 });
    if (rand() < 0.03) items.push({ text: pick(SCENE_TEXT), cy: 0.35 + rand() * 0.1, h: 0.2 });
    out.push({ vt, items });
  }
  return out;
}
