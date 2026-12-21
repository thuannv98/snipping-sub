import { isAdCue } from './ad-cue';
import { prepareCues } from './cue-lookup';
import type { Cue } from './types';

// Dubbing scheduler (B-11): decides which translated line to read aloud, when, and how fast, from the video clock.
// Pure: no DOM, no chrome, no timers. The content-script driver owns speechSynthesis and feeds this module the
// video time, the playback rate, the end of each utterance and the measured length of finished utterances.
//
// Every number below is provisional, to be tuned after listening to a real episode (see B-11 "Chờ người kiểm").
//
// Speed model. A line is read at `speed`, a multiple of the voice's rate 1, then multiplied by the video playback
// rate to get SpeechSynthesisUtterance.rate:
//
//   speed = max(base * catchUp, previous speed - RATE_STEP_DOWN)   capped at MAX_SPEECH_SPEED
//   rate  = speed * playbackRate                                   clamped to the API range
//
// - `base` is the user's setting (default DEFAULT_BASE_RATE). Every line is read at least this fast.
// - `catchUp` (1..MAX_CATCH_UP) speeds a line up so it fits before the next one starts. The cap applies to the
//   catch-up factor alone, so a faster base still leaves room to catch up; MAX_SPEECH_SPEED bounds the product.
// - Smoothing: a line may go up at once when it needs to, but after a fast line the next one comes down by at most
//   RATE_STEP_DOWN, so consecutive lines do not jump between speeds. A silence of RESET_GAP_S or more (or a seek,
//   a pause) resets to the base.
// - The reading time of a line is estimated from its syllables and a speech speed in syllables per second. That
//   speed starts at SYLLABLES_PER_SECOND and is calibrated on the real voice (`calibrate`), fed by the driver.

/**
 * Starting estimate of Vietnamese syllables read per second by the OS voice at rate 1. Vietnamese is monosyllabic,
 * so a space-separated word is one syllable. Natural conversational speech runs at about 5 to 6 syllables per
 * second; the macOS voice Linh at rate 1 is a little slower and pauses at punctuation, so 4.5 is a conservative
 * middle. Never measured: `calibrate` replaces it with the measured speed of the voice after a few lines.
 */
export const SYLLABLES_PER_SECOND = 4.5;
/**
 * Default base speed (multiple of the voice's rate 1). The first listening test with Linh found rate 1 too slow;
 * in the second (18/12/2026) the author settled on 1.65. The user can change it in Settings; stored options without
 * a speed read as this default.
 *
 * With this base, MAX_SPEECH_SPEED binds before MAX_CATCH_UP: 1.65 * 1.6 = 2.64 is capped at 2.5, so a line can only
 * be sped up about 1.52 times over the base (2.5 / 1.65). Lines that would need more are cut or overrun instead.
 */
export const DEFAULT_BASE_RATE = 1.65;
/** Range of the base speed setting. */
export const MIN_BASE_RATE = 0.8;
export const MAX_BASE_RATE = 2;
/**
 * Most a line may be sped up above the base to fit its window. Applies to the catch-up factor only; MAX_SPEECH_SPEED
 * may cap it lower (at the default base, to about 1.52).
 */
export const MAX_CATCH_UP = 1.6;
/**
 * Fastest speed (base times catch-up, before the playback rate) a line is read at. Above about 2.5 times its normal
 * rate the voice stops being intelligible. Provisional.
 */
export const MAX_SPEECH_SPEED = 2.5;
/** After a fast line, the next one may be at most this much slower (speed units), unless a silence came between. */
export const RATE_STEP_DOWN = 0.1;
/** A silence this long (wall seconds) before a line resets its speed to the base: the listener hears a new start. */
export const RESET_GAP_S = 1.5;
/** When the next line arrives and the current one has less than this left (wall seconds), finish it first. */
export const FINISH_THRESHOLD_S = 0.7;
/**
 * A queued line waits for the current one to end. If the current one is still going this long (wall seconds) past
 * its estimated end, it is cut anyway: the estimate was wrong or the voice never reported its end.
 */
