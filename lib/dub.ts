import { prepareCues } from './cue-lookup';
import type { Cue } from './types';

// Dubbing scheduler (B-11): decides which translated line to read aloud, when, and how fast, from the video clock.
// Pure: no DOM, no chrome, no timers. The content-script driver owns speechSynthesis and feeds this module the
// video time, the playback rate and the end of each utterance.
//
// Every number below is provisional, to be tuned after listening to a real episode (see B-11 "Chờ người kiểm").

/**
 * Vietnamese syllables read per second by the OS voice at rate 1. Vietnamese is monosyllabic, so a space-separated
 * word is one syllable. Natural conversational speech runs at about 5 to 6 syllables per second; the macOS voice
 * Linh at rate 1 is a little slower and pauses at punctuation, so 4.5 is a conservative middle. A low value makes
 * lines look longer than they are, which speeds up reading more often than needed; a high value lets lines overrun
 * into the next one and get cut.
 */
export const SYLLABLES_PER_SECOND = 4.5;
/** Most a line may be sped up to fit its window. Faster than this, the voice stops being easy to follow. */
export const MAX_CATCH_UP = 1.6;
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

/** Number of syllables to read in a Vietnamese line: whitespace-separated tokens that contain a letter or digit. */
export function countSyllables(text: string): number {
  let n = 0;
  for (const token of text.split(/\s+/)) if (/[\p{L}\p{N}]/u.test(token)) n++;
  return n;
}

/** Estimated time to read `text` aloud at rate 1, in seconds. */
export function estimateSpeechSeconds(text: string): number {
  return countSyllables(text) / SYLLABLES_PER_SECOND;
}

/**
 * The cues dubbing reads: valid times, sorted by start (as `prepareCues`), and only those whose `text` has at least
 * one syllable. Cues without a translation are skipped entirely, so they neither get read nor bound the window of
 * the line before them. All indices in this module refer to the returned array.
 */
export function prepareDubCues(cues: readonly Cue[]): Cue[] {
  return prepareCues(cues).filter((c) => c.text !== undefined && countSyllables(c.text) > 0);
}

/**
 * End of the window cue `index` may be read in, on the video clock: the start of the next dub cue. A gap after the
 * line belongs to its window (nobody is speaking there). The last cue gets its own end plus `LAST_CUE_TAIL_S`.
 */
export function windowEnd(cues: readonly Cue[], index: number): number {
  const next = cues[index + 1];
  return next ? next.start : cues[index]!.end + LAST_CUE_TAIL_S;
}

export interface UtterancePlan {
  /** Rate to set on SpeechSynthesisUtterance: catch-up factor times the video playback rate, clamped to the API range. */
  rate: number;
  /** Speed-up needed to fit the window, 1 to `MAX_CATCH_UP`. Independent of the playback rate. */
  catchUp: number;
  /** True when the line had to be sped up (catchUp above 1). */
  sped: boolean;
  /** Estimated reading time at rate 1, seconds. */
  estimate: number;
  /** Video seconds left in the window from `time`, before the `MIN_WINDOW_S` floor. */
  window: number;
}

/**
 * How fast to read cue `index` when starting it at video time `time`. The window is measured from `time`, not from
 * the cue's start, so a line started late (after a seek, a resume or a queued finish) speeds up to catch up.
 *
 * The playback rate multiplies the result but sits outside the 1.6 cap: on a 2x video the window passes twice as
 * fast in wall time and the voice must be twice as fast just to stay level, so a line that needs 1.3x catch-up is
 * read at 2.6. Only the catch-up factor, which is what the listener hears as "rushed", is capped.
 */
export function planUtterance(cues: readonly Cue[], index: number, time: number, playbackRate: number): UtterancePlan {
  const estimate = estimateSpeechSeconds(cues[index]!.text ?? '');
  const window = windowEnd(cues, index) - time;
  const need = estimate / Math.max(window, MIN_WINDOW_S);
  const catchUp = Math.min(Math.max(need, 1), MAX_CATCH_UP);
  const rate = Math.min(Math.max(catchUp * playbackRate, MIN_UTTERANCE_RATE), MAX_UTTERANCE_RATE);
  return { rate, catchUp, sped: catchUp > 1, estimate, window };
}

