import { describe, expect, it } from 'vitest';
import {
  buildCastMessage,
  CAST_MAX_ADDRESS,
  CAST_MAX_MEMBERS,
  CAST_MAX_SOURCE_CHARS,
  CAST_SYSTEM,
  formatCast,
  parseCast,
  withCast,
} from '../../lib/cast';
import type { Cast } from '../../lib/types';

const HAN = /[㐀-鿿豈-﫿]/;

describe('CAST_SYSTEM (B-05)', () => {
  it('holds no example from a specific film: no Chinese text at all, only placeholder names', () => {
    expect(CAST_SYSTEM).not.toMatch(HAN);
    // The only stand-ins for characters are the single letters A and B.
    const capitalised = new Set(CAST_SYSTEM.match(/\b[A-Z][a-z]*\b/g));
    for (const w of capitalised)
      expect([
        'A',
        'B',
        'You',
        'Return',
        'Chinese',
        'Vietnamese',
        'English',
        'Choose',
        'List',
        'Include',
        'The',
        'If',
        'OCR',
        'JSON',
      ]).toContain(w);
  });

  it('asks for the shape parseCast reads, with the caps it enforces', () => {
    expect(CAST_SYSTEM).toContain('{"characters":[{"name":"","gender":"","role":""}]');
    expect(CAST_SYSTEM).toContain('"address":[{"from":"","to":"","relation":"","self":"","other":""}]');
    expect(CAST_SYSTEM).toContain(`at most ${CAST_MAX_MEMBERS}`);
    expect(CAST_SYSTEM).toContain(`at most ${CAST_MAX_ADDRESS}`);
  });

  it('the block sent with each batch adds no Chinese of its own', () => {
    const block = formatCast({
      members: [{ name: 'A', gender: 'male', role: 'elder' }, { name: 'B' }],
      address: [{ from: 'A', to: 'B', relation: 'student', self: 'ta', other: 'con' }],
    });
    expect(block).not.toMatch(HAN);
  });
});

describe('buildCastMessage', () => {
  it('sends each line once, in order, without repeats in a row or blank lines', () => {
    expect(buildCastMessage(['你好', '你好', ' ', '走吧\n快点', '你好'])).toBe(
      'SUBTITLES OF THE EPISODE:\n你好\n走吧 快点\n你好',
    );
  });

  it('caps the source text', () => {
    const lines = Array.from({ length: 5000 }, (_, k) => `第${k}句话说得很长很长`);
    const msg = buildCastMessage(lines);
    expect(msg.length).toBeLessThanOrEqual(CAST_MAX_SOURCE_CHARS + 40);
    expect(msg).toContain('第0句');
    expect(msg).not.toContain('第4999句');
  });
});

