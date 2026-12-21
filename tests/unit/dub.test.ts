import { AD_CUE_TEXT } from '../../lib/ad-cue';
import { describe, expect, it } from 'vitest';
import {
  CALIBRATION_WEIGHT,
  DEFAULT_BASE_RATE,
  FINISH_THRESHOLD_S,
  LAST_CUE_TAIL_S,
  MAX_CATCH_UP,
  MAX_CALIBRATED_SPS,
  MAX_OVERRUN_S,
  MAX_SPEECH_SPEED,
  MIN_CALIBRATED_SPS,
  RATE_STEP_DOWN,
  RESET_GAP_S,
  SYLLABLES_PER_SECOND,
  calibrate,
  clampBaseRate,
  countSyllables,
  createCalibration,
  createDubState,
  dubInterrupt,
  dubSpeechEnded,
  dubTick,
  estimateSpeechSeconds,
  planUtterance,
  prepareDubCues,
  smoothSpeed,
  speechText,
  type DubCommand,
  type DubConfig,
  type DubState,
} from '../../lib/dub';
import type { Cue } from '../../lib/types';

const cue = (start: number, end: number, text?: string): Cue => ({ start, end, source: 'x', text });
/** A line of `n` syllables. */
const words = (n: number): string => Array.from({ length: n }, () => 'ta').join(' ');
/**
 * Base speed 1: the tests written before the base speed setting keep their geometry (a line that fits is read at
 * rate 1). The default base (1.65) has its own tests below.
 */
const BASE1: DubConfig = { baseRate: 1 };
const speaks = (commands: DubCommand[]) =>
  commands.filter((c): c is Extract<DubCommand, { type: 'speak' }> => c.type === 'speak');

describe('countSyllables and estimateSpeechSeconds', () => {
  it('counts space-separated words that contain a letter or digit', () => {
    expect(countSyllables('Sư phụ, con đã về rồi!')).toBe(6);
    expect(countSyllables('  Đi  —  mau ...  ')).toBe(2);
    expect(countSyllables('')).toBe(0);
    expect(estimateSpeechSeconds(words(9))).toBeCloseTo(9 / SYLLABLES_PER_SECOND);
  });
});

describe('prepareDubCues', () => {
  it('drops cues without text or with nothing to read, and sorts by start', () => {
    const out = prepareDubCues([cue(5, 6, 'năm'), cue(1, 2), cue(2, 3, ' … '), cue(3, 4, 'ba')]);
    expect(out.map((c) => c.start)).toEqual([3, 5]);
  });

  it('does not read the ad note', () => {
    const out = prepareDubCues([cue(1, 2, AD_CUE_TEXT), cue(3, 4, 'ba')]);
    expect(out.map((c) => c.start)).toEqual([3]);
  });
});

describe('planUtterance', () => {
  it('reads a line that exactly fits its window at rate 1', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]); // 9 syllables = 2 s, window 2 s
    const plan = planUtterance(cues, 0, 0, 1, BASE1);
    expect(plan.rate).toBe(1);
    expect(plan.catchUp).toBe(1);
    expect(plan.sped).toBe(false);
  });

  it('speeds up a long line, but never above the cap', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(12)), cue(2, 3, 'sau'), cue(10, 11, words(40)), cue(11, 12, 'x')]);
    const a = planUtterance(cues, 0, 0, 1, BASE1); // 2.67 s into 2 s
    expect(a.rate).toBeCloseTo(12 / SYLLABLES_PER_SECOND / 2);
    expect(a.rate).toBeGreaterThan(1);
    expect(a.sped).toBe(true);
    const b = planUtterance(cues, 2, 10, 1, BASE1); // 8.9 s into 1 s
    expect(b.rate).toBe(MAX_CATCH_UP);
  });

  it('measures the window from the given time, so a late start reads faster', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]);
    expect(planUtterance(cues, 0, 0.5, 1, BASE1).rate).toBeCloseTo(2 / 1.5);
  });

  it('gives the last line its own duration plus a tail', () => {
    const cues = prepareDubCues([cue(0, 1, words(9))]);
    expect(planUtterance(cues, 0, 0, 1, BASE1).window).toBe(1 + LAST_CUE_TAIL_S);
  });

  it('doubles the speech rate on a 2x video, with the cap applying to the catch-up only', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, words(40)), cue(3, 4, 'x')]);
    expect(planUtterance(cues, 0, 0, 2, BASE1).rate).toBe(2);
    const capped = planUtterance(cues, 1, 2, 2, BASE1);
    expect(capped.catchUp).toBe(MAX_CATCH_UP);
    expect(capped.rate).toBeCloseTo(MAX_CATCH_UP * 2);
  });
});

