// Edge cases and round-trip properties of lib/subtitle-file.ts beyond the examples in subtitle-file.test.ts:
// timestamps table-driven, odd line endings, long videos, overlapping and empty cues, and export -> import -> export
// on generated cue lists.

import { describe, expect, it } from 'vitest';
import {
  exportableCount,
  formatSrtTime,
  formatVttTime,
  importedEpisode,
  MIN_CUE_MS,
  parseSubtitles,
  parseTimestamp,
  serializeCues,
  timedCues,
  type SubtitleContent,
  type SubtitleFormat,
} from '../../lib/subtitle-file';
import { cuesAt, prepareCues } from '../../lib/cue-lookup';
import type { Cue } from '../../lib/types';

const FORMATS: SubtitleFormat[] = ['srt', 'vtt'];
const CONTENTS: SubtitleContent[] = ['translation', 'source', 'both'];

describe('parseTimestamp, table-driven', () => {
  it.each([
    ['00:00:00,000', 0],
    ['00:00:00.000', 0],
    ['0:0:1', 1],
    ['00:01', 1],
    ['01:00', 60],
    ['59:59.999', 3599.999],
    ['99:59:59,999', 359999.999],
    ['100:00:00,000', 360000],
    ['123:45:06.7', 123 * 3600 + 45 * 60 + 6.7],
    ['  00:00:02,5  ', 2.5],
    ['00:00:02,50', 2.5],
    ['00:00:02.05', 2.05],
    ['00:00:02,005', 2.005],
  ])('%s reads as %d s', (raw, seconds) => {
    expect(parseTimestamp(raw)).toBeCloseTo(seconds, 6);
  });

  it.each([
    [''],
    ['1'],
    ['1.5'],
    ['00:60:00,000'],
    ['00:00:60,000'],
    ['00:00:01,0000'],
    ['00:00:01,'],
    ['-00:00:01,000'],
    ['00:00:-1,000'],
    ['00:000:01,000'],
    ['00;00;01,000'],
    ['00:00:01:000'],
    ['a0:00:01,000'],
    ['00:00:01,000x'],
    ['1:2:3:4'],
  ])('%j is not a timestamp', (raw) => {
    expect(parseTimestamp(raw)).toBeUndefined();
  });
});

describe('timestamps of long videos (hours over 99)', () => {
  it('writes and reads back 100 hours and more in both formats', () => {
    for (const s of [359999.999, 360000, 360001.5, 3_600_000.25]) {
      expect(parseTimestamp(formatSrtTime(s))).toBeCloseTo(s, 6);
      expect(parseTimestamp(formatVttTime(s))).toBeCloseTo(s, 6);
    }
    expect(formatSrtTime(360001.5)).toBe('100:00:01,500');
  });

  it('a cue past 100 hours survives export and import', () => {
    const cues: Cue[] = [{ start: 360000.25, end: 360002, source: 's', text: 'Muộn' }];
    for (const format of FORMATS) {
      expect(parseSubtitles(serializeCues(cues, { format, content: 'translation' })).cues).toEqual([
        { start: 360000.25, end: 360002, text: 'Muộn' },
      ]);
    }
  });
});

describe('parseSubtitles, line endings and layout', () => {
  const lines = ['1', '00:00:01,000 --> 00:00:02,000', 'A', '', '2', '00:00:03,000 --> 00:00:04,000', 'B', 'b2', ''];
  const expected = [
    { start: 1, end: 2, text: 'A' },
    { start: 3, end: 4, text: 'B\nb2' },
  ];

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('reads %s line endings, with and without a BOM', (_name, eol) => {
    const body = lines.join(eol);
    expect(parseSubtitles(body).cues).toEqual(expected);
    expect(parseSubtitles('﻿' + body).cues).toEqual(expected);
  });

  it('reads mixed line endings in one file', () => {
    const body = '1\r\n00:00:01,000 --> 00:00:02,000\nA\r\n\n2\r00:00:03,000 --> 00:00:04,000\r\nB\nb2';
    expect(parseSubtitles(body).cues).toEqual(expected);
  });

  it('reads a VTT header with a BOM and CRLF as VTT', () => {
    const vtt = '﻿WEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nA\r\n';
    expect(parseSubtitles(vtt)).toEqual({ format: 'vtt', cues: [{ start: 1, end: 2, text: 'A' }] });
  });

  it('reads extra blank lines, tabs around the arrow and trailing spaces', () => {
    const srt =
      '\n\n\n1  \n00:00:01,000\t-->\t00:00:02,000   \n  A  \n\n\n\n\n2\n00:00:03,000  -->  00:00:04,000\nB\n\n\n';
    expect(parseSubtitles(srt).cues).toEqual([
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: 'B' },
    ]);
  });

  it('keeps a cue whose text is a number or looks like an index', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\n2\n\n2\n00:00:03,000 --> 00:00:04,000\n100\n';
    expect(parseSubtitles(srt).cues.map((c) => c.text)).toEqual(['2', '100']);
  });

  // Some converters and hand edits write SRT cues without a blank line between them: the next cue's index and
  // timing line must start a new cue, not end up on screen as text of the previous one.
  it('reads SRT cues that are not separated by a blank line as separate cues', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nA\n2\n00:00:03,000 --> 00:00:04,000\nB\n';
    expect(parseSubtitles(srt).cues).toEqual([
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: 'B' },
    ]);
  });

  it('never keeps a timing line as cue text', () => {
    // The weaker property the bug above breaks: whatever the layout, no cue text holds an arrow timing line.
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:03,000 --> 00:00:04,000\nB\n';
    for (const c of parseSubtitles(srt).cues) expect(c.text).not.toMatch(/-->/);
  });
});