describe('parseCast', () => {
  const good = {
    characters: [
      { name: '甲', gender: 'Male', role: 'master' },
      { name: '乙', gender: 'female' },
    ],
    address: [
      { from: '甲', to: '乙', relation: 'disciple', self: 'ta', other: 'con' },
      { from: '乙', to: '甲', self: 'con', other: 'sư phụ' },
    ],
  };

  it('reads a clean reply, a fenced one and one with text around it', () => {
    const want: Cast = {
      members: [
        { name: '甲', gender: 'male', role: 'master' },
        { name: '乙', gender: 'female' },
      ],
      address: [
        { from: '甲', to: '乙', relation: 'disciple', self: 'ta', other: 'con' },
        { from: '乙', to: '甲', self: 'con', other: 'sư phụ' },
      ],
    };
    const json = JSON.stringify(good);
    expect(parseCast(json)).toEqual(want);
    expect(parseCast('```json\n' + json + '\n```')).toEqual(want);
    expect(parseCast(`Here is the table:\n${json}\nHope it helps.`)).toEqual(want);
  });

  it('says why a reply is unusable', () => {
    expect(parseCast('no table')).toBe('no-json');
    expect(parseCast('{"characters": [')).toBe('no-json');
    expect(parseCast('{"characters": [}')).toBe('bad-json');
    expect(parseCast('[1, 2]')).toBe('no-json');
    expect(parseCast('{"characters": []}')).toBe('empty');
    expect(parseCast('{"characters": [{"name": ""}, {"gender": "male"}, 3, null]}')).toBe('empty');
  });

  it('drops entries that do not fit, keeps the rest', () => {
    const got = parseCast(
      JSON.stringify({
        characters: [
          { name: '甲', gender: 'robot', role: 'x'.repeat(41), extra: 'ignored' },
          { name: '甲', gender: 'female' }, // duplicate name
          { name: 'n'.repeat(17) }, // name too long
          { name: 42 },
          { name: '乙\n丙' }, // line break folded
        ],
        address: [
          { from: '甲', to: '丁', self: 'ta', other: 'ngươi' }, // unknown name
          { from: '甲', to: '甲', self: 'ta', other: 'ngươi' }, // to itself
          { from: '甲', to: '乙 丙', self: '我', other: 'ngươi' }, // Chinese pronoun
          { from: '甲', to: '乙 丙', self: 'ta', other: '' }, // missing pronoun
          { from: '甲', to: '乙 丙', self: 'ta', other: 'a/b' }, // separator
          { from: '甲', to: '乙 丙', self: 'ta', other: 'ngươi', relation: 'servant' },
          { from: '甲', to: '乙 丙', self: 'tôi', other: 'cô' }, // duplicate pair
        ],
      }),
    );
    expect(got).toEqual({
      members: [{ name: '甲' }, { name: '乙 丙' }],
      address: [{ from: '甲', to: '乙 丙', relation: 'servant', self: 'ta', other: 'ngươi' }],
    });
  });

  it('caps the number of characters and pairs', () => {
    const names = Array.from({ length: 30 }, (_, k) => `人${k}`);
    const got = parseCast(
      JSON.stringify({
        characters: names.map((name) => ({ name })),
        address: names.flatMap((a) => names.map((b) => ({ from: a, to: b, self: 'tôi', other: 'anh' }))),
      }),
    ) as Cast;
    expect(got.members).toHaveLength(CAST_MAX_MEMBERS);
    expect(got.address).toHaveLength(CAST_MAX_ADDRESS);
  });

  it('a missing or malformed address list still gives the characters', () => {
    expect(parseCast('{"characters":[{"name":"甲"}],"address":"none"}')).toEqual({
      members: [{ name: '甲' }],
      address: [],
    });
  });
});

describe('formatCast and withCast', () => {
  const cast: Cast = {
    members: [
      { name: '甲', gender: 'male', role: 'master' },
      { name: '乙', gender: 'unknown' },
    ],
    address: [{ from: '乙', to: '甲', self: 'con', other: 'sư phụ' }],
  };

  it('lists the characters and the forms of address', () => {
    expect(formatCast(cast)).toBe(
      [
        'CHARACTERS (guessed from the whole episode beforehand; follow the dialogue where it disagrees):',
        '- 甲 (male, master)',
        '- 乙',
        'FORMS OF ADDRESS (speaker -> listener: what the speaker calls themself / what the speaker calls the listener):',
        '- 乙 -> 甲: con / sư phụ',
      ].join('\n'),
    );
  });

  it('re-checks fields from storage: no line breaks, nothing overlong', () => {
    const block = formatCast({
      members: [{ name: '甲\n1. x', role: 'r\n2. y' }],
      address: [{ from: '甲', to: '乙', self: 'x'.repeat(100), other: 'anh' }],
    });
    expect(block.split('\n')).toEqual([expect.stringMatching(/^CHARACTERS/), '- 甲 1. x (r 2. y)']);
    expect(block).not.toContain('FORMS OF ADDRESS');
  });

  it('puts the block in front, or leaves the message alone without a cast', () => {
    expect(withCast(cast, 'LINES TO TRANSLATE:\n1. 你好')).toMatch(
      /^CHARACTERS [\s\S]*\n\nLINES TO TRANSLATE:\n1\. 你好$/,
    );
    expect(withCast(undefined, 'x')).toBe('x');
    expect(withCast({ members: [], address: [] }, 'x')).toBe('x');
  });
});
