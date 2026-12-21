import { describe, expect, it } from 'vitest';
import {
  checkGlossary,
  formatGlossary,
  GLOSSARY_HEADER,
  GLOSSARY_MAX_CHARS,
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_MAX_SOURCE,
  GLOSSARY_MAX_TARGET,
  mergeGlossaries,
  parseGlossary,
  sanitizeGlossary,
  selectGlossary,
  serializeGlossary,
  withGlossary,
  type GlossaryEntry,
} from '../../lib/glossary';

const e = (source: string, target: string, note?: string): GlossaryEntry =>
  note ? { source, target, note } : { source, target };

describe('parseGlossary', () => {
  it('reads the plain and the noted form, skipping blank and comment lines', () => {
    const p = parseGlossary('云梦 = Vân Mộng\n\n# a comment\n江澄 = Giang Trừng # tên nam phụ\n');
    expect(p.ok).toBe(true);
    expect(p.issues).toEqual([]);
    expect(p.entries).toEqual([e('云梦', 'Vân Mộng'), e('江澄', 'Giang Trừng', 'tên nam phụ')]);
  });

  it('accepts every separator, full-width punctuation, tabs and CRLF', () => {
    const p = parseGlossary('a1 -> Một\r\na2 → Hai\na3 => Ba\na4\tBốn\na5 ＝ Năm ＃ ghi chú\na6⇒Sáu\n　a7 = Bảy　');
    expect(p.ok).toBe(true);
    expect(p.entries.map((x) => [x.source, x.target])).toEqual([
      ['a1', 'Một'],
      ['a2', 'Hai'],
      ['a3', 'Ba'],
      ['a4', 'Bốn'],
      ['a5', 'Năm'],
      ['a6', 'Sáu'],
      ['a7', 'Bảy'],
    ]);
    expect(p.entries[4]!.note).toBe('ghi chú');
  });

  it('splits on the first separator only', () => {
    expect(parseGlossary('甲 = A = B').entries).toEqual([e('甲', 'A = B')]);
  });

  it('keeps the last of a repeated term, in the place of the first, with a warning', () => {
    const p = parseGlossary('云梦 = Vân Mông\n江澄 = Giang Trừng\n云 梦 = Vân Mộng');
    expect(p.ok).toBe(true);
    expect(p.entries).toEqual([e('云 梦', 'Vân Mộng'), e('江澄', 'Giang Trừng')]);
    expect(p.issues).toEqual([{ line: 3, kind: 'duplicate', severity: 'warning' }]);
  });

  it('reports each bad line with its number and blocks saving', () => {
    const p = parseGlossary(
      [
        'no separator here',
        ' = Vân Mộng',
        '云梦 = ',
        `${'长'.repeat(GLOSSARY_MAX_SOURCE + 1)} = A`,
        `甲 = ${'a'.repeat(GLOSSARY_MAX_TARGET + 1)}`,
        '乙 = Ất 中',
        `丙 = Bính # ${'x'.repeat(81)}`,
        '丁 # note = Đinh',
        '戊 = Mậu',
      ].join('\n'),
    );
    expect(p.ok).toBe(false);
    expect(p.issues.map((i) => [i.line, i.kind])).toEqual([
      [1, 'no-separator'],
      [2, 'empty-source'],
      [3, 'empty-target'],
      [4, 'long-source'],
      [5, 'long-target'],
      [6, 'han-target'],
      [7, 'long-note'],
      [8, 'no-separator'],
    ]);
    expect(p.entries).toEqual([e('戊', 'Mậu')]);
  });

  it('caps the number of entries and the size of the text', () => {
    const many = Array.from({ length: GLOSSARY_MAX_ENTRIES + 1 }, (_, k) => `词${k} = Từ ${k}`).join('\n');
    const p = parseGlossary(many);
    expect(p.ok).toBe(false);
    expect(p.issues).toContainEqual({ line: 0, kind: 'too-many', severity: 'error' });
    const long = parseGlossary('甲 = A\n' + ' '.repeat(GLOSSARY_MAX_CHARS));
    expect(long.issues).toContainEqual({ line: 0, kind: 'too-long', severity: 'error' });
  });

  it('round-trips through serializeGlossary', () => {
    const entries = [e('云梦', 'Vân Mộng'), e('江澄', 'Giang Trừng', 'tên # nam = phụ')];
    expect(parseGlossary(serializeGlossary(entries)).entries).toEqual(entries);
    expect(serializeGlossary(entries)).toBe('云梦 = Vân Mộng\n江澄 = Giang Trừng # tên # nam = phụ');
  });
});

