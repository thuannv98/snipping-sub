// Ducking decisions for dubbing (B-11): how loud the original audio is around a dubbed line. Pure: no DOM, no
// timers. The driver (lib/dub-driver.ts) feeds it the scheduler's state and the clocks, and writes the result to the
// video as a factor of the user's volume (1 = the user's volume, untouched).
//
// The second listening test (18/12/2026) found the Vietnamese voice often ends before the original line does; the
// original then jumped back to full volume for the rest of its line. So the volume follows the line on screen, not
// only the voice:
//
//   voice speaking                               -> `duck` at once (also cutting a fade short)
//   voice done, its line still on screen         -> rise to the tail level, `tailLevel(duck)`
//   line ended, next line within HOLD_GAP_S      -> stay at the tail level across the gap
//   line ended, no next line close behind        -> rise to the user's volume (factor 1)
//
// Every rise is a linear fade over RESTORE_FADE_MS of wall time; every drop is immediate. A rise never lowers the
// volume: a target below the current level (the tail while the user's own volume is in force) holds where it is.
// Line times are on the scheduler's display clock (video time plus the overlay's lead), so HOLD_GAP_S is in video
// seconds and follows the playback rate, while fades are wall time.
//
// All three numbers are provisional, to be tuned by ear.

/** Share of the way from `duck` up to the user's volume that the tail level sits at. Provisional. */
export const TAIL_SHARE = 0.4;
/**
 * If the next line starts less than this (video seconds) after the read line ends, the volume stays at the tail level
 * across the gap instead of fading up and straight back down. Provisional.
 */
export const HOLD_GAP_S = 1.0;
/** Wall milliseconds a rise in volume (to the tail level or to the user's volume) takes. Provisional. */
export const RESTORE_FADE_MS = 600;
/** Volume writes per fade: the driver steps the fade every RESTORE_FADE_MS / FADE_STEPS. */
export const FADE_STEPS = 6;

/**
 * The tail level for a duck factor: `duck + (1 - duck) * TAIL_SHARE`, so 0.55 for the default duck of 0.25. Held
 * while the line the voice has finished is still on screen, and across short gaps.
 */
export function tailLevel(duck: number): number {
  return duck + (1 - duck) * TAIL_SHARE;
}

/** The line the voice read last, on the display clock. */
export interface ReadLine {
  /** When it leaves the screen. */
  end: number;
  /** When the next dub line starts, or undefined after the last one. */
  nextStart: number | undefined;
}

export type DuckTarget = 'duck' | 'tail' | 'full';

/**
 * Where the volume should be. `speaking`: the voice is reading a line. `line`: the line it read last, or null after
 * an interrupt (seek, pause, dub off) or before any line. `time`: display clock now.
 */
export function duckTarget(speaking: boolean, line: ReadLine | null, time: number | undefined): DuckTarget {
  if (speaking) return 'duck';
  if (!line || time === undefined || !Number.isFinite(time)) return 'full';
  if (time < line.end) return 'tail';
  const next = line.nextStart;
  if (next !== undefined && next - line.end < HOLD_GAP_S && time < next) return 'tail';
  return 'full';
}

/** A linear fade from `from` to `to`, started at wall time `at` (ms). */
export interface Fade {
  from: number;
  to: number;
  at: number;
}

export interface DuckLevel {
  /** Factor of the user's volume the video is at (or was at when `fade` started). 1 = untouched. */
  level: number;
  /** The fade in progress, or null. */
  fade: Fade | null;
}

export const UNDUCKED: DuckLevel = { level: 1, fade: null };

/** Level of a fade at wall time `now`: exactly `to` once RESTORE_FADE_MS have passed. */
export function fadeLevel(f: Fade, now: number): number {
  const t = (now - f.at) / RESTORE_FADE_MS;
  if (t >= 1) return f.to;
  if (t <= 0) return f.from;
  return f.from + (f.to - f.from) * t;
}

/** Move a fade on to wall time `now`; once it is over the level is exactly its end and the fade is gone. */
export function advanceFade(cur: DuckLevel, now: number): DuckLevel {
  if (!cur.fade) return cur;
  if (now - cur.fade.at >= RESTORE_FADE_MS) return { level: cur.fade.to, fade: null };
  return { level: fadeLevel(cur.fade, now), fade: cur.fade };
}

/**
 * The next level for `target` at wall time `now`. Ducking is immediate. A rise starts a fade from the current level,
 * or keeps the fade already heading there (the same `fade` object comes back, so the driver can tell nothing new
 * started). A target below the current level, other than `duck`, holds the current level.
 */
export function duckStep(cur: DuckLevel, target: DuckTarget, duck: number, now: number): DuckLevel {
  if (target === 'duck') return { level: duck, fade: null };
  const want = target === 'tail' ? tailLevel(duck) : 1;
  const here = advanceFade(cur, now);
  if (here.fade && Math.abs(here.fade.to - want) < 1e-9) return here;
  if (here.level >= want - 1e-9) {
    // Already there or above: settle at the target when that is where we are, otherwise hold.
    return { level: Math.abs(here.level - want) < 1e-9 ? want : here.level, fade: null };
  }
  return { level: here.level, fade: { from: here.level, to: want, at: now } };
}