describe('parseSubtitles, overlapping and empty cues', () => {
  it('keeps overlapping cues as they are, in start order, ties in file order', () => {
    const srt = [
      '1\n00:00:05,000 --> 00:00:09,000\nSign',
      '2\n00:00:01,000 --> 00:00:06,000\nLong',
      '3\n00:00:05,000 --> 00:00:07,000\nSame start',
      '4\n00:00:02,000 --> 00:00:03,000\nInside',
    ].join('\n\n');
    expect(parseSubtitles(srt).cues).toEqual([
      { start: 1, end: 6, text: 'Long' },
      { start: 2, end: 3, text: 'Inside' },
      { start: 5, end: 9, text: 'Sign' },
      { start: 5, end: 7, text: 'Same start' },
    ]);
  });

  it.each([
    ['no text at all', '1\n00:00:01,000 --> 00:00:02,000\n'],
    ['blank-looking text', '1\n00:00:01,000 --> 00:00:02,000\n   \n'],
    ['tags only', '1\n00:00:01,000 --> 00:00:02,000\n<i></i><b> </b>\n'],
    ['an override only', '1\n00:00:01,000 --> 00:00:02,000\n{\\an8}\n'],
    ['invisible marks only', '1\n00:00:01,000 --> 00:00:02,000\n&lrm;&rlm;\n'],
  ])('skips a cue with %s', (_name, srt) => {
    expect(parseSubtitles(srt).cues).toEqual([]);
  });

  it('a zero-length or reversed cue is shown for MIN_CUE_MS, so the overlay does not drop it', () => {
    const srt = '1\n00:00:01,000 --> 00:00:01,000\nA\n\n2\n00:00:03,000 --> 00:00:02,000\nB\n';
    const cues = parseSubtitles(srt).cues;
    expect(cues).toEqual([
      { start: 1, end: 1 + MIN_CUE_MS / 1000, text: 'A' },
      { start: 3, end: 3 + MIN_CUE_MS / 1000, text: 'B' },
    ]);
    const shown = prepareCues(importedEpisode('https://example.com/watch/1', { format: 'srt', cues }, 0).cues);
    expect(shown.map((c) => c.text)).toEqual(['A', 'B']);
    expect(cuesAt(shown, 1.2).map((k) => shown[k]!.text)).toEqual(['A']);
  });

  it('skips a block whose timing has one unreadable side', () => {
    const srt = '1\n00:00:01,000 --> 00:00:61,000\nA\n\n2\n00:00:99,000 --> 00:00:02,000\nB\n\n3\n-->\nC\n';
    expect(parseSubtitles(srt).cues).toEqual([]);
  });
});

// ---------- Round trip on generated cue lists ----------