export const MAX_OVERRUN_S = 1;
/** The last line has no next line to bound it; it may run this far (video seconds) past its own end. */
export const LAST_CUE_TAIL_S = 1;
/** Smallest window used to compute the catch-up factor, so lines that start together do not divide by zero. */
export const MIN_WINDOW_S = 0.2;
/** Range speechSynthesis accepts for SpeechSynthesisUtterance.rate. The final rate is clamped into it. */
export const MIN_UTTERANCE_RATE = 0.1;
export const MAX_UTTERANCE_RATE = 10;

/** The base speed setting, clamped to its range; anything that is not a number gives the default. */
export function clampBaseRate(x: unknown): number {
  return typeof x === 'number' && Number.isFinite(x)
    ? Math.min(MAX_BASE_RATE, Math.max(MIN_BASE_RATE, x))
    : DEFAULT_BASE_RATE;
}

/** Number of syllables to read in a Vietnamese line: whitespace-separated tokens that contain a letter or digit. */
export function countSyllables(text: string): number {
  let n = 0;
  for (const token of text.split(/\s+/)) if (/[\p{L}\p{N}]/u.test(token)) n++;
  return n;
}

/** Estimated time to read `text` aloud at rate 1, in seconds, at `syllablesPerSecond`. */
export function estimateSpeechSeconds(text: string, syllablesPerSecond = SYLLABLES_PER_SECOND): number {
  return countSyllables(text) / syllablesPerSecond;
}

// ---------- Text for the voice ----------

/** Two or more punctuation marks in a row (spaces between allowed), or an ellipsis character on its own. */
const PUNCT_RUN = /\s*(?:[.…,;:!?。，！？、—–]\s*){2,}|\s*…\s*/gu;

/**
 * The text handed to the voice for a line (the overlay keeps the original). Voices such as Linh pause long at an
 * ellipsis and at runs of punctuation, so each run becomes a single mark: `?` or `!` if it has one (the intonation
 * matters), otherwise a comma inside the line and a period at its end; a run at the very start is dropped. Single
 * marks, ordinary commas included, are left alone. Spaces are collapsed.
 */
export function speechText(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s
    .replace(PUNCT_RUN, (run, offset: number) => {
      const atStart = offset === 0;
      const atEnd = offset + run.length === s.length;
      if (atStart) return '';
      const mark = /[?？]/u.test(run) ? '?' : /[!！]/u.test(run) ? '!' : atEnd ? '.' : ',';
      return atEnd ? mark : `${mark} `;
    })
    .trim();
}

// ---------- Calibration ----------

/** Range the calibrated speech speed is kept in (syllables per second at rate 1). */
export const MIN_CALIBRATED_SPS = 2.5;
export const MAX_CALIBRATED_SPS = 8;
/** Weight of a new measurement in the moving average. Provisional: about the last 8 lines count. */
export const CALIBRATION_WEIGHT = 0.25;
/** Lines shorter than this (syllables) are not measured: start-up latency dominates them. */
export const MIN_CALIBRATION_SYLLABLES = 3;

export interface Calibration {
  /** Current estimate of syllables per second at rate 1. */
  syllablesPerSecond: number;
  /** Measurements taken into account. */
  samples: number;
}

export function createCalibration(): Calibration {
  return { syllablesPerSecond: SYLLABLES_PER_SECOND, samples: 0 };
}

export interface SpeechMeasurement {
  /** The text that was read (as handed to the voice). */
  text: string;
  /** Wall seconds from the utterance's `start` event to its `end` event. */
  seconds: number;
  /** SpeechSynthesisUtterance.rate it was read at. */
  rate: number;
}

