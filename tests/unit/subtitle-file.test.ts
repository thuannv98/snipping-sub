import { describe, expect, it } from 'vitest';
import { isFullyTranslated, planStart } from '../../lib/job';
import {
  exportableCount,
  formatSrtTime,
  formatVttTime,
  importedEpisode,
  IMPORT_PROVIDER,
  isImported,
  MIN_CUE_MS,
  parseSubtitles,
  parseTimestamp,
  safeCueText,
  serializeCues,
  stripCueMarkup,
  subtitleFileName,
  timedCues,
} from '../../lib/subtitle-file';
import type { Cue } from '../../lib/types';

const CUES: Cue[] = [
  { start: 1, end: 2.5, source: '你好', text: 'Xin chào' },
  { start: 3, end: 4, source: '再见' },
  { start: 5, end: 6.25, source: '拦住她', text: 'Chặn cô ấy lại' },
  { start: 7, end: 8, source: '人推荐>', text: '' },
];

describe('timestamps', () => {
  it('formats SRT and VTT times', () => {
    expect(formatSrtTime(0)).toBe('00:00:00,000');
    expect(formatSrtTime(3725.5)).toBe('01:02:05,500');
    expect(formatVttTime(3725.5)).toBe('01:02:05.500');
    expect(formatSrtTime(36000)).toBe('10:00:00,000');
  });

  it('rounds on the total, so milliseconds never read 1000', () => {
    expect(formatSrtTime(1.9996)).toBe('00:00:02,000');
    expect(formatVttTime(59.9999)).toBe('00:01:00.000');
    expect(formatSrtTime(3599.9999)).toBe('01:00:00,000');
    expect(formatSrtTime(0.0004)).toBe('00:00:00,000');
  });

  it('writes negative or non-finite times as zero', () => {
    expect(formatSrtTime(-3)).toBe('00:00:00,000');
    expect(formatVttTime(Number.NaN)).toBe('00:00:00.000');
    expect(formatVttTime(Number.POSITIVE_INFINITY)).toBe('00:00:00.000');
  });

  it('parses both separators, short forms and short fractions', () => {
    expect(parseTimestamp('01:02:05,500')).toBe(3725.5);
    expect(parseTimestamp('01:02:05.500')).toBe(3725.5);
    expect(parseTimestamp('02:05.5')).toBe(125.5);
    expect(parseTimestamp('00:00:01')).toBe(1);
    expect(parseTimestamp('00:00:01,05')).toBeCloseTo(1.05);
    expect(parseTimestamp('100:00:00.000')).toBe(360000);
    expect(parseTimestamp('00:61:00.000')).toBeUndefined();
    expect(parseTimestamp('abc')).toBeUndefined();
    expect(parseTimestamp('1.5')).toBeUndefined();
  });
});