describe('dubTick', () => {
  const clock = (time: number, playbackRate = 1) => ({ time, playbackRate });

  it('speaks a line once when it starts, and nothing more while it is read', () => {
    const cues = prepareDubCues([cue(1, 2, words(4)), cue(5, 6, words(4))]);
    let s = createDubState();
    expect(dubTick(cues, s, clock(0.5), BASE1).commands).toEqual([]);
    const step = dubTick(cues, s, clock(1.05), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([0]);
    s = step.state;
    expect(dubTick(cues, s, clock(1.3), BASE1).commands).toEqual([]);
  });

  describe('when the next line arrives while the current one is still read', () => {
    // Line 0 has `syllables` and a 1.5 s window, so it is read at the capped catch-up and may still be going at 1.5.
    const setup = (syllables: number) => {
      const nextStart = 1.5;
      const cues = prepareDubCues([cue(0, nextStart, words(syllables)), cue(nextStart, nextStart + 2, words(4))]);
      const first = dubTick(cues, createDubState(), clock(0), BASE1);
      return { cues, state: first.state, plan: planUtterance(cues, 0, 0, 1, BASE1) };
    };

    it('finishes the current line when less than the threshold is left, then speaks the next', () => {
      // 12 syllables at 1.6x end at 1.67: 0.17 s left when line 1 arrives at 1.5.
      const { cues, state, plan } = setup(12);
      const endsAt = plan.estimate / plan.speed;
      expect(endsAt - 1.5).toBeLessThan(FINISH_THRESHOLD_S);
      const atNext = dubTick(cues, state, clock(1.5), BASE1);
      expect(atNext.commands).toEqual([]);
      expect(atNext.state.queued).toBe(1);
      expect(atNext.state.stats.waits).toBe(1);

      const ended = dubSpeechEnded(atNext.state, 0);
      const after = dubTick(cues, ended, clock(endsAt), BASE1);
      expect(after.commands.map((c) => c.type)).toEqual(['speak']);
      expect(speaks(after.commands)[0]!.index).toBe(1);
      expect(after.state.stats.cuts).toBe(0);
    });

    it('cuts the current line when more than the threshold is left', () => {
      // 20 syllables at 1.6x end at 2.78: 1.28 s left when line 1 arrives at 1.5.
      const { cues, state, plan } = setup(20);
      const endsAt = plan.estimate / plan.speed;
      expect(endsAt - 1.5).toBeGreaterThan(FINISH_THRESHOLD_S);
      const step = dubTick(cues, state, clock(1.5), BASE1);
      expect(step.commands.map((c) => c.type)).toEqual(['cancel', 'speak']);
      expect(speaks(step.commands)[0]!.index).toBe(1);
      expect(step.state.stats.cuts).toBe(1);
    });

    it('decides on either side of the threshold, measured in wall time', () => {
      // Line 0 is being read at catch-up 1 and is estimated to end at 2; line 1 arrives at a chosen time, right as
      // line 0 leaves the screen (lines that overlap are never cut, see the overlap cases below).
      const decide = (arriveAt: number, playbackRate: number) => {
        const cues = prepareDubCues([cue(0, arriveAt, words(9)), cue(arriveAt, arriveAt + 2, 'sau')]);
        const s: DubState = {
          ...createDubState(),
          speaking: { index: 0, end: arriveAt, startedAt: 0, estimate: 2, speed: 1 },
          claimed: 0,
        };
        return dubTick(cues, s, clock(arriveAt, playbackRate), BASE1).commands.map((c) => c.type);
      };
      expect(decide(2 - 0.69, 1)).toEqual([]); // 0.69 s left: finish
      expect(decide(2 - 0.71, 1)).toEqual(['cancel', 'speak']); // 0.71 s left: cut
      // At 2x, 1.3 video seconds left is 0.65 wall seconds: finish.
      expect(decide(2 - 1.3, 2)).toEqual([]);
      expect(decide(2 - 1.5, 2)).toEqual(['cancel', 'speak']);
    });

    it('cuts a queued wait that runs far past the estimate (no end reported)', () => {
      const { cues, state, plan } = setup(12);
      const endsAt = plan.estimate / plan.speed;
      const queued = dubTick(cues, state, clock(1.5), BASE1).state;
      expect(queued.queued).toBe(1);
      expect(dubTick(cues, queued, clock(endsAt + MAX_OVERRUN_S - 0.05), BASE1).commands).toEqual([]);
      const step = dubTick(cues, queued, clock(endsAt + MAX_OVERRUN_S + 0.05), BASE1);
      expect(step.commands.map((c) => c.type)).toEqual(['cancel', 'speak']);
    });
  });

  it('ignores the late end of a cancelled utterance', () => {
    const cues = prepareDubCues([cue(0, 1, words(20)), cue(1, 3, words(4))]);
    let s = dubTick(cues, createDubState(), clock(0), BASE1).state;
    s = dubTick(cues, s, clock(1), BASE1).state; // cut, now reading line 1
    expect(s.speaking?.index).toBe(1);
    expect(dubSpeechEnded(s, 0).speaking?.index).toBe(1);
    expect(dubSpeechEnded(s, 1).speaking).toBeNull();
  });

  it('after a seek, reads the line on screen at the new time and never lines already passed', () => {
    const cues = prepareDubCues([cue(1, 3, 'một'), cue(5, 7, 'hai'), cue(9, 11, 'ba'), cue(13, 15, 'bốn')]);
    let s = dubTick(cues, createDubState(), clock(1), BASE1).state;
    // Seek forward into the middle of line 2.
    s = dubInterrupt(s);
    let step = dubTick(cues, s, clock(10), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([2]);
    // Seek back into a gap after line 0: nothing until line 1 starts.
    s = dubInterrupt(step.state);
    step = dubTick(cues, s, clock(4), BASE1);
    expect(step.commands).toEqual([]);
    step = dubTick(cues, step.state, clock(5), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([1]);
    // Resume after a pause mid-line reads the showing line again.
    s = dubInterrupt(step.state);
    step = dubTick(cues, s, clock(6), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([1]);
  });

  it('passes the playback rate into the speech rate', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]);
    const step = dubTick(cues, createDubState(), clock(0, 2), BASE1);
    expect(speaks(step.commands)[0]!.rate).toBe(2);
  });

  it('does nothing on a non-finite time or a zero rate', () => {
    const cues = prepareDubCues([cue(0, 1, 'một')]);
    expect(dubTick(cues, createDubState(), clock(NaN), BASE1).commands).toEqual([]);
    expect(dubTick(cues, createDubState(), clock(0, 0), BASE1).commands).toEqual([]);
  });

  it('speaks each line exactly once over continuous playback', () => {
    // Mixed lengths and spacing: some fit, some need speed-up, some get cut or wait.
    const raw: Cue[] = [];
    let t = 0.5;
    for (let i = 0; i < 60; i++) {
      const len = 0.6 + ((i * 7) % 11) * 0.25;
      raw.push(cue(t, t + len, words(3 + ((i * 5) % 17))));
      if (i % 9 === 4) raw.push(cue(t + 0.1, t + 0.3, undefined)); // untranslated: skipped
      t += len + ((i * 3) % 4) * 0.2;
    }
    const cues = prepareDubCues(raw);
    expect(cues).toHaveLength(60);

    for (const playbackRate of [1, 2]) {
      let s = createDubState();
      const spoken: number[] = [];
      let voiceEndsAt = Infinity; // video time the fake voice finishes the current utterance
      let current = -1;
      for (let time = 0; time < t + 5; time += 0.05) {
        if (time >= voiceEndsAt) {
          s = dubSpeechEnded(s, current);
          voiceEndsAt = Infinity;
        }
        const step = dubTick(cues, s, { time, playbackRate }, BASE1);
        s = step.state;
        for (const c of step.commands) {
          if (c.type === 'cancel') voiceEndsAt = Infinity;
          else {
            spoken.push(c.index);
            current = c.index;
            // The fake voice takes exactly the estimate: wall = estimate / rate, video = wall * playbackRate.
            voiceEndsAt = time + (estimateSpeechSeconds(c.text) / c.rate) * playbackRate;
          }
        }
      }
      expect(spoken).toEqual(cues.map((_, i) => i));
      expect(s.stats.spoken).toBe(60);
      // The fixture exercises every path: cut, wait-then-speak and speed-up.
      expect(s.stats.cuts).toBeGreaterThan(0);
      expect(s.stats.waits).toBeGreaterThan(0);
      expect(s.stats.speedups).toBeGreaterThan(0);
    }
  });
});

describe('base speed', () => {
  it('reads a line that fits at the default base speed, 1.65', () => {
    expect(DEFAULT_BASE_RATE).toBe(1.65);
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]);
    const plan = planUtterance(cues, 0, 0, 1);
    expect(plan.rate).toBe(DEFAULT_BASE_RATE);
    expect(plan.sped).toBe(false);
    expect(planUtterance(cues, 0, 0, 2).rate).toBeCloseTo(2 * DEFAULT_BASE_RATE);
  });

  it('catches up on top of the base, never past MAX_SPEECH_SPEED before the playback rate', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(12)), cue(2, 3, words(40)), cue(3, 4, 'x')]);
    // 2.67 s at 4.5 syl/s into 2 s needs 1.33x rate 1, i.e. 1.11 over a base of 1.2: already fits.
    const a = planUtterance(cues, 0, 0, 1, { baseRate: 1.2 });
    expect(a.speed).toBeCloseTo((12 / SYLLABLES_PER_SECOND / 2 / 1.2) * 1.2);
    const b = planUtterance(cues, 0, 0, 1, { baseRate: 1 });
    expect(b.speed).toBeCloseTo(12 / SYLLABLES_PER_SECOND / 2);
    // A hopeless line: capped catch-up on a base of 1.2 is 1.92; on a base of 2 it would be 3.2, capped at 2.5.
    expect(planUtterance(cues, 1, 2, 1, { baseRate: 1.2 }).speed).toBeCloseTo(1.2 * MAX_CATCH_UP);
    const fast = planUtterance(cues, 1, 2, 2, { baseRate: 2 });
    expect(fast.speed).toBe(MAX_SPEECH_SPEED);
    expect(fast.rate).toBe(MAX_SPEECH_SPEED * 2);
  });

  it('clamps the setting and falls back to the default', () => {
    expect(clampBaseRate(1.5)).toBe(1.5);
    expect(clampBaseRate(0.5)).toBe(0.8);
    expect(clampBaseRate(3)).toBe(2);
    expect(clampBaseRate(undefined)).toBe(DEFAULT_BASE_RATE);
    expect(clampBaseRate(NaN)).toBe(DEFAULT_BASE_RATE);
    expect(clampBaseRate('1.5')).toBe(DEFAULT_BASE_RATE);
  });
});

