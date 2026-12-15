import { WatermarkFilter } from '/home/claude/hardsub-spike/lib/watermark.ts';
const f = new WatermarkFilter();
const runs: string[][] = [
  ['你们凭什么说他是在利用我', '抖音原创：云梦说'],
  ['抖音原创：云梦说'],
  ['这姑娘也是个可怜人', '抖音原创：云梦说'],
  ['这姑娘也是个可怜人', '抖音原创：云梦'],
  ['怨业那家伙偏偏', '抖音原创：云'],
  ['最喜欢利用这种人的怨恨', '抖音原创.云罗说'],
  ['她父亲的冤屈是真的'],
  ['她父亲的冤屈是真的', '抖音原创：'],
  ['没事吧'], ['没事'], ['好'],
];
for (const r of runs) {
  const { kept, learned } = f.filter(r.map((text) => ({ text })));
  console.log(JSON.stringify(r), '=>', JSON.stringify(kept.map((k) => k.text)), learned.length ? `(học: ${learned})` : '');
}
