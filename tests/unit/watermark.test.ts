import { describe, expect, it } from 'vitest';
import { dropLogoFragments, WatermarkFilter } from '../../lib/watermark';

// Readings taken from M0 OCR logs (formerly spike-tests/wm-test.ts).
describe('WatermarkFilter', () => {
  it('learns a watermark after it sits next to 3 different lines, then drops its OCR variants too', () => {
    const f = new WatermarkFilter();
    const runs: [string[], string[], string[]?][] = [
      [
        ['你们凭什么说他是在利用我', '抖音原创：云梦说'],
        ['你们凭什么说他是在利用我', '抖音原创：云梦说'],
      ],
      [['抖音原创：云梦说'], ['抖音原创：云梦说']],
      [
        ['这姑娘也是个可怜人', '抖音原创：云梦说'],
        ['这姑娘也是个可怜人', '抖音原创：云梦说'],
      ],
      [
        ['这姑娘也是个可怜人', '抖音原创：云梦'],
        ['这姑娘也是个可怜人', '抖音原创：云梦'],
      ],
      [['怨业那家伙偏偏', '抖音原创：云'], ['怨业那家伙偏偏'], ['抖音原创']],
      [['最喜欢利用这种人的怨恨', '抖音原创.云罗说'], ['最喜欢利用这种人的怨恨']],
      [['她父亲的冤屈是真的'], ['她父亲的冤屈是真的']],
      [['她父亲的冤屈是真的', '抖音原创：'], ['她父亲的冤屈是真的']],
      [['没事吧'], ['没事吧']],
      [['没事'], ['没事']],
      [['好'], ['好']],
    ];
    for (const [input, kept, learned = []] of runs) {
      const r = f.filter(input.map((text) => ({ text })));
      expect(
        r.kept.map((k) => k.text),
        input.join(' + '),
      ).toEqual(kept);
      expect(r.learned).toEqual(learned);
    }
    expect(f.known).toEqual(['抖音原创']);
  });

  // Segments from the first Douyin run of M1, where a recommendation chip (人推荐>) sat inside the subtitle region.
  const chipLines = ['你未免太自信了', '寻愿为引', '金光护体敕', '倒是有些本事', '怎么不继续了', '罢了我本就无意伤你'];
  const chipLines2 = ['又何必与你争个你死我活', '这数百年来', '我从未伤过任何一个无辜之人', '即便是借用他人的身体'];
  const wmLines = ['想找个人倾诉烦心事都没有', '你可以上Soul灵魂匹配啊', '比你还了解你自己', '找人倾诉烦心事'];
  const wmLines2 = ['即便我从未害过任何人', '也逃不过这样的命运', '既然你非要封印我不可', '不如我们做个交易如何'];

  function learned(lines: { chip: string[]; wm: string[] }): WatermarkFilter {
    const f = new WatermarkFilter();
    for (const line of lines.chip) f.filter([{ text: '人推荐>' }, { text: line }]);
    for (const line of lines.wm) f.filter([{ text: line }, { text: '抖音原创：云梦说' }]);
    return f;
  }

  it('after the scan, also matches OCR variants and fragments of a learned watermark, and keeps dialogue', () => {
    const f = learned({ chip: [...chipLines, ...chipLines2], wm: [...wmLines, ...wmLines2, ...chipLines] });
    expect(f.known).toEqual(['人推荐', '抖音原创']);
    for (const text of [
      '人推荐>',
      '八推荐>',
      '人推荐〉',
      '推荐>',
      '款人推荐>',
      '家临人推荐>',
      '抖意原剑：云梦说',
      '音原创：云梦说',
      '云梦说',
    ])
      expect(f.isWatermark(text), text).toBe(true);
    // The last one is a subtitle line read as one segment with the watermark: kept rather than lost.
    for (const text of [
      '好',
      '可以',
      '不错',
      '怎么了',
      '人推荐>你就必须马上出来',
      '抖音原创：云梦说人推荐>想找个人倾诉烦心事都没有',
    ])
      expect(f.isWatermark(text), text).toBe(false);
  });

  it('after the scan, ignores a key flagged next to only a few segments, such as a subtitle line split in two', () => {
    const f = learned({ chip: chipLines.slice(0, 4), wm: [] });
    expect(f.known).toEqual(['人推荐']);
    expect(f.isWatermark('人推荐>')).toBe(false);
  });

  it('with a minimum span, keeps lines read densely next to a scrolling watermark (control scan, B-01)', () => {
    const marks = ['抖音原创：云梦说', '抖音原创：云', '原创：云梦说', '云梦说', '音原创：云梦'];
    const lines = ['今日来此', '难道是想连我也一并封印了', '不错', '我们今日便是来重新封印你的'];
    const dense = new WatermarkFilter(3, 10);
    const plain = new WatermarkFilter();
    const keptDense: string[] = [];
    const keptPlain: string[] = [];
    // Each line on screen for 3 s, read every 100 ms next to one of the watermark's scrolling forms.
    let vt = 0;
    for (const line of lines) {
      for (let i = 0; i < 30; i++, vt += 0.1) {
        const items = [{ text: line }, { text: marks[i % marks.length]! }];
        keptDense.push(...dense.filter(items, vt).kept.map((it) => it.text));
        keptPlain.push(...plain.filter(items, vt).kept.map((it) => it.text));
      }
    }
    for (const line of lines) expect(keptDense).toContain(line);
    // Without the span rule the first line is already lost: this is what the control scan hit.
    expect(keptPlain.filter((t) => t === lines[0]).length).toBeLessThan(30);
    // The watermark itself is still learned once it has stayed 10 s.
    expect(dense.known.length).toBeGreaterThan(0);
  });
});

