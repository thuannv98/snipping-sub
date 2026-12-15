/**
 * Nhận ra watermark: một đoạn chữ cứ xuất hiện lại bên cạnh nhiều câu phụ đề khác nhau.
 *
 * Mỗi đoạn chữ được nhận diện bằng 4 ký tự đầu (sau khi bỏ dấu câu và khoảng trắng), vì OCR
 * hay đọc watermark đang trôi thành nhiều biến thể ("抖音原创：云", "抖音原创：云梦说").
 * Một đoạn bị coi là watermark khi nó đã đứng cạnh ít nhất `threshold` đoạn khác nhau.
 * Câu phụ đề thật không bị nhầm: nó chỉ đứng cạnh watermark, tức là một khoá duy nhất.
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

  /** Trả về các đoạn còn lại sau khi bỏ watermark, và danh sách khoá vừa bị đánh dấu. */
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