describe('smoothing between lines', () => {
  it('goes up at once, and comes down one step per line unless a long silence came between', () => {
    expect(smoothSpeed(1.8, { speed: 1.2, gap: 0 })).toBe(1.8);
    expect(smoothSpeed(1.2, { speed: 1.8, gap: 0 })).toBeCloseTo(1.8 - RATE_STEP_DOWN);
    expect(smoothSpeed(1.2, { speed: 1.8, gap: RESET_GAP_S - 0.01 })).toBeCloseTo(1.7);
    expect(smoothSpeed(1.2, { speed: 1.8, gap: RESET_GAP_S })).toBe(1.2);
    expect(smoothSpeed(1.2, null)).toBe(1.2);
    expect(smoothSpeed(1.5, { speed: 1.55, gap: 0 })).toBe(1.5); // within one step: the target wins
    expect(smoothSpeed(3, { speed: 1, gap: 0 })).toBe(MAX_SPEECH_SPEED);
  });

  // One long line that needs the capped catch-up, then short lines that fit, each starting `silence` after the voice
  // ends the line before.
  const run = (silence: number) => {
    const raw = [cue(0, 2, words(30))];
    for (let k = 0; k < 9; k++) raw.push(cue(2 + 2 * k, 2 + 2 * k + 1.5, words(3)));
    const cues = prepareDubCues(raw);
    let s = createDubState();
    const speeds: number[] = [];
    const rates: number[] = [];
    for (let i = 0; i < cues.length; i++) {
      const start = cues[i]!.start;
      const step = dubTick(cues, s, { time: start, playbackRate: 1 });
      s = step.state;
      rates.push(speaks(step.commands)[0]!.rate);
      speeds.push(s.speaking!.speed);
      s = dubSpeechEnded(s, i, (cues[i + 1]?.start ?? start + 2) - silence);
    }
    return { speeds, rates, s };
  };

  it('after a fast line, the next lines come down gradually', () => {
    const { speeds, s } = run(0.5);
    // At the default base the speed cap binds before the catch-up cap: 1.65 * 1.6 = 2.64 is read at 2.5.
    expect(DEFAULT_BASE_RATE * MAX_CATCH_UP).toBeGreaterThan(MAX_SPEECH_SPEED);
    expect(speeds[0]).toBe(MAX_SPEECH_SPEED);
    for (let i = 1; i < speeds.length; i++) {
      expect(speeds[i]).toBeCloseTo(Math.max(DEFAULT_BASE_RATE, speeds[0]! - i * RATE_STEP_DOWN));
    }
    expect(speeds.at(-1)).toBe(DEFAULT_BASE_RATE);
    expect(s.stats.speedMax).toBe(MAX_SPEECH_SPEED);
    expect(s.stats.speedMin).toBe(DEFAULT_BASE_RATE);
    expect(s.stats.speedSum).toBeCloseTo(speeds.reduce((a, b) => a + b, 0));
    // Lines carried above the base count as sped up.
    expect(s.stats.speedups).toBe(speeds.filter((x) => x > DEFAULT_BASE_RATE + 1e-9).length);
  });

  it('a long silence resets to the base', () => {
    const { speeds } = run(RESET_GAP_S);
    expect(speeds.slice(1).every((x) => x === DEFAULT_BASE_RATE)).toBe(true);
  });

  it('a seek or pause resets to the base', () => {
    const cues = prepareDubCues([cue(0, 2, words(20)), cue(2, 3.5, words(3)), cue(4, 5, words(3))]);
    let s = dubTick(cues, createDubState(), { time: 0, playbackRate: 1 }).state;
    s = dubInterrupt(dubSpeechEnded(s, 0, 1.9));
    const step = dubTick(cues, s, { time: 2.1, playbackRate: 1 });
    expect(step.state.speaking!.speed).toBe(DEFAULT_BASE_RATE);
  });

  it('a line that cuts a fast one starts no slower than one step below it', () => {
    const cues = prepareDubCues([cue(0, 1.5, words(30)), cue(1.5, 4, words(3))]);
    let s = dubTick(cues, createDubState(), { time: 0, playbackRate: 1 }).state;
    const fast = s.speaking!.speed;
    const step = dubTick(cues, s, { time: 1.5, playbackRate: 1 });
    expect(step.commands.map((c) => c.type)).toEqual(['cancel', 'speak']);
    s = step.state;
    expect(s.speaking!.speed).toBeCloseTo(fast - RATE_STEP_DOWN);
  });
});

