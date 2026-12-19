import { describe, expect, it } from 'vitest';
import {
  advanceFade,
  duckStep,
  duckTarget,
  fadeLevel,
  HOLD_GAP_S,
  RESTORE_FADE_MS,
  TAIL_SHARE,
  tailLevel,
  UNDUCKED,
  type DuckLevel,
} from '../../lib/duck';

describe('tailLevel', () => {
  it('sits TAIL_SHARE of the way from the duck factor up to the user volume', () => {
    expect(TAIL_SHARE).toBe(0.4);
    expect(tailLevel(0.25)).toBeCloseTo(0.55);
    expect(tailLevel(0)).toBeCloseTo(0.4);
    expect(tailLevel(1)).toBe(1);
  });
});

describe('duckTarget', () => {
  const line = { end: 2, nextStart: 2 + HOLD_GAP_S - 0.1 };
  it('ducks while speaking, holds the tail while the line is on screen and across a short gap', () => {
    expect(duckTarget(true, null, 0)).toBe('duck');
    expect(duckTarget(true, line, 5)).toBe('duck');
    expect(duckTarget(false, line, 1.5)).toBe('tail');
    expect(duckTarget(false, line, 2.5)).toBe('tail');
    expect(duckTarget(false, line, line.nextStart)).toBe('full');
  });

  it('goes back to full after the line when the gap is HOLD_GAP_S or longer, or there is no next line', () => {
    expect(duckTarget(false, { end: 2, nextStart: 2 + HOLD_GAP_S }, 2)).toBe('full');
    expect(duckTarget(false, { end: 2, nextStart: undefined }, 2.1)).toBe('full');
    expect(duckTarget(false, { end: 2, nextStart: undefined }, 1.9)).toBe('tail');
    expect(duckTarget(false, null, 1)).toBe('full');
    expect(duckTarget(false, line, undefined)).toBe('full');
  });
});

describe('fades', () => {
  it('is linear over RESTORE_FADE_MS and ends exactly at its target', () => {
    const f = { from: 0.25, to: 1, at: 1000 };
    expect(fadeLevel(f, 1000)).toBe(0.25);
    expect(fadeLevel(f, 1000 + RESTORE_FADE_MS / 2)).toBeCloseTo(0.625);
    expect(fadeLevel(f, 1000 + RESTORE_FADE_MS)).toBe(1);
    expect(advanceFade({ level: 0.25, fade: f }, 1000 + RESTORE_FADE_MS)).toEqual({ level: 1, fade: null });
    expect(advanceFade({ level: 0.25, fade: f }, 1100).fade).toBe(f);
  });

  it('ducks at once, rises by a fade, keeps a running fade, and never lowers for the tail', () => {
    const ducked = duckStep(UNDUCKED, 'duck', 0.25, 0);
    expect(ducked).toEqual({ level: 0.25, fade: null });
    const rising = duckStep(ducked, 'tail', 0.25, 100);
    expect(rising.fade).toEqual({ from: 0.25, to: tailLevel(0.25), at: 100 });
    const later = duckStep(rising, 'tail', 0.25, 200);
    expect(later.fade).toBe(rising.fade);
    const there = duckStep(later, 'tail', 0.25, 100 + RESTORE_FADE_MS);
    expect(there).toEqual({ level: tailLevel(0.25), fade: null });
    // Line over: from the tail up to full.
    const up = duckStep(there, 'full', 0.25, 1000);
    expect(up.fade).toEqual({ from: tailLevel(0.25), to: 1, at: 1000 });
    // A new line in the middle of it: down at once.
    expect(duckStep(up, 'duck', 0.25, 1200)).toEqual({ level: 0.25, fade: null });
    // The user's volume in force (level 1): the tail does not pull it down.
    expect(duckStep(UNDUCKED, 'tail', 0.25, 0)).toEqual(UNDUCKED);
    const full: DuckLevel = duckStep(up, 'full', 0.25, 1000 + RESTORE_FADE_MS);
    expect(full).toEqual({ level: 1, fade: null });
  });
});