describe('sanitizeGlossary and mergeGlossaries', () => {
  it('drops malformed stored entries and keeps the last of a repeated term', () => {
    expect(
      sanitizeGlossary([
        e('甲', 'Giáp'),
        { source: '乙' },
        { source: '', target: 'x' },
        { source: '丙', target: '中文' },
        { source: '丁 = x', target: 'y' },
        'junk',
        null,
        { source: '甲', target: 'Giáp 2', note: 7 },
        { source: '戊', target: 'Mậu\nline', note: 'n' },
      ]),
    ).toEqual([e('甲', 'Giáp 2'), e('戊', 'Mậu line', 'n')]);
    expect(sanitizeGlossary('nope')).toEqual([]);
  });

  it('lets the site entries override the shared ones', () => {
    expect(mergeGlossaries([e('甲', 'A'), e('乙', 'B')], [e('乙', 'B2'), e('丙', 'C')])).toEqual([
      e('甲', 'A'),
      e('乙', 'B2'),
      e('丙', 'C'),
    ]);
  });
});

describe('selectGlossary', () => {
  const g = [e('云梦', 'Vân Mộng'), e('江澄', 'Giang Trừng'), e('云梦泽', 'Đầm Vân Mộng'), e('ABC', 'Ây Bê Xê')];

  it('keeps only the entries whose term is in the lines, in glossary order', () => {
    expect(selectGlossary(g, ['江澄来了', '去云梦'])).toEqual([g[0], g[1]]);
    expect(selectGlossary(g, ['没有'])).toEqual([]);
    expect(selectGlossary(undefined, ['云梦'])).toEqual([]);
    expect(selectGlossary(g, [])).toEqual([]);
  });

  it('gives an overlap to the longer term', () => {
    expect(selectGlossary(g, ['去云梦泽'])).toEqual([g[2]]);
    expect(selectGlossary(g, ['去云梦泽，再回云梦'])).toEqual([g[0], g[2]]);
  });

  it('matches full-width Latin, case and OCR gaps between Han characters', () => {
    expect(selectGlossary(g, ['ａｂｃ公司', '云 梦'])).toEqual([g[0], g[3]]);
  });

  it('keeps the most frequent terms above the cap', () => {
    expect(selectGlossary(g, ['江澄', '江澄', '云梦', 'abc', 'abc', 'abc'], 2)).toEqual([g[1], g[3]]);
  });
});

describe('formatGlossary', () => {
  it('puts the fixed header above one line per entry', () => {
    expect(GLOSSARY_HEADER).toBe(
      'GLOSSARY (set by the user): wherever a source term on the left appears in a line, translate it exactly as the ' +
        'Vietnamese on the right, with the same spelling and diacritics. These renderings override every other rule ' +
        'in this message, including the character table above if there is one. A note in brackets is only a hint. ' +
        'If a term is part of a longer word whose meaning is different, translate the longer word.',
    );
    expect(formatGlossary([e('云梦', 'Vân Mộng'), e('江澄', 'Giang Trừng', 'nam phụ')])).toBe(
      `${GLOSSARY_HEADER}\n- 云梦 = Vân Mộng\n- 江澄 = Giang Trừng (nam phụ)`,
    );
  });

  it('leaves the message alone without entries', () => {
    expect(withGlossary([], 'LINES')).toBe('LINES');
    expect(withGlossary([e('甲', 'Giáp')], 'LINES')).toBe(`${GLOSSARY_HEADER}\n- 甲 = Giáp\n\nLINES`);
  });
});

describe('checkGlossary', () => {
  const g = [e('云梦', 'Vân Mộng'), e('云梦泽', 'Đầm Vân Mộng'), e('兰', 'Lan'), e('师父', 'sư phụ')];

  it('lists translated lines whose source has a term but whose text lacks its rendering', () => {
    const r = checkGlossary(
      [
        { source: '去云梦', text: 'Đi Vân Mộng' },
        { source: '去云梦', text: 'Đi Vân Mông' },
        { source: '兰姐', text: 'Chị Lang' },
        { source: '师父好', text: 'Chào Sư Phụ' },
        { source: '云梦泽', text: 'Đầm Vân Mộng' },
        { source: '云梦', text: '' },
        { source: '云梦' },
        { source: '你好', text: 'Chào' },
      ],
      g,
    );
    // Case is ignored, diacritics are not, and "Lan" inside "Lang" does not count.
    expect(r.misses).toEqual([
      { index: 1, missing: [g[0]] },
      { index: 2, missing: [g[2]] },
    ]);
    expect(r.withTerms).toBe(5);
  });

  it('compares composed and decomposed Vietnamese alike', () => {
    const r = checkGlossary([{ source: '云梦', text: 'Vân Mộng'.normalize('NFD') }], g);
    expect(r.misses).toEqual([]);
  });

  it('checks only the lines `include` lets through', () => {
    const cues = [
      { source: '云梦', text: 'x' },
      { source: '云梦', text: 'y' },
    ];
    expect(checkGlossary(cues, g, (i) => i === 1).misses.map((m) => m.index)).toEqual([1]);
    expect(checkGlossary(cues, []).misses).toEqual([]);
  });
});