/** Counters for the diagnostic line. */
export interface DubStats {
  /** Utterances started. */
  spoken: number;
  /** Utterances started faster than rate 1 times the playback rate. */
  speedups: number;
  /** Utterances cancelled before their end to make room for the next line (not counting seeks and pauses). */
  cuts: number;
  /** Times the next line waited for the current one to finish instead of cutting it. */
  waits: number;
}

export interface Speaking {
  index: number;
  /** Video time the utterance started. */
  startedAt: number;
  estimate: number;
  catchUp: number;
}

export interface DubState {
  /** The utterance in progress, or null when the voice is idle. */
  speaking: Speaking | null;
  /** A line waiting for the current utterance to end (finish-then-speak), or null. */
  queued: number | null;
  /** Highest cue index already dealt with (spoken, queued or skipped); -1 after a reset. */
  claimed: number;
  stats: DubStats;
}

export type DubCommand =
  /** Stop the voice now (speechSynthesis.cancel()). Always followed by a `speak` in the same step. */
  | { type: 'cancel' }
  /** Start reading `text` at `rate`. `index` identifies the utterance for `dubSpeechEnded`. */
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
  return { speaking: null, queued: null, claimed: -1, stats: { spoken: 0, speedups: 0, cuts: 0, waits: 0 } };
}

/**
 * Forget what is being read, after a seek, pause, video change, edit or turning dubbing off. The driver must call
 * speechSynthesis.cancel() itself. Counters are kept. The next `dubTick` reads the line showing at that moment,
 * even if part of it has already elapsed, as long as it is still on screen (start <= time < end); lines whose end
 * has passed are never read.
 */
export function dubInterrupt(state: DubState): DubState {
  return { ...state, speaking: null, queued: null, claimed: -1 };
}

/**
 * The voice finished (or errored on) utterance `index`. Ignored unless that utterance is the current one: after a
 * cut, speechSynthesis reports the end of the cancelled utterance late, possibly after the next one has started.
 * Call `dubTick` right after, so a queued line starts without waiting for the next clock tick.
 */
export function dubSpeechEnded(state: DubState, index: number): DubState {
  if (state.speaking?.index !== index) return state;
  return { ...state, speaking: null };
}

/** Estimated wall seconds left in the current utterance at video time `time` (negative once it has overrun). */
function remainingWall(speaking: Speaking, time: number, playbackRate: number): number {
  const endsAt = speaking.startedAt + speaking.estimate / speaking.catchUp; // video seconds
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
 * Advance the scheduler to the video clock. `cues` must come from `prepareDubCues` and stay the same array between
 * calls (call `dubInterrupt` if it changes). Call it often while the video plays; it is cheap and idempotent when
 * nothing has changed. Do not call it while paused.
 *
 * Only the most recent line to start is considered: if several start between two calls, the earlier ones are skipped.
 * A new line arriving while another is being read is queued if the current one is estimated to end within
 * `FINISH_THRESHOLD_S`, otherwise the current one is cut.
 */
export function dubTick(cues: readonly Cue[], state: DubState, clock: DubClock): DubStep {
  const { time, playbackRate } = clock;
  if (!Number.isFinite(time) || !(playbackRate > 0)) return { state, commands: [] };

  let { speaking, queued, claimed } = state;
  const stats = { ...state.stats };
  const commands: DubCommand[] = [];

  const speak = (index: number): void => {
    const plan = planUtterance(cues, index, time, playbackRate);
    speaking = { index, startedAt: time, estimate: plan.estimate, catchUp: plan.catchUp };
    stats.spoken++;
    if (plan.sped) stats.speedups++;
    commands.push({ type: 'speak', index, text: cues[index]!.text!, rate: plan.rate, sped: plan.sped });
  };
  const cutAndSpeak = (index: number): void => {
    commands.push({ type: 'cancel' });
    stats.cuts++;
    queued = null;
    speak(index);
  };

  // A line that arrived since the last call.
  const latest = lastStartedIndex(cues, time);
  if (latest > claimed) {
    claimed = latest;
    if (speaking === null) {
      // Idle (or just after an interrupt): read it only while it is still on screen.
      if (time < cues[latest]!.end) speak(latest);
    } else if (remainingWall(speaking, time, playbackRate) < FINISH_THRESHOLD_S) {
      if (queued === null) stats.waits++;
      queued = latest; // a line queued earlier and never started is dropped for the newer one
    } else {
      cutAndSpeak(latest);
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

  return { state: { speaking, queued, claimed, stats }, commands };
}
