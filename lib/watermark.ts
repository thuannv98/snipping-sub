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
  private threshold: number;

  constructor(threshold = 3) {
    this.threshold = threshold;
  }

  static key(text: string): string {
    return text.replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 4);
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
    return { kept: keyed.filter((k) => !this.flagged.has(k.key)).map((k) => k.it), learned };
  }

  get known(): string[] {
    return [...this.flagged];
  }
}
