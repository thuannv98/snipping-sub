import { describe, expect, it } from 'vitest';
import { cueIndexAt, cuesAt, prepareCues } from '../../lib/cue-lookup';
import type { Cue } from '../../lib/types';

const cue = (start: number, end: number, text = `${start}`): Cue => ({ start, end, source: text, text });

describe('prepareCues', () => {
  it('sorts by start without modifying the input and drops cues with invalid times', () => {
    const input = [cue(5, 6), cue(1, 2), cue(3, 3), cue(NaN, 4), cue(7, Infinity), cue(2, 2.5)];
    const out = prepareCues(input);
    expect(out.map((c) => c.start)).toEqual([1, 2, 5]);
    expect(input[0]!.start).toBe(5);
  });
});

describe('cueIndexAt', () => {
  const cues = prepareCues([cue(1, 3), cue(4, 6), cue(6, 7), cue(10, 12)]);

  it('finds the cue covering the time, start inclusive and end exclusive', () => {
    expect(cueIndexAt(cues, 1)).toBe(0);
    expect(cueIndexAt(cues, 2.999)).toBe(0);
    expect(cueIndexAt(cues, 4)).toBe(1);
    expect(cueIndexAt(cues, 6)).toBe(2);
    expect(cueIndexAt(cues, 11)).toBe(3);
  });

  it('returns -1 before the first cue, in gaps and after the last cue', () => {
    expect(cueIndexAt(cues, 0)).toBe(-1);
    expect(cueIndexAt(cues, 3)).toBe(-1);
    expect(cueIndexAt(cues, 8.5)).toBe(-1);
    expect(cueIndexAt(cues, 12)).toBe(-1);
    expect(cueIndexAt(cues, 99)).toBe(-1);
  });

  it('handles an empty list and non-finite times', () => {
    expect(cueIndexAt([], 1)).toBe(-1);
    expect(cueIndexAt(cues, NaN)).toBe(-1);
  });

  it('with overlapping cues, prefers the later one and falls back to a longer earlier one', () => {
    const o = prepareCues([cue(0, 10, 'long'), cue(2, 3, 'short')]);
    expect(o[cueIndexAt(o, 2.5)]!.text).toBe('short');
    expect(o[cueIndexAt(o, 5)]!.text).toBe('long');
  });

  it('agrees with a linear scan on a long random list', () => {
    const list: Cue[] = [];
    let t = 0;
    for (let i = 0; i < 500; i++) {
      t += Math.random() * 2;
      const start = t;
      t += 0.2 + Math.random() * 3;
      list.push(cue(start, t));
    }
    const sorted = prepareCues(list);
    for (let k = 0; k < 2000; k++) {
      const at = Math.random() * (t + 2) - 1;
      const linear = sorted.findIndex((c) => c.start <= at && at < c.end);
      expect(cueIndexAt(sorted, at)).toBe(linear);
    }
  });
});

describe('cuesAt', () => {
  it('gives the one cue on screen when cues do not overlap, the same as cueIndexAt', () => {
    const cues = prepareCues([cue(1, 3), cue(4, 6), cue(6, 7), cue(10, 12)]);
    for (const t of [0, 1, 2.999, 3, 4, 6, 8.5, 11, 12, 99]) {
      const i = cueIndexAt(cues, t);
      expect(cuesAt(cues, t), `at ${t}`).toEqual(i < 0 ? [] : [i]);
    }
    expect(cuesAt([], 1)).toEqual([]);
    expect(cuesAt(cues, NaN)).toEqual([]);
  });

  it('lists every cue on screen in start order, a long one that started long ago included', () => {
    const list = [cue(0, 100, 'sign')];
    for (let k = 0; k < 40; k++) list.push(cue(1 + 2 * k, 2 + 2 * k, `line ${k}`));
    list.push(cue(50.5, 51.5, 'other'));
    const cues = prepareCues(list);
    expect(cuesAt(cues, 51).map((i) => cues[i]!.text)).toEqual(['sign', 'other', 'line 25']);
    expect(cuesAt(cues, 52).map((i) => cues[i]!.text)).toEqual(['sign']);
    expect(cuesAt(cues, 100)).toEqual([]);
  });

  it('keeps the file order of cues with the same start', () => {
    const cues = prepareCues([cue(1, 4, 'a'), cue(1, 3, 'b'), cue(1, 4, 'c')]);
    expect(cuesAt(cues, 2).map((i) => cues[i]!.text)).toEqual(['a', 'b', 'c']);
    expect(cuesAt(cues, 3.5).map((i) => cues[i]!.text)).toEqual(['a', 'c']);
  });

  it('agrees with a linear scan on a long random list with overlaps', () => {
    const list: Cue[] = [];
    for (let i = 0; i < 400; i++) {
      const start = Math.random() * 300;
      list.push(cue(start, start + 0.2 + Math.random() * (Math.random() < 0.05 ? 60 : 4)));
    }
    const sorted = prepareCues(list);
    for (let k = 0; k < 2000; k++) {
      const at = Math.random() * 320 - 5;
      const linear = sorted.flatMap((c, i) => (c.start <= at && at < c.end ? [i] : []));
      expect(cuesAt(sorted, at)).toEqual(linear);
    }
  });
});