/**
 * Feed one utterance that ended normally (never one that was cancelled or cut: it did not run to its end). Its
 * speed at rate 1 is `syllables / (seconds * rate)`; the estimate moves toward it by `CALIBRATION_WEIGHT` and stays
 * within `MIN_CALIBRATED_SPS..MAX_CALIBRATED_SPS`. Short lines and nonsensical measurements are ignored.
 *
 * This assumes the voice's speed is proportional to `rate`, which OS voices only roughly are; lines are mostly read
 * near the base speed, so the error stays small.
 */
export function calibrate(cal: Calibration, m: SpeechMeasurement): Calibration {
  const syllables = countSyllables(m.text);
  if (syllables < MIN_CALIBRATION_SYLLABLES) return cal;
  if (!(m.seconds > 0) || !(m.rate > 0) || !Number.isFinite(m.seconds)) return cal;
  const clamp = (x: number) => Math.min(MAX_CALIBRATED_SPS, Math.max(MIN_CALIBRATED_SPS, x));
  const sample = clamp(syllables / (m.seconds * m.rate));
  const next = clamp(cal.syllablesPerSecond + CALIBRATION_WEIGHT * (sample - cal.syllablesPerSecond));
  return { syllablesPerSecond: next, samples: cal.samples + 1 };
}

// ---------- Planning ----------

/**
 * The cues dubbing reads: valid times, sorted by start (as `prepareCues`), and only those whose `text` has at least
 * one syllable and is not the ad note (lib/ad-cue.ts). Cues without a translation are skipped entirely, so they
 * neither get read nor bound the window of the line before them. All indices in this module refer to the returned
 * array.
 */
export function prepareDubCues(cues: readonly Cue[]): Cue[] {
  return prepareCues(cues).filter((c) => c.text !== undefined && !isAdCue(c.text) && countSyllables(c.text) > 0);
}

/**
 * End of the window cue `index` may be read in, on the video clock: the start of the next dub cue. A gap after the
 * line belongs to its window (nobody is speaking there). The last cue gets its own end plus `LAST_CUE_TAIL_S`.
 *
 * Overlapping cues (imported files only: scanned ones never overlap) are read one after the other, so the next cue
 * starting inside this one would leave no window at all. The window then runs to the middle of the time both are on
 * screen (from this cue's start to the earlier of the two ends), or to the next start if that is later. Provisional.
 */
export function windowEnd(cues: readonly Cue[], index: number): number {
  const cue = cues[index]!;
  const next = cues[index + 1];
  if (!next) return cue.end + LAST_CUE_TAIL_S;
  if (next.start >= cue.end) return next.start;
  return Math.max(next.start, (cue.start + Math.min(cue.end, next.end)) / 2);
}

/** Settings and measurements the plan depends on, from the driver. */
export interface DubConfig {
  /** Base speed, `MIN_BASE_RATE..MAX_BASE_RATE`. Default `DEFAULT_BASE_RATE`. */
  baseRate?: number;
  /** Calibrated speech speed at rate 1. Default `SYLLABLES_PER_SECOND`. */
  syllablesPerSecond?: number;
}

/** The line read just before, for smoothing. */
export interface PreviousSpeech {
  /** Its speed (before the playback rate). */
  speed: number;
  /** Wall seconds of silence between its end and the start of this line (0 when it was cut for this one). */
  gap: number;
}

export interface UtterancePlan {
  /** Rate to set on SpeechSynthesisUtterance: `speed` times the video playback rate, clamped to the API range. */
  rate: number;
  /** Speed before the playback rate: base times catch-up, smoothed, at most `MAX_SPEECH_SPEED`. */
  speed: number;
  /** Speed-up over the base needed to fit the window, 1 to `MAX_CATCH_UP`. */
  catchUp: number;
  /** True when the line is read faster than the base (to fit, or carried over from a fast line). */
  sped: boolean;
  /** Estimated reading time at rate 1, seconds. */
  estimate: number;
  /** Video seconds left in the window from `time`, before the `MIN_WINDOW_S` floor. */
  window: number;
}

/**
 * The speed of a line after smoothing: `target` (base times catch-up), but no more than `RATE_STEP_DOWN` below the
 * previous line's speed unless a silence of `RESET_GAP_S` came between. Never above `MAX_SPEECH_SPEED`.
 */
