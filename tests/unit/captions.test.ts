import { describe, expect, it } from 'vitest';
import {
  CaptionBuilder,
  buildCaptions,
  captionsToCues,
  closeCaption,
  emptyCaptionState,
  feedReading,
  isSubsequence,
  readingText,
  readingsToCues,
  sameCaption,
  voteText,
} from '../../lib/captions';
import { similarity } from '../../lib/similarity';

// Text pairs come from M0 OCR logs and the scans in fixtures/.
describe('sameCaption', () => {
  it('merges readings 0.92 similar (one character misread in a long line)', () => {
    const [a, b] = ['我在村里当了这么多年会计', '我在村理当了这么多年会计'];
    expect(similarity(a, b)).toBeCloseTo(0.92, 2);
    expect(sameCaption(a, b)).toBe(true);
  });

  it('splits readings 0.22 similar (two different lines)', () => {
    const [a, b] = ['老沈回来了', '他回来找我们索命了'];
    expect(similarity(a, b)).toBeCloseTo(0.22, 2);
    expect(sameCaption(a, b)).toBe(false);
  });

  it('merges two lines of the same length one character apart, below the ratio threshold', () => {
    // From the 16x run of scan-0.3.7: 拦住她 was read as 拦佳她.
    expect(similarity('拦佳她', '拦住她')).toBeCloseTo(0.67, 2);
    expect(sameCaption('拦佳她', '拦住她')).toBe(true);
    expect(sameCaption('是你', '是他')).toBe(true);
  });

  it('does not merge different lengths below the threshold: 没事吧 then 没事 are two lines', () => {
    expect(sameCaption('没事吧', '没事')).toBe(false);
  });

  it('does not merge same-length lines two characters apart, or single characters', () => {
    expect(sameCaption('拦住她', '挡住他')).toBe(false);
    expect(sameCaption('好', '不')).toBe(false);
    expect(sameCaption('好', '好')).toBe(true);
  });
});

describe('feedReading and closeCaption', () => {
  it('merges similar readings into one line and counts the reads', () => {
    const s = emptyCaptionState();
    feedReading(s, '我在村里当了这么多年会计', 1.0);
    feedReading(s, '我在村理当了这么多年会计', 1.2);
    feedReading(s, '我在村里当了这么多年会计', 1.4);
    expect(s.captions).toEqual([]);
    closeCaption(s, 2.0);
    expect(s.captions).toEqual([{ start: 1.0, end: 2.0, text: '我在村里当了这么多年会计', reads: 3 }]);
    expect(s.current).toBeNull();
  });

  it('splits dissimilar readings, ending the first line at the time of the second', () => {
    const s = emptyCaptionState();
    feedReading(s, '老沈回来了', 5.0);
    feedReading(s, '老沈回来了', 5.5);
    feedReading(s, '他回来找我们索命了', 6.0);
    closeCaption(s, 7.0);
    expect(s.captions).toEqual([
      { start: 5.0, end: 6.0, text: '老沈回来了', reads: 2 },
      { start: 6.0, end: 7.0, text: '他回来找我们索命了', reads: 1 },
    ]);
  });

  it('keeps the most frequent reading as the text', () => {
    const s = emptyCaptionState();
    for (const [t, vt] of [
      ['拦佳她', 0],
      ['拦住她', 0.1],
      ['拦住她', 0.2],
    ] as const)
      feedReading(s, t, vt);
    closeCaption(s, 0.5);
    expect(s.captions[0]).toMatchObject({ text: '拦住她', reads: 3 });
  });

  it('on a tie between readings of the same length keeps the reading seen first', () => {
    const s = emptyCaptionState();
    feedReading(s, '拦佳她', 0);
    feedReading(s, '拦住她', 0.1);
    closeCaption(s, 0.5);
    expect(s.captions[0]!.text).toBe('拦佳她');
  });

  // A-09: OCR inserted a character (拦住她 read as 拦佳住她). The fixtures only keep the voted text, so these
  // readings are hand-built.
  it('three readings 拦住她, 拦佳住她, 拦住她 give 拦住她', () => {
    const s = emptyCaptionState();
    feedReading(s, '拦住她', 0);
    feedReading(s, '拦佳住她', 0.1);
    feedReading(s, '拦住她', 0.2);
    closeCaption(s, 0.5);
    expect(s.captions).toEqual([{ start: 0, end: 0.5, text: '拦住她', reads: 3 }]);
  });

  it('one reading 拦住她 and one 拦佳住她 give 拦住她, in either order', () => {
    expect(
      buildCaptions(
        [
          { vt: 0, text: '拦住她' },
          { vt: 0.1, text: '拦佳住她' },
        ],
        0.5,
      )[0]!.text,
    ).toBe('拦住她');
    expect(
      buildCaptions(
        [
          { vt: 0, text: '拦佳住她' },
          { vt: 0.1, text: '拦住她' },
        ],
        0.5,
      )[0]!.text,
    ).toBe('拦住她');
  });

  it('compares new readings with the first reading of the line, not with the latest one', () => {
    const s = emptyCaptionState();
    feedReading(s, 'ABCD', 0);
    feedReading(s, 'ABCX', 0.1); // one off from ABCD: same line
    feedReading(s, 'ABXY', 0.2); // one off from ABCX but two off from ABCD (0.5 similar): new line
    closeCaption(s, 0.3);
    expect(s.captions.map((c) => c.text)).toEqual(['ABCD', 'ABXY']);
  });

  it('an empty reading ends the line at its time', () => {
    const s = emptyCaptionState();
    feedReading(s, '你说什么', 6.0);
    feedReading(s, '', 6.9);
    feedReading(s, '', 7.0);
    feedReading(s, '你说什么', 7.6);
    closeCaption(s, 8.0);
    expect(s.captions).toEqual([
      { start: 6.0, end: 6.9, text: '你说什么', reads: 1 },
      { start: 7.6, end: 8.0, text: '你说什么', reads: 1 },
    ]);
  });

  it('drops a one-character line seen for under 0.4 s', () => {
    const s = emptyCaptionState();
    feedReading(s, '元', 10.0);
    feedReading(s, '', 10.3);
    expect(s.captions).toEqual([]);
    expect(s.current).toBeNull();
  });

  it('keeps a one-character line seen for 0.4 s or more (the 元 line of the 8x run lasted 0.6 s)', () => {
    const s = emptyCaptionState();
    feedReading(s, '元', 131.8);
    feedReading(s, '', 132.4);
    feedReading(s, '好', 140.0);
    closeCaption(s, 140.4);
    expect(s.captions.map((c) => c.text)).toEqual(['元', '好']);
  });

  it('keeps a two-character line however short', () => {
    const s = emptyCaptionState();
    feedReading(s, '结账', 45.7);
    closeCaption(s, 45.8);
    expect(s.captions).toHaveLength(1);
  });

  it('closeCaption with no open line does nothing', () => {
    const s = emptyCaptionState();
    closeCaption(s, 1);
    expect(s).toEqual(emptyCaptionState());
  });
});

