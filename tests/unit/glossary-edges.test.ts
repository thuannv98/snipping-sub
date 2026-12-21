// Edge cases of glossary matching (lib/glossary.ts) beyond glossary.test.ts: overlapping and nested terms, OCR gaps,
// line boundaries, whole-word renderings, the shared/site merge, and the text form round trip.

import { describe, expect, it } from 'vitest';
import {
  checkGlossary,
  GLOSSARY_MAX_ENTRIES,
  mergeGlossaries,
  parseGlossary,
  sanitizeGlossary,
  selectGlossary,
  serializeGlossary,
  type GlossaryEntry,
} from '../../lib/glossary';

const e = (source: string, target: string, note?: string): GlossaryEntry =>
  note ? { source, target, note } : { source, target };

describe('selectGlossary: which terms a call carries', () => {
  const g = [e('云', 'Vân'), e('云梦', 'Vân Mộng'), e('云梦泽', 'Đầm Vân Mộng'), e('梦泽', 'Mộng Trạch')];

  it.each([
    ['云梦泽', [2]],
    ['云梦', [1]],
    ['云', [0]],
    ['梦泽', [3]],
    // 云梦泽 claims the first three; the trailing 云 is free.
    ['云梦泽云', [0, 2]],
    // Each line is matched on its own: a term split across two lines is not found.
    ['xx云|梦yy', [0]],
    ['云云云', [0]],
    ['', []],
  ])('%s carries %j', (line, picked) => {
    const sources = line.split('|');
    expect(selectGlossary(g, sources)).toEqual(picked.map((k) => g[k]));
  });

  it.each([
    ['a single space', '云 梦'],
    ['several spaces', '云   梦'],
    ['an ideographic space', '云　梦'],
    ['a tab', '云\t梦'],
  ])('finds a term read with %s between its Han characters', (_name, line) => {
    expect(selectGlossary([e('云梦', 'Vân Mộng')], [line])).toEqual([e('云梦', 'Vân Mộng')]);
  });

  it('finds a term given with a space in the glossary in a line read without one', () => {
    expect(selectGlossary([e('云 梦', 'Vân Mộng')], ['去云梦'])).toEqual([e('云 梦', 'Vân Mộng')]);
  });

  it('keeps a space between Latin words, so "a b" is not "ab"', () => {
    expect(selectGlossary([e('ab', 'X')], ['a b'])).toEqual([]);
    expect(selectGlossary([e('a b', 'X')], ['A  B'])).toEqual([e('a b', 'X')]);
  });

  it('counts frequency across all the lines of a call when capping', () => {
    const many = [e('甲', 'Giáp'), e('乙', 'Ất'), e('丙', 'Bính')];
    // 丙 appears 3 times over three lines, 甲 twice in one line, 乙 once.
    expect(selectGlossary(many, ['丙', '甲甲丙', '乙丙'], 2)).toEqual([many[0], many[2]]);
    expect(selectGlossary(many, ['丙'], 0)).toEqual([]);
  });

  it('never carries the same entry twice and keeps glossary order', () => {
    const got = selectGlossary(g, ['云梦泽', '云梦', '云', '梦泽', '云梦泽']);
    expect(got).toEqual(g);
  });
});

describe('checkGlossary: whole-word renderings', () => {
  const lan = [e('兰', 'Lan')];
  const check = (text: string) => checkGlossary([{ source: '兰来了', text }], lan).misses.length === 0;

  it.each([
    ['Lan đến rồi', true],
    ['Đến rồi, Lan', true],
    ['Lan, đến rồi', true],
    ['"Lan" đến rồi', true],
    ['(Lan) đến', true],
    ['LAN đến', true],
    ['Lang đến', false],
    ['Lán đến', false],
    ['Lan1 đến', false],
    ['Lang và Lan đến', true],
    ['Alan đến', false],
    ['', true], // not dialogue: skipped, never a miss
  ])('%j holds the rendering: %s', (text, ok) => {
    expect(check(text)).toBe(ok);
  });

  it('a rendering of several words matches across a run of spaces but not across a line break', () => {
    const g = [e('云梦', 'Vân Mộng')];
    expect(checkGlossary([{ source: '云梦', text: 'Vân   Mộng' }], g).misses).toEqual([]);
    // A two-line cue text: the newline is whitespace, read as a single space.
    expect(checkGlossary([{ source: '云梦', text: 'Vân\nMộng' }], g).misses).toEqual([]);
  });

  it('a rendering with a combining mark after it is not a whole word', () => {
    // "Lan" followed by a combining acute accent (NFD form of "Lán").
    expect(checkGlossary([{ source: '兰', text: 'Lań đến' }], lan).misses).toHaveLength(1);
  });

  it('lists only the entries missing, in glossary order, once each', () => {
    const g = [e('甲', 'Giáp'), e('乙', 'Ất'), e('丙', 'Bính')];
    const r = checkGlossary([{ source: '丙乙甲丙', text: 'Giáp' }], g);
    expect(r.misses).toEqual([{ index: 0, missing: [g[1], g[2]] }]);
    expect(r.withTerms).toBe(1);
  });
});