export function smoothSpeed(target: number, previous: PreviousSpeech | null | undefined): number {
  let speed = target;
  if (previous && previous.gap < RESET_GAP_S) speed = Math.max(speed, previous.speed - RATE_STEP_DOWN);
  return Math.min(speed, MAX_SPEECH_SPEED);
}

/**
 * How fast to read cue `index` when starting it at video time `time`. The window is measured from `time`, not from
 * the cue's start, so a line started late (after a seek, a resume or a queued finish) speeds up to catch up.
 *
 * The playback rate multiplies the result but sits outside the caps: on a 2x video the window passes twice as fast
 * in wall time and the voice must be twice as fast just to stay level. Only the speed the listener hears as
 * "rushed" (base times catch-up) is capped.
 */
export function planUtterance(
  cues: readonly Cue[],
  index: number,
  time: number,
  playbackRate: number,
  config: DubConfig = {},
  previous?: PreviousSpeech | null,
): UtterancePlan {
  const base = clampBaseRate(config.baseRate ?? DEFAULT_BASE_RATE);
  const estimate = estimateSpeechSeconds(cues[index]!.text ?? '', config.syllablesPerSecond ?? SYLLABLES_PER_SECOND);
  const window = windowEnd(cues, index) - time;
  const need = estimate / Math.max(window, MIN_WINDOW_S) / base;
  const catchUp = Math.min(Math.max(need, 1), MAX_CATCH_UP);
  const speed = smoothSpeed(base * catchUp, previous);
  const rate = Math.min(Math.max(speed * playbackRate, MIN_UTTERANCE_RATE), MAX_UTTERANCE_RATE);
  return { rate, speed, catchUp, sped: speed > base + 1e-9, estimate, window };
}

// ---------- Scheduler ----------

/** Counters for the diagnostic line. */
export interface DubStats {
  /** Utterances started. */
  spoken: number;
  /** Utterances started faster than the base speed. */
  speedups: number;
  /** Utterances cancelled before their end to make room for the next line (not counting seeks and pauses). */
  cuts: number;
  /** Times the next line waited for the current one to finish instead of cutting it. */
  waits: number;
  /** Sum, least and most of the speeds lines were started at (before the playback rate). */
  speedSum: number;
  speedMin: number;
  speedMax: number;
  /**
   * Utterances that ran to their end while their line was still on screen, and the sum and most of how early
   * (display-clock seconds, i.e. video seconds, before the line's end).
   */
  early: number;
  earlySum: number;
  earlyMax: number;
}

export interface Speaking {
  index: number;
  /** End of its line on the display clock. */
  end: number;
  /** Video time the utterance started. */
  startedAt: number;
  /** Estimated reading time at rate 1, seconds. */
  estimate: number;
  /** Speed it is read at (before the playback rate). */
  speed: number;
}

export interface DubState {
  /** The utterance in progress, or null when the voice is idle. */
  speaking: Speaking | null;
  /** A line waiting for the current utterance to end (finish-then-speak), or null. */
  queued: number | null;
  /** Highest cue index already dealt with (spoken, queued or skipped); -1 after a reset. */
  claimed: number;
  /** The last line read since the last reset, for smoothing: its speed and the video time it ended. Null after a reset. */
  last: { speed: number; endedAt: number } | null;
  stats: DubStats;
}

export type DubCommand =
  /** Stop the voice now (speechSynthesis.cancel()). Always followed by a `speak` in the same step. */
  | { type: 'cancel' }
  /**
   * Start reading `text` (already passed through `speechText`) at `rate`. `index` identifies the utterance for
   * `dubSpeechEnded`.
   */
  | { type: 'speak'; index: number; text: string; rate: number; sped: boolean };

export interface DubStep {
  state: DubState;
  commands: DubCommand[];
}

