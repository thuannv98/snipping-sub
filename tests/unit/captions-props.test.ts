// Properties of the OCR-readings-to-cues step (lib/captions.ts, lib/denoise.ts, lib/band.ts) on generated reading
// streams: line order and timing, vote results under OCR noise, the incremental builder against the batch one, and
// the band filter removing text that wanders outside the subtitle band. The examples are in captions.test.ts,
// denoise.test.ts and band.test.ts.

import { describe, expect, it } from 'vitest';
import { refineByBand, type BandReading } from '../../lib/band';
import {
  buildCaptions,
  CaptionBuilder,
  NOISE_MAX_SECONDS,
  readingsToCues,
  sameCaption,
  voteText,
  type Reading,
} from '../../lib/captions';
import { mergeRepeats, REPEAT_MAX_GAP_SECONDS } from '../../lib/denoise';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Lines of a short scene: every pair is clearly different (sameCaption false), checked below. */
const LINES = [
  '老沈回来了',
  '他回来找我们索命了',
  '不可能他都死了半年了',
  '昨晚我也看见他了',
  '他就站在我家窗户外面',
  '好',
];
const NOISE = '佳理二云己';

/** `text` with the character at `at` replaced: one OCR misread, same length. */
const misread = (text: string, at: number, ch: string) =>
  [...text].map((c, k) => (k === at ? (c === ch ? '口' : ch) : c)).join('');

interface Generated {
  readings: Reading[];
  /** The line shown at each stretch, in order, and the times it was on screen. */
  shown: Array<{ text: string; start: number; end: number }>;
  endAt: number;
}

/**
 * A scan: lines one after another, each read several times at increasing times, sometimes with one character misread
 * (never in the majority), with gaps of empty readings between some lines.
 */
function generate(seed: number): Generated {
  const rand = rng(seed);
  const readings: Reading[] = [];
  const shown: Generated['shown'] = [];
  let t = rand() * 10;
  let prev = -1;
  const count = 3 + Math.floor(rand() * 12);
  for (let k = 0; k < count; k++) {
    let li = Math.floor(rand() * LINES.length);
    if (li === prev) li = (li + 1) % LINES.length;
    prev = li;
    const text = LINES[li]!;
    const reads = 3 + Math.floor(rand() * 6);
    const start = t;
    let misreads = 0;
    for (let r = 0; r < reads; r++) {
      // At most a third of the readings are misread, never the first (it is what new readings are compared with).
      const bad = r > 0 && text.length > 2 && misreads < Math.floor(reads / 3) && rand() < 0.4;
      if (bad) misreads++;
      const at = Math.floor(rand() * text.length);
      readings.push({ vt: round(t), text: bad ? misread(text, at, NOISE[Math.floor(rand() * NOISE.length)]!) : text });
      t += 0.1 + rand() * 0.4;
    }
    if (rand() < 0.5) {
      readings.push({ vt: round(t), text: '' });
      shown.push({ text, start: round(start), end: round(t) });
      t += 0.2 + rand() * 1.5;
    } else shown.push({ text, start: round(start), end: round(t) });
  }
  return { readings, shown, endAt: round(t + 0.5) };
}

const round = (v: number) => Math.round(v * 1000) / 1000;
const SEEDS = Array.from({ length: 60 }, (_, k) => k + 1);

describe('the generator', () => {
  it('uses lines that are never the same caption as each other', () => {
    for (const a of LINES) for (const b of LINES) if (a !== b) expect(sameCaption(a, b), `${a} / ${b}`).toBe(false);
  });
});

describe('buildCaptions on generated scans', () => {
  it('gives back the lines shown, in order, with their true text despite misreads (60 seeds)', () => {
    for (const seed of SEEDS) {
      const g = generate(seed);
      const got = buildCaptions(g.readings, g.endAt);
      expect(
        got.map((c) => c.text),
        `seed ${seed}`,
      ).toEqual(g.shown.map((s) => s.text));
    }
  });

  it('lines are ordered and never overlap: start <= end <= next start (60 seeds)', () => {
    for (const seed of SEEDS) {
      const g = generate(seed);
      const got = buildCaptions(g.readings, g.endAt);
      got.forEach((c, k) => {
        expect(c.start, `seed ${seed}`).toBeLessThanOrEqual(c.end);
        const next = got[k + 1];
        if (next) expect(c.end, `seed ${seed}`).toBeLessThanOrEqual(next.start);
      });
    }
  });

  it('a line starts at its first reading and ends at the next reading that is not it (60 seeds)', () => {
    for (const seed of SEEDS) {
      const g = generate(seed);
      const got = buildCaptions(g.readings, g.endAt);
      got.forEach((c, k) => {
        expect(c.start, `seed ${seed} line ${k}`).toBe(g.shown[k]!.start);
        // The next reading after the line (an empty one or the next line's first), or the end of the scan for the
        // last line when no empty reading follows it.
        const last = k === g.shown.length - 1;
        if (!last) expect(c.end, `seed ${seed} line ${k}`).toBe(g.shown[k]!.end);
        else expect([g.shown[k]!.end, g.endAt], `seed ${seed} line ${k}`).toContain(c.end);
      });
    }
  });

  it('every non-empty reading is counted in exactly one line (60 seeds)', () => {
    for (const seed of SEEDS) {
      const g = generate(seed);
      const got = buildCaptions(g.readings, g.endAt);
      const reads = got.reduce((n, c) => n + c.reads, 0);
      expect(reads, `seed ${seed}`).toBe(g.readings.filter((r) => r.text).length);
    }
  });

  it('feeding readings one by one gives the same lines as the batch call (60 seeds)', () => {
    for (const seed of SEEDS) {
      const g = generate(seed);
      const b = new CaptionBuilder();
      for (const r of g.readings) b.feed(r.text, r.vt);
      expect(b.close(g.endAt), `seed ${seed}`).toEqual(buildCaptions(g.readings, g.endAt));
    }
  });

  it('readingsToCues keeps times and text and carries no translation', () => {
    const g = generate(3);
    const cues = readingsToCues(g.readings, g.endAt);
    expect(cues).toEqual(
      buildCaptions(g.readings, g.endAt).map((c) => ({ start: c.start, end: c.end, source: c.text })),
    );
    for (const c of cues) expect(c).not.toHaveProperty('text');
  });
});

