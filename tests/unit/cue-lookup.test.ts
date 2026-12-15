import { describe, expect, it } from 'vitest';
import { cueIndexAt, prepareCues } from '../../lib/cue-lookup';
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