describe('serializeCues', () => {
  it('writes SRT with the translation only, skipping lines without one', () => {
    expect(serializeCues(CUES, { format: 'srt', content: 'translation' })).toBe(
      '1\n00:00:01,000 --> 00:00:02,500\nXin chào\n\n2\n00:00:05,000 --> 00:00:06,250\nChặn cô ấy lại\n',
    );
  });

  it('writes VTT with the source only, escaping markup', () => {
    expect(serializeCues(CUES, { format: 'vtt', content: 'source' })).toBe(
      'WEBVTT\n\n' +
        '00:00:01.000 --> 00:00:02.500\n你好\n\n' +
        '00:00:03.000 --> 00:00:04.000\n再见\n\n' +
        '00:00:05.000 --> 00:00:06.250\n拦住她\n\n' +
        '00:00:07.000 --> 00:00:08.000\n人推荐&gt;\n',
    );
  });

  it('writes both, the translation line above the source line', () => {
    const out = serializeCues(CUES.slice(0, 2), { format: 'srt', content: 'both' });
    expect(out).toBe('1\n00:00:01,000 --> 00:00:02,500\nXin chào\n你好\n\n2\n00:00:03,000 --> 00:00:04,000\n再见\n');
  });

  it('writes a header-only VTT and an empty SRT when nothing is left', () => {
    const none: Cue[] = [{ start: 0, end: 1, source: 'x' }];
    expect(serializeCues(none, { format: 'vtt', content: 'translation' })).toBe('WEBVTT\n');
    expect(serializeCues(none, { format: 'srt', content: 'translation' })).toBe('');
    expect(exportableCount(CUES, 'translation')).toBe(2);
    expect(exportableCount(CUES, 'source')).toBe(4);
    expect(exportableCount(CUES, 'both')).toBe(4);
  });

  it('sorts by start and stretches zero-length or reversed cues', () => {
    const cues: Cue[] = [
      { start: 10, end: 10, source: 'b', text: 'B' },
      { start: 2, end: 1, source: 'a', text: 'A' },
    ];
    const t = timedCues(cues, 'translation', 'srt');
    expect(t.map((c) => c.body)).toEqual(['A', 'B']);
    expect(t[0]).toMatchObject({ startMs: 2000, endMs: 2000 + MIN_CUE_MS });
    expect(t[1]).toMatchObject({ startMs: 10000, endMs: 10000 + MIN_CUE_MS });
    for (const c of t) expect(c.endMs).toBeGreaterThan(c.startMs);
  });

  it('never writes an end before its start after rounding', () => {
    const t = timedCues([{ start: 1.0004, end: 1.0001, source: 'a', text: 'A' }], 'translation', 'vtt');
    expect(t[0]!.endMs).toBeGreaterThan(t[0]!.startMs);
  });

  it('cuts an overlapping cue back to the next start, unless that leaves it too short', () => {
    const cues: Cue[] = [
      { start: 0, end: 3, source: 'a', text: 'A' },
      { start: 2, end: 4, source: 'b', text: 'B' },
      { start: 2.2, end: 5, source: 'c', text: 'C' },
    ];
    const t = timedCues(cues, 'translation', 'srt');
    expect(t.map((c) => [c.startMs, c.endMs])).toEqual([
      [0, 2000],
      [2000, 4000], // cutting at 2.2 s would leave 200 ms: kept overlapping
      [2200, 5000],
    ]);
  });

  it('makes text with blank lines, arrows and markup safe', () => {
    expect(safeCueText('a\n\n  \nb', 'srt')).toBe('a\nb');
    expect(safeCueText('a\r\n\r\nb', 'vtt')).toBe('a\nb');
    expect(safeCueText('x --> y', 'srt')).toBe('x → y');
    expect(safeCueText('<i>a</i> & b', 'vtt')).toBe('&lt;i&gt;a&lt;/i&gt; &amp; b');
    expect(safeCueText('<i>a</i>', 'srt')).toBe('‹i›a‹/i›');
    expect(safeCueText('{\\an8}a', 'srt')).toBe('{ \\an8}a');
    // A dangerous text must not create a second cue or a fake timing line in the file.
    const evil: Cue[] = [{ start: 1, end: 2, source: 's', text: 'one\n\n2\n00:00:05,000 --> 00:00:06,000\ntwo' }];
    for (const format of ['srt', 'vtt'] as const) {
      const parsed = parseSubtitles(serializeCues(evil, { format, content: 'translation' }));
      expect(parsed.cues).toHaveLength(1);
      expect(parsed.cues[0]!.start).toBe(1);
    }
  });

  it('skips cues whose text is only blank lines', () => {
    expect(exportableCount([{ start: 0, end: 1, source: ' ', text: ' \n ' }], 'both')).toBe(0);
    expect(serializeCues([{ start: 0, end: 1, source: '', text: '\n\n' }], { format: 'srt', content: 'both' })).toBe(
      '',
    );
  });
});

