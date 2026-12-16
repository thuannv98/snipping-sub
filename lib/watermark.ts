import { similarity } from './similarity';

/** A segment at least this similar to the full text of a known watermark is an OCR variant of it. */
export const WATERMARK_SIMILARITY = 0.6;
/**
 * `isWatermark` only trusts keys seen next to at least this many different segments. The flagging threshold of
 * `filter` (3) also catches a subtitle line that OCR splits into two pieces and misreads a little differently in each
 * frame; a real watermark sits next to every line of the episode.
 */
export const STRONG_WATERMARK_NEIGHBOURS = 10;

/**
 * Detects watermarks: a text segment that keeps reappearing next to many different subtitle lines.
 *
 * Each segment is keyed by its first 4 characters (after removing punctuation and whitespace), because OCR
 * often reads a scrolling watermark as several variants ("抖音原创：云", "抖音原创：云梦说").
 * A segment counts as a watermark once it has appeared next to at least `threshold` different segments.
 * Real subtitle lines are not caught: they only ever appear next to the watermark, which is a single key.
 */
export class WatermarkFilter {
  private neighbours = new Map<string, Set<string>>();
  private flagged = new Set<string>();
  /** For flagged keys: the different segments seen next to them since, to tell a real watermark from a split line. */
  private seenWith = new Map<string, Set<string>>();
  /** Longest full text (punctuation removed) seen for each flagged key, to recognise variants after the scan. */
  private forms = new Map<string, string>();
  private threshold: number;

  constructor(threshold = 3) {
    this.threshold = threshold;
  }

  static strip(text: string): string {
    return text.replace(/[\s\p{P}\p{S}]/gu, '');
  }

  static key(text: string): string {
    return WatermarkFilter.strip(text).slice(0, 4);
  }

  /** Returns the segments left after dropping watermarks, and the keys flagged by this call. */
  filter<T extends { text: string }>(items: T[]): { kept: T[]; learned: string[] } {
    const keyed = items.map((it) => ({ it, key: WatermarkFilter.key(it.text) })).filter((k) => k.key.length > 0);
    const live = keyed.filter((k) => !this.flagged.has(k.key));
    const learned: string[] = [];
    for (const a of live) {
      let set = this.neighbours.get(a.key);
      if (!set) this.neighbours.set(a.key, (set = new Set()));
      for (const b of live) if (b !== a && b.key !== a.key) set.add(b.key);
      if (set.size >= this.threshold) {
        this.flagged.add(a.key);
        learned.push(a.key);
      }
    }
    for (const k of keyed) {
      if (!this.flagged.has(k.key)) continue;
      this.remember(k.key, k.it.text);
      let seen = this.seenWith.get(k.key);
      if (!seen) this.seenWith.set(k.key, (seen = new Set()));
      for (const b of keyed) if (b.key !== k.key && !this.flagged.has(b.key)) seen.add(b.key);
    }
    return { kept: keyed.filter((k) => !this.flagged.has(k.key)).map((k) => k.it), learned };
  }

  private remember(key: string, text: string): void {
    const full = WatermarkFilter.strip(text);
    if (full.length > (this.forms.get(key)?.length ?? 0)) this.forms.set(key, full);
  }

  /**
   * Whether a segment is a known watermark, judged with everything learned so far and only for watermarks seen next to
   * at least `STRONG_WATERMARK_NEIGHBOURS` different segments. Looser than `filter`, for use on
   * the whole scan once it is done: it also catches OCR variants with a different first character (八推荐 for 人推荐)
   * and fragments (云梦说), which `filter` lets through because their key differs.
   *
   * A segment counts when its key is flagged, when it is close to the full text of a watermark, when it is a piece of
   * one (two characters or more), or when it is a watermark with at most two stray characters around it. A subtitle
   * line that OCR read as one segment together with the watermark is longer than that, so it is kept: better to send
   * the watermark to the translator, which is told to drop it, than to lose the line.
   */
  isWatermark(text: string): boolean {
    const full = WatermarkFilter.strip(text);
    if (!full) return false;
    const own = full.slice(0, 4);
    // Starts like a watermark but runs on well past it: a subtitle line read as one segment with it. Keep it.
    if (this.isStrong(own) && full.length <= (this.forms.get(own)?.length ?? own.length) + 2) return true;
    for (const [key, form] of this.forms) {
      if (!this.isStrong(key)) continue;
      if (similarity(full, form) >= WATERMARK_SIMILARITY) return true;
      if (full.length >= 2 && form.includes(full)) return true;
      if (key.length >= 2 && full.length <= key.length + 2 && full.includes(key)) return true;
    }
    return false;
  }

  private isStrong(key: string): boolean {
    if (!this.flagged.has(key)) return false;
    const seen = new Set([...(this.neighbours.get(key) ?? []), ...(this.seenWith.get(key) ?? [])]);
    return seen.size >= STRONG_WATERMARK_NEIGHBOURS;
  }

  get known(): string[] {
    return [...this.flagged];
  }
}
