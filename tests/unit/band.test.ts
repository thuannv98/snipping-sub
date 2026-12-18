import { describe, expect, it } from 'vitest';
import { BAND_MIN_ITEMS, refineByBand, withBandPosition, type BandReading } from '../../lib/band';

const sub = (text: string, cy = 0.7) => ({ text, cy, h: 0.24 });
const mark = { text: '抖音原创：云梦说', cy: 0.1, h: 0.15 };

/** Each line held for 8 frames 0.125 s apart, with extra segments (by default a watermark) in its first frame. */
function scanOf(lines: string[], extra: (i: number) => BandReading['items'] = () => [mark]): BandReading[] {
  const out: BandReading[] = [];
  lines.forEach((line, i) => {
    for (let k = 0; k < 8; k++) out.push({ vt: i + k * 0.125, items: [sub(line), ...(k ? [] : extra(i))] });
  });
  return out;
}

describe('withBandPosition', () => {
  it('adds the vertical centre and height as fractions of the image height', () => {
    const it0 = { text: '好', confidence: 0.9, box: { x: 0, y: 60, width: 10, height: 20 } };
    expect(withBandPosition(it0, 100)).toEqual({ ...it0, cy: 0.7, h: 0.2 });
  });
});

describe('refineByBand', () => {
  it('returns null with too little text to trust a band', () => {
    const few: BandReading[] = Array.from({ length: BAND_MIN_ITEMS - 1 }, (_, i) => ({ vt: i, items: [sub('好')] }));
    expect(refineByBand(few, 30)).toBeNull();
  });

  it('picks the band with the most text, even when it is not the subtitles', () => {
    const r = refineByBand(
      scanOf(['你说什么', '怎么了', '你说什么'], () => [mark, mark, mark, mark]),
      3,
    )!;
    expect(r.centre).toBeCloseTo(0.1, 5);
    // Watermark frames are followed by frames with nothing in the band, so each one is a separate line.
    expect(r.captions.map((c) => c.text)).toEqual(Array(3).fill(mark.text.repeat(4)));
    expect(r.dropped).toBe(24);
  });

  it('keeps the band with the most text and drops the watermark outside it', () => {
    const r = refineByBand(scanOf(['你送我进去', '他们就拿你办丧事', '你说什么']), 3)!;
    expect(r.captions.map((c) => c.text)).toEqual(['你送我进去', '他们就拿你办丧事', '你说什么']);
    expect(r.dropped).toBe(3);
    expect(r.centre).toBeCloseTo(0.7, 5);
    expect(r.tolerance).toBeCloseTo(0.36, 5);
    expect(r.captions.at(-1)).toMatchObject({ start: 2, end: 3, reads: 8 });
  });

  it('keeps a second subtitle line within one and a half line heights, drops text further away', () => {
    const lines = ['你送我进去', '他们就拿你办丧事', '你说什么'];
    const near = refineByBand(
      scanOf(lines, (i) => (i === 1 ? [sub('第二行', 0.95)] : [mark])),
      3,
    )!;
    expect(near.tolerance).toBeCloseTo(0.36, 5);
    expect(near.dropped).toBe(2); // the two watermarks only
    expect(near.captions[1]!.reads).toBe(8);
    const far = refineByBand(
      scanOf(lines, (i) => (i === 1 ? [sub('喜', 0.3)] : [mark])),
      3,
    )!;
    expect(far.dropped).toBe(3);
  });

  it('uses a tolerance of at least 0.05 for thin text', () => {
    const thin: BandReading[] = Array.from({ length: 24 }, (_, i) => ({
      vt: i,
      items: [{ text: '你说什么', cy: 0.5, h: 0.01 }],
    }));
    expect(refineByBand(thin, 24)!.tolerance).toBe(0.05);
  });

  it('a frame with only out-of-band text ends the current line', () => {
    const readings = scanOf(['你送我进去', '他们就拿你办丧事', '你说什么']);
    readings.splice(4, 0, { vt: 0.4, items: [mark] });
    const r = refineByBand(readings, 3)!;
    expect(r.captions.slice(0, 2)).toEqual([
      { start: 0, end: 0.4, text: '你送我进去', reads: 4 },
      { start: 0.5, end: 1, text: '你送我进去', reads: 4 },
    ]);
  });
});