describe('parseSubtitles', () => {
  it('reads SRT with BOM, CRLF, a missing index, multi-line text and tags', () => {
    const srt =
      '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Xin</i> chào\r\nbạn\r\n\r\n' +
      '00:00:03,000 --> 00:00:04,000\r\n{\\an8}Tạm biệt\r\n\r\n' +
      '3\r\n00:00:05,000-->00:00:06,000\r\n<font color="#fff">A &amp; B</font>\r\n';
    expect(parseSubtitles(srt)).toEqual({
      format: 'srt',
      cues: [
        { start: 1, end: 2.5, text: 'Xin chào\nbạn' },
        { start: 3, end: 4, text: 'Tạm biệt' },
        { start: 5, end: 6, text: 'A & B' },
      ],
    });
  });

  it('reads VTT with header text, NOTE, STYLE, REGION, ids, cue settings and inline tags', () => {
    const vtt = [
      'WEBVTT - Tập 1',
      'Kind: captions',
      '',
      'STYLE',
      '::cue { color: yellow }',
      '',
      'REGION',
      'id:r1 width:40%',
      '',
      'NOTE a comment',
      'over two lines',
      '',
      'intro',
      '00:01.000 --> 00:02.000 align:start position:10% line:0',
      '<v Ann>Xin <b>chào</b></v> <00:01.500><c.yellow>bạn</c>',
      '',
      '00:00:03.000 --> 00:00:04.000',
      '&lt;tên&gt;&nbsp;x &#39;y&#x27;',
      '',
    ].join('\n');
    expect(parseSubtitles(vtt)).toEqual({
      format: 'vtt',
      cues: [
        { start: 1, end: 2, text: 'Xin chào bạn' },
        { start: 3, end: 4, text: "<tên> x 'y'" },
      ],
    });
  });

  it('skips unreadable timings, empty cues and stray blocks, and sorts by start', () => {
    const srt = [
      '1',
      '00:00:09,000 --> 00:00:10,000',
      'B',
      '',
      'stray text',
      '',
      '2',
      'xx --> yy',
      'bad',
      '',
      '3',
      '00:00:01,000 --> 00:00:02,000',
      '<i></i>',
      '',
      '4',
      '00:00:05,000 --> 00:00:04,000',
      'A',
    ].join('\n');
    expect(parseSubtitles(srt).cues).toEqual([
      // Reversed: shown for MIN_CUE_MS from its start, as export writes it.
      { start: 5, end: 5.5, text: 'A' },
      { start: 9, end: 10, text: 'B' },
    ]);
  });

  it('reads an empty or non-subtitle file as no cues', () => {
    expect(parseSubtitles('').cues).toEqual([]);
    expect(parseSubtitles('WEBVTT\n').cues).toEqual([]);
    expect(parseSubtitles('hello\nworld').cues).toEqual([]);
  });

  it('accepts blank lines made of spaces between cues', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nA\n  \n2\n00:00:03,000 --> 00:00:04,000\nB\n';
    expect(parseSubtitles(srt).cues.map((c) => c.text)).toEqual(['A', 'B']);
  });

  it('splits SRT cues missing the blank line between them, dropping the index', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nA\n2\n00:00:03,000 --> 00:00:04,000\nB';
    expect(parseSubtitles(srt).cues).toEqual([
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: 'B' },
    ]);
    // Without an index line, and with a body line that is just a number (kept: no timing follows it).
    const noIndex =
      '00:00:01,000 --> 00:00:02,000\nA\n42\n00:00:03,000 --> 00:00:04,000\n7\n\n8\n00:00:05,000 --> 00:00:06,000\nC';
    expect(parseSubtitles(noIndex).cues).toEqual([
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: '7' },
      { start: 5, end: 6, text: 'C' },
    ]);
    // A cue whose only text is a number keeps it.
    const onlyNumber = '1\n00:00:01,000 --> 00:00:02,000\n42\n00:00:03,000 --> 00:00:04,000\nB';
    expect(parseSubtitles(onlyNumber).cues.map((c) => c.text)).toEqual(['42', 'B']);
  });

  it('splits VTT cues missing the blank line between them, dropping a text identifier', () => {
    const vtt =
      'WEBVTT\n\nintro\n00:01.000 --> 00:02.000\nA\nscene two\n00:03.000 --> 00:04.000\nB\n00:05.000 --> 00:06.000\nC';
    expect(parseSubtitles(vtt).cues).toEqual([
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: 'B' },
      { start: 5, end: 6, text: 'C' },
    ]);
    // A text line that holds an arrow but no readable timing stays text.
    const arrow = 'WEBVTT\n\n00:01.000 --> 00:02.000\nleft --> right';
    expect(parseSubtitles(arrow).cues.map((c) => c.text)).toEqual(['left --> right']);
  });

  it('strips markup and decodes entities', () => {
    expect(stripCueMarkup('<i>a</i>&amp;<b>b</b>&unknown;&#65;&#x42;')).toBe('a&b&unknown;AB');
  });
});