describe('readingText', () => {
  it('trims and joins the segments of a frame in order', () => {
    expect(readingText([{ text: ' 门槛高 ' }, { text: '您推我抬' }])).toBe('门槛高您推我抬');
    expect(readingText([])).toBe('');
  });
});

describe('CaptionBuilder, buildCaptions, readingsToCues', () => {
  const readings = [
    { vt: 1.2, text: '里面办喜事' },
    { vt: 1.5, text: '里面办喜事' },
    { vt: 2.0, text: '你送我进去' },
    { vt: 2.4, text: '你送我进' },
    { vt: 3.6, text: '' },
    { vt: 4.0, text: '人' },
    { vt: 4.1, text: '' },
  ];

  it('builds lines incrementally and exposes the closed ones', () => {
    const b = new CaptionBuilder();
    b.feed('里面办喜事', 1.2);
    expect(b.captions).toEqual([]);
    b.feed('你送我进去', 2.0);
    expect(b.captions.map((c) => c.text)).toEqual(['里面办喜事']);
    expect(b.close(3.6).map((c) => c.text)).toEqual(['里面办喜事', '你送我进去']);
  });

  // 你送我进去 and 你送我进 are read once each: a tie. The shorter one lacks the last character (a mid-fade
  // reading), so the longer one wins.
  it('turns a stream of readings into lines', () => {
    expect(buildCaptions(readings, 5)).toEqual([
      { start: 1.2, end: 2.0, text: '里面办喜事', reads: 2 },
      { start: 2.0, end: 3.6, text: '你送我进去', reads: 2 },
    ]);
  });

  it('turns a stream of readings into cues of the shared data contract', () => {
    expect(readingsToCues(readings, 5)).toEqual([
      { start: 1.2, end: 2.0, source: '里面办喜事' },
      { start: 2.0, end: 3.6, source: '你送我进去' },
    ]);
    expect(captionsToCues([])).toEqual([]);
  });
});

describe('voteText', () => {
  it('takes the most frequent reading, longer or shorter', () => {
    expect(
      voteText(
        new Map([
          ['拦住她', 1],
          ['拦佳住她', 2],
        ]),
      ),
    ).toBe('拦佳住她');
    expect(
      voteText(
        new Map([
          ['拦佳住她', 1],
          ['拦住她', 2],
        ]),
      ),
    ).toBe('拦住她');
  });

  it('on a tie keeps the longer reading when the shorter lacks characters at the start or end', () => {
    for (const order of [
      ['别只押我', '别只押'],
      ['别只押', '别只押我'],
      ['只押我', '别只押我'],
    ])
      expect(voteText(new Map(order.map((t) => [t, 1]))), order.join(' / ')).toBe(order.find((t) => t.length === 4));
  });

  it('on a tie takes the shorter reading when the longer has characters inserted in the middle', () => {
    expect(
      voteText(
        new Map([
          ['拦住她', 1],
          ['拦佳住她', 1],
        ]),
      ),
    ).toBe('拦住她');
  });

  it('on a tie takes the shorter reading only when it is the longer one with characters deleted', () => {
    expect(
      voteText(
        new Map([
          ['拦佳住她', 1],
          ['拦住她', 1],
        ]),
      ),
    ).toBe('拦住她');
    // 没事 is not 拦佳住她 minus some characters: keep the reading seen first.
    expect(
      voteText(
        new Map([
          ['拦佳住她', 1],
          ['没事', 1],
        ]),
      ),
    ).toBe('拦佳住她');
  });

  it('throws on an empty vote', () => {
    expect(() => voteText(new Map())).toThrow();
  });
});

describe('isSubsequence', () => {
  it('is true when deleting characters from the longer string gives the shorter one', () => {
    expect(isSubsequence('拦住她', '拦佳住她')).toBe(true);
    expect(isSubsequence('', '拦住她')).toBe(true);
    expect(isSubsequence('拦住她', '拦住她')).toBe(true);
    expect(isSubsequence('住拦她', '拦佳住她')).toBe(false);
    expect(isSubsequence('拦住她', '拦住')).toBe(false);
  });
});
