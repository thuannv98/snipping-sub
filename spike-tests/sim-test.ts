import { similarity } from '/home/claude/hardsub-spike/lib/messages.ts';
const pairs: [string, string][] = [
  ['看来他已经在这里吸收了不少怨气', '看来他配经在这里吸收了不少怨气'],
  ['我在村里当了这么多年会计', '我在村理当了这么多年会计'],
  ['老沈回来了', '他回来找我们索命了'],
  ['没事吧', '没事'],
  ['好', '好'],
];
for (const [a, b] of pairs) console.log(similarity(a, b).toFixed(2), a, '|', b);
