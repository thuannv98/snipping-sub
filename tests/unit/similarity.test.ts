import { describe, expect, it } from 'vitest';
import { similarity } from '../../lib/similarity';

// Pairs taken from M0 OCR logs (formerly spike-tests/sim-test.ts).
describe('similarity', () => {
  it.each([
    ['看来他已经在这里吸收了不少怨气', '看来他配经在这里吸收了不少怨气', 0.93],
    ['我在村里当了这么多年会计', '我在村理当了这么多年会计', 0.92],
    ['老沈回来了', '他回来找我们索命了', 0.22],
    ['没事吧', '没事', 0.67],
    ['好', '好', 1],
  ])('%s | %s -> %d', (a, b, want) => {
    expect(similarity(a, b)).toBeCloseTo(want, 2);
  });

  it('is 0 for an empty string, unless both are empty', () => {
    expect(similarity('', '好')).toBe(0);
    expect(similarity('', '')).toBe(1);
  });
});