describe('noise rules', () => {
  it.each([
    [0.39, 0],
    [NOISE_MAX_SECONDS, 1],
    [1, 1],
  ])('a single character on screen for %d s gives %d lines', (seconds, lines) => {
    expect(buildCaptions([{ vt: 10, text: '好' }], 10 + seconds)).toHaveLength(lines);
  });

  it('an empty reading at the very start, or a run of empty readings, opens no line', () => {
    expect(
      buildCaptions(
        [
          { vt: 0, text: '' },
          { vt: 0.1, text: '' },
        ],
        1,
      ),
    ).toEqual([]);
    expect(buildCaptions([], 5)).toEqual([]);
  });

  it('the vote does not depend on the order readings with distinct counts arrived in', () => {
    const counts: Array<[string, number]> = [
      ['拦住她', 3],
      ['拦佳她', 1],
      ['拦住他', 2],
    ];
    const orders = [counts, [...counts].reverse(), [counts[1]!, counts[0]!, counts[2]!]];
    for (const o of orders) expect(voteText(new Map(o))).toBe('拦住她');
  });
});

describe('mergeRepeats on generated line lists', () => {
  it('leaves no two adjacent lines with the same text closer than the gap, and keeps every read (60 seeds)', () => {
    for (const seed of SEEDS) {
      const rand = rng(seed);
      let t = 0;
      const lines = Array.from({ length: 30 }, () => {
        const start = (t += rand() * 0.5);
        const end = (t += 0.1 + rand());
        return { start, end, text: rand() < 0.5 ? '好' : '走', reads: 1 + Math.floor(rand() * 3) };
      });
      const out = mergeRepeats(lines);
      out.forEach((c, k) => {
        const next = out[k + 1];
        if (next && next.text === c.text) expect(next.start - c.end).toBeGreaterThanOrEqual(REPEAT_MAX_GAP_SECONDS);
        expect(c.end).toBeGreaterThan(c.start);
      });
      expect(out.reduce((n, c) => n + c.reads, 0)).toBe(lines.reduce((n, c) => n + c.reads, 0));
      // Idempotent.
      expect(mergeRepeats(out)).toEqual(out);
    }
  });
});

describe('refineByBand on generated scans', () => {
  it('drops a watermark wandering above the band and rebuilds the lines as read without it (30 seeds)', () => {
    for (const seed of SEEDS.slice(0, 30)) {
      const g = generate(seed);
      const rand = rng(seed + 1000);
      const band: BandReading[] = g.readings.map((r) => ({
        vt: r.vt,
        items: [
          ...(r.text ? [{ text: r.text, cy: 0.85 + (rand() - 0.5) * 0.02, h: 0.06 }] : []),
          { text: '抖音原创：云梦说', cy: 0.05 + rand() * 0.5, h: 0.05 },
        ],
      }));
      const res = refineByBand(band, g.endAt);
      if (band.flatMap((b) => b.items).length < 20) {
        expect(res).toBeNull();
        continue;
      }
      expect(res, `seed ${seed}`).not.toBeNull();
      expect(res!.centre, `seed ${seed}`).toBeCloseTo(0.85, 1);
      expect(res!.dropped, `seed ${seed}`).toBe(g.readings.length);
      expect(res!.captions, `seed ${seed}`).toEqual(buildCaptions(g.readings, g.endAt));
    }
  });

  it('keeps both rows of a two-line subtitle', () => {
    const readings: BandReading[] = Array.from({ length: 30 }, (_, k) => ({
      vt: k * 0.5,
      items: [
        { text: `上行${k >> 2}`, cy: 0.8, h: 0.06 },
        { text: `下行${k >> 2}`, cy: 0.88, h: 0.06 },
      ],
    }));
    const res = refineByBand(readings, 15)!;
    expect(res.dropped).toBe(0);
    expect(res.captions[0]!.text).toBe('上行0下行0');
  });

  it('a band at the very top or bottom edge of the image is found too', () => {
    for (const cy of [0.01, 0.99]) {
      const readings: BandReading[] = Array.from({ length: 25 }, (_, k) => ({
        vt: k,
        items: [
          { text: LINES[k % 5]!, cy, h: 0.04 },
          { text: '台标', cy: 0.5, h: 0.04 },
        ],
      }));
      const res = refineByBand(readings, 25)!;
      expect(res.centre).toBeCloseTo(cy, 2);
      expect(res.dropped).toBe(25);
    }
  });
});