describe('calibration', () => {
  /** A voice that really reads `sps` syllables per second at rate 1, reading `n`-syllable lines at `rate`. */
  const measure = (sps: number, n: number, rate: number) => ({ text: words(n), seconds: n / sps / rate, rate });

  it('starts at the provisional estimate and converges toward the voice', () => {
    let cal = createCalibration();
    expect(cal.syllablesPerSecond).toBe(SYLLABLES_PER_SECOND);
    for (let i = 0; i < 20; i++) cal = calibrate(cal, measure(3.4, 6 + (i % 5), 1.2 + (i % 3) * 0.2));
    expect(cal.syllablesPerSecond).toBeCloseTo(3.4, 1);
    expect(cal.samples).toBe(20);
    // One step moves a quarter of the way.
    const one = calibrate(createCalibration(), measure(6.5, 8, 1));
    expect(one.syllablesPerSecond).toBeCloseTo(4.5 + CALIBRATION_WEIGHT * 2);
  });

  it('ignores short lines and nonsensical measurements', () => {
    const cal = createCalibration();
    expect(calibrate(cal, measure(3, 2, 1))).toBe(cal);
    expect(calibrate(cal, { text: words(5), seconds: 0, rate: 1 })).toBe(cal);
    expect(calibrate(cal, { text: words(5), seconds: NaN, rate: 1 })).toBe(cal);
    expect(calibrate(cal, { text: words(5), seconds: 1, rate: 0 })).toBe(cal);
  });

  it('stays within its range', () => {
    let cal = createCalibration();
    for (let i = 0; i < 50; i++) cal = calibrate(cal, measure(30, 8, 1));
    expect(cal.syllablesPerSecond).toBeCloseTo(MAX_CALIBRATED_SPS, 3);
    for (let i = 0; i < 50; i++) cal = calibrate(cal, measure(0.5, 8, 1));
    expect(cal.syllablesPerSecond).toBeCloseTo(MIN_CALIBRATED_SPS, 3);
    expect(cal.syllablesPerSecond).toBeGreaterThanOrEqual(MIN_CALIBRATED_SPS);
  });

  it('feeds the plan: a slower voice makes the same line need more speed', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(12)), cue(2, 3, 'sau')]);
    expect(planUtterance(cues, 0, 0, 1, { syllablesPerSecond: 4.5 }).speed).toBe(DEFAULT_BASE_RATE);
    expect(planUtterance(cues, 0, 0, 1, { syllablesPerSecond: 3 }).speed).toBeCloseTo(12 / 3 / 2);
  });
});