/** Deterministic pseudo-random generator, so a failure can be replayed from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const TEXTS = [
  'Xin chào',
  'Hai ngày sau\nở kinh thành',
  'A & B',
  '1 < 2 > 0',
  'x --> y',
  '  khoảng trắng  ',
  'dòng\n\n\ntrống',
  '<i>nghiêng</i>',
  '{\\an8}trên cùng',
  '"ngoặc" và \'nháy\'',
  '你好',
  '',
  '   ',
  undefined,
];

function randomCues(seed: number): Cue[] {
  const rand = rng(seed);
  const pool = TEXTS;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const n = 1 + Math.floor(rand() * 30);
  return Array.from({ length: n }, () => {
    const start = Math.round(rand() * 600_000) / 1000 + (rand() < 0.1 ? 360_000 : 0);
    // Mostly sane lengths; some zero-length, reversed or long enough to overlap the next cues.
    const r = rand();
    const len = r < 0.1 ? 0 : r < 0.2 ? -rand() * 3 : r < 0.3 ? 5 + rand() * 20 : 0.3 + rand() * 4;
    const text = pick(pool);
    const cue: Cue = { start, end: start + len, source: pick(pool) ?? '' };
    if (text !== undefined) cue.text = text;
    return cue;
  });
}

const SEEDS = Array.from({ length: 40 }, (_, k) => k + 1);

describe('round trip on generated cue lists', () => {
  for (const format of FORMATS) {
    for (const content of CONTENTS) {
      it(`${format}/${content}: export, import, export again gives the same file (40 seeds)`, () => {
        for (const seed of SEEDS) {
          const cues = randomCues(seed);
          const once = serializeCues(cues, { format, content });
          const parsed = parseSubtitles(once);
          expect(parsed.format, `seed ${seed}`).toBe(format);
          const ep = importedEpisode('https://example.com/watch/1', parsed, 0);
          expect(serializeCues(ep.cues, { format, content: 'translation' }), `seed ${seed}`).toBe(once);
        }
      });

      it(`${format}/${content}: every exportable cue comes back, with the times written (40 seeds)`, () => {
        for (const seed of SEEDS) {
          const cues = randomCues(seed);
          const timed = timedCues(cues, content, format);
          const parsed = parseSubtitles(serializeCues(cues, { format, content })).cues;
          expect(timed.length, `seed ${seed}`).toBe(exportableCount(cues, content));
          expect(parsed.length, `seed ${seed}`).toBe(timed.length);
          parsed.forEach((p, k) => {
            expect(Math.round(p.start * 1000), `seed ${seed} cue ${k}`).toBe(timed[k]!.startMs);
            expect(Math.round(p.end * 1000), `seed ${seed} cue ${k}`).toBe(timed[k]!.endMs);
          });
        }
      });
    }
  }

  it('written times are sane: sorted, positive length, cut back only when that leaves MIN_CUE_MS (40 seeds)', () => {
    for (const seed of SEEDS) {
      const t = timedCues(randomCues(seed), 'both', 'srt');
      t.forEach((c, k) => {
        expect(c.endMs, `seed ${seed}`).toBeGreaterThan(c.startMs);
        expect(Number.isInteger(c.startMs) && Number.isInteger(c.endMs)).toBe(true);
        const next = t[k + 1];
        if (!next) return;
        expect(next.startMs).toBeGreaterThanOrEqual(c.startMs);
        // Still overlapping the next cue only when cutting would have left it under MIN_CUE_MS.
        if (c.endMs > next.startMs) expect(next.startMs - c.startMs).toBeLessThan(MIN_CUE_MS);
      });
    }
  });

  it('written text never holds a blank line or an arrow, so it cannot split into more cues (40 seeds)', () => {
    for (const seed of SEEDS)
      for (const format of FORMATS)
        for (const c of timedCues(randomCues(seed), 'both', format)) {
          expect(c.body).not.toMatch(/\n\s*\n/);
          expect(c.body).not.toContain('-->');
          expect(c.body).toBe(c.body.trim());
        }
  });

  // SRT has no escape and parseSubtitles decodes entities in SRT (converted files often carry "&amp;"), so export
  // writes `&amp;` for an `&` that would read as an entity; a bare `&` is left alone for players that do not decode.
  it('SRT keeps entity-like text through export and import', () => {
    const cues: Cue[] = [{ start: 1, end: 2, source: 's', text: 'Tom &amp; Jerry &lt;3' }];
    const once = serializeCues(cues, { format: 'srt', content: 'translation' });
    expect(parseSubtitles(once).cues[0]!.text).toBe('Tom &amp; Jerry &lt;3');
  });

  it('SRT writes a bare & and unknown entities as is, and still decodes entities in files from elsewhere', () => {
    const cues: Cue[] = [{ start: 1, end: 2, source: 's', text: 'Tom & Jerry &unknown; R&D' }];
    const once = serializeCues(cues, { format: 'srt', content: 'translation' });
    expect(once).toContain('Tom & Jerry &unknown; R&D');
    expect(parseSubtitles(once).cues[0]!.text).toBe('Tom & Jerry &unknown; R&D');
    expect(parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\nA &amp; B &#39;x&#39;\n').cues[0]!.text).toBe("A & B 'x'");
  });

  // `{\...}` override blocks are an SRT convention: the reader strips them there only, so VTT text keeps them.
  it('VTT keeps ASS-override-like text through export and import', () => {
    const cues: Cue[] = [{ start: 1, end: 2, source: 's', text: '{\\an8}trên cùng' }];
    const once = serializeCues(cues, { format: 'vtt', content: 'translation' });
    expect(parseSubtitles(once).cues[0]!.text).toBe('{\\an8}trên cùng');
    // SRT files still lose their positioning overrides on import.
    expect(parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\n{\\an8}trên cùng\n').cues[0]!.text).toBe('trên cùng');
  });

  it('VTT keeps entity-like text through export and import', () => {
    const cues: Cue[] = [{ start: 1, end: 2, source: 's', text: 'Tom &amp; Jerry &lt;3 &#39;' }];
    const once = serializeCues(cues, { format: 'vtt', content: 'translation' });
    expect(parseSubtitles(once).cues[0]!.text).toBe('Tom &amp; Jerry &lt;3 &#39;');
  });
});
