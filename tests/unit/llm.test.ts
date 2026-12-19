import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { badOutput, buildBatchMessage, parseBatch } from '../../lib/llm';

// badOutput returns English reason codes and buildBatchMessage English headings since A-04 (owner's rule: prompts
// and code in English, the model is still told to answer in Vietnamese).

/** fixtures/batch-translate-55-lines.txt: `#`, start, end, reads, source, LLM output, Chrome output, timings. */
function batchFixture(): { zh: string; vi: string }[] {
  const text = readFileSync(new URL('../../fixtures/batch-translate-55-lines.txt', import.meta.url), 'utf8');
  return text
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((f) => /^\d+$/.test(f[0] ?? ''))
    .map((f) => ({ zh: f[4]!, vi: f[5]! }));
}

describe('parseBatch', () => {
  it('reads back the 55-line batch answer from the fixture', () => {
    const lines = batchFixture();
    expect(lines).toHaveLength(55);
    const answer = lines.map((l, i) => `${i + 1}. ${l.vi}`).join('\n');
    const got = parseBatch(answer);
    expect(got.size).toBe(55);
    expect(got.get(1)).toBe('Trong đó đang làm hỷ sự.');
    expect(got.get(55)).toBe('Tẩm độc phong hầu Thiên Cơ Ẩm.');
    expect([...got.values()]).toEqual(lines.map((l) => l.vi));
  });

  it('accepts ".", ")", ":" and "-" after the number, with spaces around', () => {
    const got = parseBatch('1. một\n  2) hai\n3: ba\n4 - bốn\n5.   năm  ');
    expect([...got.entries()]).toEqual([
      [1, 'một'],
      [2, 'hai'],
      [3, 'ba'],
      [4, 'bốn'],
      [5, 'năm'],
    ]);
  });

  it('ignores lines without a number, keeps empty and "-" translations, and the last of duplicate numbers wins', () => {
    const got = parseBatch('Đây là bản dịch:\n\n7. -\n8.\n9. cũ\n9. mới\nkhông số');
    expect([...got.entries()]).toEqual([
      [7, '-'],
      [8, ''],
      [9, 'mới'],
    ]);
  });

  it('returns nothing for empty input', () => {
    expect(parseBatch('').size).toBe(0);
  });

  it('parses CRLF and bare CR line endings', () => {
    const expected = [
      [1, 'một'],
      [2, 'hai'],
      [3, 'ba'],
    ];
    expect([...parseBatch('1. một\r\n2. hai\r\n3. ba\r\n').entries()]).toEqual(expected);
    expect([...parseBatch('1. một\r2. hai\r3. ba').entries()]).toEqual(expected);
  });
});

describe('badOutput', () => {
  it('accepts every Vietnamese line of the fixture', () => {
    for (const l of batchFixture()) expect(badOutput(l.vi), l.vi).toBeNull();
  });

  it('flags empty output', () => {
    expect(badOutput('')).toBe('empty');
    expect(badOutput('  \n')).toBe('empty');
  });

  it('flags leftover Chinese characters', () => {
    expect(badOutput('里面办喜事')).toBe('han-chars');
    expect(badOutput('Chưởng quầy 沈 tới rồi')).toBe('han-chars');
  });

  it('flags tags such as <tool_call>', () => {
    expect(badOutput('<tool_call>')).toBe('markup');
    expect(badOutput('xin chào </b>')).toBe('markup');
    expect(badOutput('a <b')).toBe('markup');
  });

  it('flags English lines (B-04)', () => {
    for (const en of ['Two days later', 'What are you doing', 'two days later.', "I don't know", 'Stop him!'])
      expect(badOutput(en), en).toBe('english');
  });

  it('does not flag short Vietnamese, names or laughter as English', () => {
    for (const vi of [
      'Anh ta',
      'Sao',
      'Ok',
      'Thiên Cơ Ẩm',
      'Ha ha ha',
      'Huệ Nương!',
      'Do anh',
      'Can ca',
      'OK, đi thôi',
    ])
      expect(badOutput(vi), vi).toBeNull();
  });

  it('flags no line of the LLM column of the 55-line fixture as English', () => {
    const flagged = batchFixture().filter((l) => badOutput(l.vi) === 'english');
    expect(flagged).toEqual([]);
  });

  it('does not flag a lone "<" or the "-" placeholder', () => {
    expect(badOutput('1 < 2')).toBeNull();
    expect(badOutput('-')).toBeNull();
  });
});

describe('buildBatchMessage', () => {
  it('numbers the lines from firstNumber and leaves out an empty glossary', () => {
    expect(buildBatchMessage('  ', [], ['里面办喜事', '你送我进去'], 1)).toBe(
      'LINES TO TRANSLATE:\n1. 里面办喜事\n2. 你送我进去',
    );
  });

  it('includes the glossary and the previously translated lines', () => {
    expect(buildBatchMessage(' 沈 = Thẩm \n', [{ zh: '怎么了', vi: 'Sao thế ạ?' }], ['没什么盖头滑了'], 10)).toBe(
      'NAME GLOSSARY:\n沈 = Thẩm\n\n' +
        'CONTEXT (the lines just before this passage, already translated; do not translate them again):\n' +
        '> 怎么了 => Sao thế ạ?\n\n' +
        'LINES TO TRANSLATE:\n10. 没什么盖头滑了',
    );
  });

  it('round-trips with parseBatch: the numbers sent are the numbers read back', () => {
    const msg = buildBatchMessage('', [], ['甲', '乙', '丙'], 20);
    const listed = msg.split('LINES TO TRANSLATE:\n')[1]!;
    expect([...parseBatch(listed).keys()]).toEqual([20, 21, 22]);
  });
});