describe('speechText', () => {
  it('turns ellipses and runs of punctuation into a single mark', () => {
    expect(speechText('Anh... đi đi')).toBe('Anh, đi đi');
    expect(speechText('Anh … đi đi')).toBe('Anh, đi đi');
    expect(speechText('Anh…đi đi')).toBe('Anh, đi đi');
    expect(speechText('Thôi được...')).toBe('Thôi được.');
    expect(speechText('Thôi được…')).toBe('Thôi được.');
    expect(speechText('...Thôi được')).toBe('Thôi được');
    expect(speechText('Thật sao?! Không thể')).toBe('Thật sao? Không thể');
    expect(speechText('Cút đi!!!')).toBe('Cút đi!');
    expect(speechText('Sư phụ, ... con về rồi')).toBe('Sư phụ, con về rồi');
    expect(speechText('Đi. . . mau')).toBe('Đi, mau');
  });

  it('leaves single marks, ordinary commas included, alone', () => {
    expect(speechText('Sư phụ, con đã về rồi!')).toBe('Sư phụ, con đã về rồi!');
    expect(speechText('Được. Đi thôi?')).toBe('Được. Đi thôi?');
    expect(speechText('  hai   khoảng  ')).toBe('hai khoảng');
  });

  it('is what the scheduler hands to the voice, with the same syllables', () => {
    const cues = prepareDubCues([cue(0, 2, 'Anh... đi đi')]);
    const step = dubTick(cues, createDubState(), { time: 0, playbackRate: 1 });
    expect(speaks(step.commands)[0]!.text).toBe('Anh, đi đi');
    expect(countSyllables('Anh, đi đi')).toBe(countSyllables('Anh... đi đi'));
  });
});