describe('round trip', () => {
  const cues: Cue[] = [
    { start: 0.5, end: 1.75, source: '你好', text: 'Xin chào' },
    { start: 2, end: 3.001, source: '两日后', text: 'Hai ngày sau\nở kinh thành' },
    { start: 61.2, end: 63, source: 'A & B', text: 'A & B "quoted"' },
    { start: 3725.5, end: 3727, source: '完', text: 'Hết' },
  ];

  for (const format of ['srt', 'vtt'] as const) {
    it(`${format}: translation comes back with the same times and text`, () => {
      const parsed = parseSubtitles(serializeCues(cues, { format, content: 'translation' }));
      expect(parsed.format).toBe(format);
      expect(parsed.cues).toEqual(cues.map((c) => ({ start: c.start, end: c.end, text: c.text })));
    });

    it(`${format}: both comes back as two lines per cue`, () => {
      const parsed = parseSubtitles(serializeCues(cues, { format, content: 'both' }));
      expect(parsed.cues.map((c) => c.text)).toEqual(cues.map((c) => `${c.text}\n${c.source}`));
    });

    it(`${format}: what is written parses back and serializes identically`, () => {
      const once = serializeCues(cues, { format, content: 'translation' });
      const ep = importedEpisode('https://example.com/v', parseSubtitles(once), 1);
      expect(serializeCues(ep.cues, { format, content: 'translation' })).toBe(once);
    });
  }

  it('VTT keeps angle brackets through a round trip', () => {
    const c: Cue[] = [{ start: 1, end: 2, source: 's', text: '<b>1 < 2</b>' }];
    const parsed = parseSubtitles(serializeCues(c, { format: 'vtt', content: 'translation' }));
    expect(parsed.cues[0]!.text).toBe('<b>1 < 2</b>');
  });
});

describe('importedEpisode', () => {
  const url = 'https://www.douyin.com/video/7412345678901234567?from=feed';

  it('stores the file as a complete translation the job shows without scanning', () => {
    const ep = importedEpisode(url, parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\nA\n'), 123);
    expect(ep).toEqual({
      key: 'douyin:7412345678901234567',
      url,
      site: 'https://www.douyin.com',
      scannedAt: 123,
      videoSeconds: 2,
      scanRate: 0,
      holes: [],
      cues: [{ start: 1, end: 2, source: '', text: 'A' }],
      translation: { provider: IMPORT_PROVIDER, model: 'srt', at: 123, complete: true },
    });
    expect(isFullyTranslated(ep)).toBe(true);
    expect(planStart(ep, 'auto')).toBe('ready');
    expect(isImported(ep)).toBe(true);
    expect(isImported({ ...ep, translation: { ...ep.translation!, provider: 'gemini' } })).toBe(false);
    expect(isImported(undefined)).toBe(false);
  });

  it('throws for a URL that is not absolute', () => {
    expect(() => importedEpisode('not a url', { format: 'srt', cues: [] }, 1)).toThrow(TypeError);
  });
});

describe('subtitleFileName', () => {
  const date = new Date(2026, 11, 9);

  it('uses the title, the date, the content and the format', () => {
    expect(subtitleFileName({ title: 'Tên phim - 抖音', format: 'srt', content: 'translation', date })).toBe(
      'Tên phim - 抖音 2026-12-09.vi.srt',
    );
    expect(subtitleFileName({ title: 'x', format: 'vtt', content: 'source', date })).toBe('x 2026-12-09.source.vtt');
    expect(subtitleFileName({ title: 'x', format: 'vtt', content: 'both', date })).toBe('x 2026-12-09.bilingual.vtt');
  });

  it('removes path and reserved characters', () => {
    const name = subtitleFileName({ title: '../a/b\\c:d*e?"f"<g>|h\n\t', format: 'srt', content: 'translation', date });
    expect(name).toBe('a b c d e f g h 2026-12-09.vi.srt');
    expect(name).not.toMatch(/[/\\:*?"<>|]/);
  });

  it('falls back to the host, then to a fixed name', () => {
    const base = { format: 'srt', content: 'translation', date } as const;
    expect(subtitleFileName({ ...base, title: ' / ', url: 'https://www.douyin.com/video/1' })).toBe(
      'douyin.com 2026-12-09.vi.srt',
    );
    expect(subtitleFileName({ ...base, url: 'not a url' })).toBe('subtitles 2026-12-09.vi.srt');
    expect(subtitleFileName(base)).toBe('subtitles 2026-12-09.vi.srt');
  });

  it('caps long titles and avoids Windows device names', () => {
    const long = subtitleFileName({ title: '字'.repeat(300), format: 'srt', content: 'translation', date });
    expect([...long.split(' ')[0]!]).toHaveLength(60);
    expect(subtitleFileName({ title: 'CON', format: 'srt', content: 'translation', date })).toBe(
      '_CON 2026-12-09.vi.srt',
    );
  });
});
