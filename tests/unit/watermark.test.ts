import { describe, expect, it } from 'vitest';
import { WatermarkFilter } from '../../lib/watermark';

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
});