describe('mergeGlossaries', () => {
  const shared = Array.from({ length: GLOSSARY_MAX_ENTRIES }, (_, k) => e(`共${k}`, `Chung ${k}`));

  it('a site entry for a term in the shared table replaces it in place', () => {
    const got = mergeGlossaries(shared, [e('共5', 'Riêng')]);
    expect(got).toHaveLength(GLOSSARY_MAX_ENTRIES);
    expect(got[5]).toEqual(e('共5', 'Riêng'));
  });

  it('matches terms across tables the way matching does (case, full width, OCR gaps)', () => {
    expect(mergeGlossaries([e('ABC', 'A'), e('云梦', 'B')], [e('ａｂｃ', 'A2'), e('云 梦', 'B2')])).toEqual([
      e('ａｂｃ', 'A2'),
      e('云 梦', 'B2'),
    ]);
  });

  // The site's table overrides the shared one, also under the cap: a full shared table must not crowd out site terms.
  it('keeps the site entries when the shared table is full', () => {
    const got = mergeGlossaries(shared, [e('本站', 'Trang này')]);
    expect(got).toContainEqual(e('本站', 'Trang này'));
    expect(got.length).toBeLessThanOrEqual(GLOSSARY_MAX_ENTRIES);
  });

  it('with a full shared table, an override stays in place and a site-only term drops the last shared one', () => {
    const got = mergeGlossaries(shared, [e('共5', 'Riêng'), e('本站', 'Trang này')]);
    expect(got).toHaveLength(GLOSSARY_MAX_ENTRIES);
    expect(got[5]).toEqual(e('共5', 'Riêng'));
    expect(got[GLOSSARY_MAX_ENTRIES - 1]).toEqual(e('本站', 'Trang này'));
    expect(got).not.toContainEqual(shared[GLOSSARY_MAX_ENTRIES - 1]);
    expect(got).toContainEqual(shared[GLOSSARY_MAX_ENTRIES - 2]);
  });
});

describe('text form round trip', () => {
  const tricky = [
    e('云梦', 'Vân Mộng'),
    e('A-B', 'X'),
    e('甲', 'Giáp = Ất'),
    e('乙', '-> mũi tên'),
    e('丙', 'Bính', 'ghi # chú = có dấu'),
    e('ＡＢＣ', 'Ây Bê Xê'),
    e('丁 戊', 'Đinh Mậu'),
    e('己', '→ Kỷ ⇒'),
  ];

  it('sanitize, serialize, parse gives the same entries with no issue', () => {
    const clean = sanitizeGlossary(tricky);
    expect(clean).toEqual(tricky);
    const p = parseGlossary(serializeGlossary(clean));
    expect(p.issues).toEqual([]);
    expect(p.entries).toEqual(clean);
  });

  it('parse of a hand-typed text, serialized and parsed again, is stable', () => {
    const typed = '  云梦=>Vân Mộng#nam chính \r\n\r\n# bỏ qua\n江澄\tGiang Trừng\n云 梦 → Vân Mộng 2\n甲 ＝ Giáp ＃ n';
    const once = parseGlossary(typed);
    expect(once.ok).toBe(true);
    const twice = parseGlossary(serializeGlossary(once.entries));
    expect(twice.entries).toEqual(once.entries);
    expect(twice.issues).toEqual([]);
    expect(once.entries).toEqual([e('云 梦', 'Vân Mộng 2'), e('江澄', 'Giang Trừng'), e('甲', 'Giáp', 'n')]);
  });

  it('stored entries a typed text could never produce are dropped, not reshaped', () => {
    expect(
      sanitizeGlossary([
        e('a#b', 'x'),
        e('a', 'x#y'),
        e('a=b', 'x'),
        e('a→b', 'x'),
        e('a\tb', 'x'),
        e('x'.repeat(33), 'y'),
        e('y', 'z'.repeat(65)),
      ]),
    ).toEqual([e('a b', 'x')]); // a tab inside a stored field is cleaned to a space first, like a typed one
  });
});