describe('early ends', () => {
  it('counts utterances that finish while their line is still on screen, with the margin in video seconds', () => {
    const cues = prepareDubCues([cue(0, 2, words(3)), cue(3, 4, words(3)), cue(5, 6, words(3))]);
    let s = dubTick(cues, createDubState(), { time: 0, playbackRate: 1 }).state;
    s = dubSpeechEnded(s, 0, 1.25); // 0.75 s before the line's end
    s = dubTick(cues, s, { time: 3, playbackRate: 1 }).state;
    s = dubSpeechEnded(s, 1, 4.2); // after the line's end: not early
    s = dubTick(cues, s, { time: 5, playbackRate: 1 }).state;
    s = dubSpeechEnded(s, 2, 5.5, false); // did not run to its end: not counted
    expect(s.stats.early).toBe(1);
    expect(s.stats.earlySum).toBeCloseTo(0.75);
    expect(s.stats.earlyMax).toBeCloseTo(0.75);
    // Without a measured time (estimated end) nothing is counted either.
    let t = dubTick(cues, createDubState(), { time: 0, playbackRate: 1 }).state;
    t = dubSpeechEnded(t, 0);
    expect(t.stats.early).toBe(0);
  });
});

const clock = (time: number, playbackRate = 1) => ({ time, playbackRate });