describe('WatermarkFilter.logos', () => {
  it('lists the full text of trusted watermarks only, punctuation removed', () => {
    const f = new WatermarkFilter();
    const lines = ['你未免太自信了', '寻愿为引', '金光护体敕', '倒是有些本事', '怎么不继续了', '罢了我本就无意伤你'];
    const more = ['又何必与你争个你死我活', '这数百年来', '我从未伤过任何一个无辜之人', '即便是借用他人的身体'];
    for (const line of [...lines, ...more]) f.filter([{ text: line }, { text: '抖音原创：云梦说' }]);
    // A key flagged next to only a few segments (a line split in two) is not a logo.
    for (const line of lines.slice(0, 4)) f.filter([{ text: '人推荐>' }, { text: line }]);
    expect(f.logos).toEqual(['抖音原创云梦说']);
    expect(new WatermarkFilter().logos).toEqual([]);
  });
});

describe('dropLogoFragments (C-05)', () => {
  const LOGO = '抖音原创：云梦说';
  const at = (text: string, start: number) => ({ start, end: start + 1, text });
  const texts = (xs: { text: string }[]) => xs.map((x) => x.text);

  it('drops a one-character logo fragment standing alone two or more times, and keeps other short lines', () => {
    const lines = [
      at('今日来此', 1),
      at('说', 5),
      at('好', 8),
      at('说', 12),
      at('走', 20),
      at('说。', 31),
      at('说什么', 40),
    ];
    expect(texts(dropLogoFragments(lines, [LOGO]))).toEqual(['今日来此', '好', '走', '说什么']);
  });

  it('keeps a fragment of the logo seen once: it may be a real one-word line', () => {
    const lines = [at('说', 5), at('云', 6), at('好', 8)];
    expect(texts(dropLogoFragments(lines, [LOGO]))).toEqual(['说', '云', '好']);
  });

  it('keeps a repeated one-character line that is not in the logo, or when there is no logo', () => {
    const lines = [at('说', 5), at('说', 12), at('说', 31), at('好', 40), at('好', 41)];
    expect(texts(dropLogoFragments(lines, ['人推荐']))).toEqual(texts(lines));
    expect(texts(dropLogoFragments(lines, []))).toEqual(texts(lines));
  });

  it('counts each character on its own: two different fragments seen once each are both kept', () => {
    const lines = [at('说', 5), at('梦', 12)];
    expect(texts(dropLogoFragments(lines, [LOGO]))).toEqual(['说', '梦']);
  });
});