export interface DubClock {
  /** video.currentTime, seconds. */
  time: number;
  /** video.playbackRate. */
  playbackRate: number;
}

export function createDubState(): DubState {
  return {
    speaking: null,
    queued: null,
    claimed: -1,
    last: null,
    stats: {
      spoken: 0,
      speedups: 0,
      cuts: 0,
      waits: 0,
      speedSum: 0,
      speedMin: Infinity,
      speedMax: 0,
      early: 0,
      earlySum: 0,
      earlyMax: 0,
    },
  };
}

/**
 * Forget what is being read, after a seek, pause, video change, edit or turning dubbing off. The driver must call
 * speechSynthesis.cancel() itself. Counters are kept; the speed goes back to the base. The next `dubTick` reads the
 * line showing at that moment, even if part of it has already elapsed, as long as it is still on screen
 * (start <= time < end); lines whose end has passed are never read. Of several lines on screen it takes the one that
 * started last (`resumeFrom`).
 */
export function dubInterrupt(state: DubState): DubState {
  return { ...state, speaking: null, queued: null, claimed: -1, last: null };
}

/**
 * The voice finished (or errored on) utterance `index`, at video time `time` (the estimated end when not given).
 * Ignored unless that utterance is the current one: after a cut, speechSynthesis reports the end of the cancelled
 * utterance late, possibly after the next one has started. Call `dubTick` right after, so a queued line starts
 * without waiting for the next clock tick.
 *
 * `completed` is false when the utterance did not run to its end (an error, a skipped line); only completed ones with
 * a measured `time` count in the early-end statistics.
 */
export function dubSpeechEnded(state: DubState, index: number, time?: number, completed = true): DubState {
  const sp = state.speaking;
  if (sp?.index !== index) return state;
  const measured = time !== undefined && Number.isFinite(time);
  const endedAt = measured ? time : sp.startedAt + sp.estimate / sp.speed;
  let { stats } = state;
  if (completed && measured && time < sp.end) {
    const margin = sp.end - time;
    stats = {
      ...stats,
      early: stats.early + 1,
      earlySum: stats.earlySum + margin,
      earlyMax: Math.max(stats.earlyMax, margin),
    };
  }
  return { ...state, speaking: null, last: { speed: sp.speed, endedAt }, stats };
}

/** Estimated wall seconds left in the current utterance at video time `time` (negative once it has overrun). */
function remainingWall(speaking: Speaking, time: number, playbackRate: number): number {
  const endsAt = speaking.startedAt + speaking.estimate / speaking.speed; // video seconds
  return (endsAt - time) / playbackRate;
}

/** Index of the last dub cue starting at or before `time`, or -1. `cues` sorted by start. */
function lastStartedIndex(cues: readonly Cue[], time: number): number {
  let lo = 0;
  let hi = cues.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.start <= time) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return last;
}

/**
 * Where to look for the line to read after a reset (an interrupt, or dubbing turned on mid-video): the line on screen
 * that started last, the one the viewer just saw appear, or the first of the lines that appeared with it. A long line
 * still showing from earlier (a sign lasting minutes in an imported file) is skipped. `latest` from `lastStartedIndex`.
 */
function resumeFrom(cues: readonly Cue[], latest: number, time: number): number {
  let i = latest;
  while (i >= 0 && !(time < cues[i]!.end)) i--;
  if (i < 0) return 0;
  while (i > 0 && cues[i - 1]!.start === cues[i]!.start) i--;
  return i;
}

/**
 * Advance the scheduler to the video clock. `cues` must come from `prepareDubCues` and stay the same array between
 * calls (call `dubInterrupt` if it changes). Call it often while the video plays; it is cheap and idempotent when
 * nothing has changed. Do not call it while paused.
 *
 * If several lines start between two calls, the first of them still on screen is taken, which for lines that do not
 * overlap (every scanned episode) is the most recent one or none; the earlier ones are skipped. A new line arriving
 * while another is being read is queued if the current one is estimated to end within `FINISH_THRESHOLD_S`,
 * otherwise the current one is cut.
 *
 * Overlapping lines (an imported file: two speakers, a sign and a line of dialogue) are read in start order, each
 * after the one before it ends, never cutting it: a line that starts while the line being read is still on screen is
 * queued, and the lines after it wait their turn while it is queued. Only an utterance running `MAX_OVERRUN_S` past
 * its estimate is cut for the queued line.
 */