describe('overlapping lines (imported files)', () => {
  it('reads two lines that start together one after the other, in start order, without cutting', () => {
    const cues = prepareDubCues([cue(0, 4, 'người thứ nhất nói'), cue(0, 4, 'người thứ hai đáp')]);
    const first = dubTick(cues, createDubState(), clock(0.05), BASE1);
    expect(speaks(first.commands).map((c) => c.index)).toEqual([0]);
    // Line 1 is on screen with line 0: queued behind it, not cut in.
    const waiting = dubTick(cues, first.state, clock(0.1), BASE1);
    expect(waiting.commands).toEqual([]);
    expect(waiting.state.queued).toBe(1);
    const ended = dubSpeechEnded(waiting.state, 0, 1.2);
    const second = dubTick(cues, ended, clock(1.2), BASE1);
    expect(speaks(second.commands).map((c) => c.index)).toEqual([1]);
    expect(second.state.stats.cuts).toBe(0);
    expect(second.state.stats.spoken).toBe(2);
  });

  it('a line starting inside a long one waits for it, even when far from its end', () => {
    // A sign for 10 s, dialogue from 2 s: the sign is read first, the dialogue right after.
    const cues = prepareDubCues([cue(0, 10, words(20)), cue(2, 5, 'xin chào')]);
    let st = dubTick(cues, createDubState(), clock(0), BASE1).state;
    const at2 = dubTick(cues, st, clock(2), BASE1);
    expect(at2.commands).toEqual([]);
    expect(at2.state.queued).toBe(1);
    st = dubSpeechEnded(at2.state, 0, 3);
    const after = dubTick(cues, st, clock(3), BASE1);
    expect(speaks(after.commands).map((c) => c.index)).toEqual([1]);
    expect(after.state.stats.cuts).toBe(0);
  });

  it('three lines at once: each waits its turn; lines that ended meanwhile are skipped', () => {
    const cues = prepareDubCues([cue(0, 3, 'một hai'), cue(0, 3, 'ba bốn'), cue(0, 1, 'năm sáu')]);
    let st = dubTick(cues, createDubState(), clock(0), BASE1).state;
    st = dubTick(cues, st, clock(0.1), BASE1).state;
    expect(st.queued).toBe(1);
    // Line 2 waits unclaimed while line 1 is queued.
    expect(dubTick(cues, st, clock(0.2), BASE1).state.claimed).toBe(1);
    st = dubSpeechEnded(st, 0, 0.6);
    let step = dubTick(cues, st, clock(0.6), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([1]);
    step = dubTick(cues, step.state, clock(0.7), BASE1);
    expect(step.state.queued).toBe(2);
    // Line 2 left the screen at 1 while line 1 was read; it was queued already, so it is still read.
    st = dubSpeechEnded(step.state, 1, 1.4);
    step = dubTick(cues, st, clock(1.4), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([2]);
    expect(step.state.stats.cuts).toBe(0);
  });

  it('after a seek into overlapping lines, reads the line that appeared last, not a long one from earlier', () => {
    // A sign on screen for minutes must not be read in place of the line the viewer just saw appear.
    const cues = prepareDubCues([cue(0, 300, 'biển hiệu'), cue(5, 6, 'qua rồi'), cue(9, 12, 'đang nói')]);
    let st = dubTick(cues, createDubState(), clock(1), BASE1).state;
    st = dubInterrupt(st);
    const step = dubTick(cues, st, clock(10), BASE1);
    expect(speaks(step.commands).map((c) => c.index)).toEqual([2]);
    const next = dubTick(cues, step.state, clock(10.1), BASE1);
    expect(next.commands).toEqual([]);
    expect(next.state.queued).toBeNull();
    // Lines that appeared together are still read in start order, the first of them first.
    const together = prepareDubCues([cue(0, 300, 'biển'), cue(9, 12, 'một'), cue(9, 12, 'hai')]);
    const both = dubTick(together, createDubState(), clock(10), BASE1);
    expect(speaks(both.commands).map((c) => c.index)).toEqual([1]);
    expect(dubTick(together, both.state, clock(10.1), BASE1).state.queued).toBe(2);
  });

  it('gives an overlapped line the middle of the shared time as its window', () => {
    const cues = prepareDubCues([cue(0, 4, 'một'), cue(0, 4, 'hai'), cue(6, 8, 'ba')]);
    expect(planUtterance(cues, 0, 0, 1, BASE1).window).toBeCloseTo(2);
    expect(planUtterance(cues, 1, 2, 1, BASE1).window).toBeCloseTo(4); // to the next start
    const nested = prepareDubCues([cue(0, 10, 'biển'), cue(2, 4, 'nói')]);
    expect(planUtterance(nested, 0, 0, 1, BASE1).window).toBeCloseTo(2);
  });
});

/**
 * The scheduler as it was before overlapping lines were handled (only the most recent line to start counted), kept
 * here to check that lines that do not overlap, as in every scanned episode, are scheduled exactly as before.
 */
function legacyTick(cues: readonly Cue[], state: DubState, time: number, rate: number): DubCommand[] {
  const commands: DubCommand[] = [];
  let lo = 0;
  let hi = cues.length - 1;
  let latest = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.start <= time) {
      latest = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const sp = state.speaking;
  const remaining = (s: NonNullable<typeof sp>) => (s.startedAt + s.estimate / s.speed - time) / rate;
  let speaking = sp !== null;
  let queued = state.queued;
  const speak = (i: number) => {
    commands.push({ type: 'speak', index: i, text: '', rate: 0, sped: false });
    speaking = true;
  };
  if (latest > state.claimed) {
    if (!sp) {
      if (time < cues[latest]!.end) speak(latest);
    } else if (remaining(sp) < FINISH_THRESHOLD_S) queued = latest;
    else {
      commands.push({ type: 'cancel' });
      queued = null;
      speak(latest);
    }
  }
  if (!speaking && queued !== null) {
    speak(queued);
  } else if (sp && commands.length === 0 && queued !== null && remaining(sp) < -MAX_OVERRUN_S) {
    commands.push({ type: 'cancel' });
    speak(queued);
  }
  return commands;
}

describe('lines that do not overlap (scanned episodes)', () => {
  it('are scheduled exactly as before, on random episodes, clocks and utterance ends', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let run = 0; run < 40; run++) {
      const list: Cue[] = [];
      let t = rnd() * 2;
      for (let i = 0; i < 30; i++) {
        const start = t;
        t += 0.3 + rnd() * 3;
        list.push(cue(start, t, words(1 + Math.floor(rnd() * 14))));
        // Back to back about half the time (as the scan closes one line when the next opens), else a gap.
        if (rnd() < 0.5) t += rnd() * 2;
      }
      const cues = prepareDubCues(list);
      let state = createDubState();
      let time = 0;
      const rate = rnd() < 0.3 ? 2 : 1;
      while (time < t + 2) {
        // Mostly frame-sized steps, sometimes a long one (a busy main thread) that jumps over whole lines.
        time += rnd() < 0.1 ? 0.5 + rnd() * 3 : 0.02 + rnd() * 0.4;
        if (state.speaking && rnd() < 0.3) state = dubSpeechEnded(state, state.speaking.index, time);
        const want = legacyTick(cues, state, time, rate).map((c) => (c.type === 'speak' ? `speak ${c.index}` : c.type));
        const step = dubTick(cues, state, { time, playbackRate: rate }, BASE1);
        const got = step.commands.map((c) => (c.type === 'speak' ? `speak ${c.index}` : c.type));
        expect(got, `run ${run} at ${time.toFixed(2)}`).toEqual(want);
        state = step.state;
      }
    }
  });
});