export function dubTick(cues: readonly Cue[], state: DubState, clock: DubClock, config: DubConfig = {}): DubStep {
  const { time, playbackRate } = clock;
  if (!Number.isFinite(time) || !(playbackRate > 0)) return { state, commands: [] };

  let { speaking, queued, claimed } = state;
  const { last } = state;
  const stats = { ...state.stats };
  const commands: DubCommand[] = [];

  const speak = (index: number): void => {
    // The line before: the one being cut for this one (no silence), or the last one that ended.
    const previous: PreviousSpeech | null = speaking
      ? { speed: speaking.speed, gap: 0 }
      : last && { speed: last.speed, gap: Math.max(0, time - last.endedAt) / playbackRate };
    const plan = planUtterance(cues, index, time, playbackRate, config, previous);
    speaking = { index, end: cues[index]!.end, startedAt: time, estimate: plan.estimate, speed: plan.speed };
    stats.spoken++;
    if (plan.sped) stats.speedups++;
    stats.speedSum += plan.speed;
    stats.speedMin = Math.min(stats.speedMin, plan.speed);
    stats.speedMax = Math.max(stats.speedMax, plan.speed);
    commands.push({ type: 'speak', index, text: speechText(cues[index]!.text!), rate: plan.rate, sped: plan.sped });
  };
  const cutAndSpeak = (index: number): void => {
    commands.push({ type: 'cancel' });
    stats.cuts++;
    queued = null;
    speak(index);
  };

  // Lines that arrived since the last call: the first of them still on screen. Without overlaps every line before the
  // latest has ended by the time it starts, so this is the latest or none, as it always was.
  const latest = lastStartedIndex(cues, time);
  if (latest > claimed) {
    let next = -1;
    for (let i = claimed < 0 ? resumeFrom(cues, latest, time) : claimed + 1; i <= latest; i++) {
      if (time < cues[i]!.end) {
        next = i;
        break;
      }
    }
    // All of them are over (a clock step longer than a line). While a line is read the latest is still handled as
    // the new line, as it always was; idle, they are skipped.
    if (next < 0 && speaking !== null) next = latest;
    if (next < 0) {
      claimed = latest;
    } else if (queued !== null && time < cues[queued]!.end) {
      // An overlapping line queued earlier is still on screen: it goes first (just below when the voice is idle), this
      // one waits, unclaimed. Never the case without overlaps: a line that started means the queued one has ended.
    } else if (speaking === null) {
      // Idle (or just after an interrupt).
      claimed = next;
      speak(next);
    } else if (cues[next]!.start < speaking.end) {
      // On screen together with the line being read: read it after that one, not over it. With a line queued
      // already, it waits (unclaimed) for that one to start.
      if (queued === null) {
        claimed = next;
        queued = next;
        stats.waits++;
      }
    } else {
      claimed = next;
      if (remainingWall(speaking, time, playbackRate) < FINISH_THRESHOLD_S) {
        if (queued === null) stats.waits++;
        queued = next; // a line queued earlier and never started is dropped for the newer one
      } else {
        cutAndSpeak(next);
      }
    }
  }

  // The current utterance ended: start the queued line.
  if (speaking === null && queued !== null) {
    const next = queued;
    queued = null;
    speak(next);
  }

  // The current utterance is running far past its estimate (or its end was never reported): stop waiting.
  if (speaking !== null && queued !== null && remainingWall(speaking, time, playbackRate) < -MAX_OVERRUN_S) {
    cutAndSpeak(queued);
  }

  return { state: { speaking, queued, claimed, last, stats }, commands };
}
