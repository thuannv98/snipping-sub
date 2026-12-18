import { describe, expect, it } from 'vitest';
import {
  FINISH_THRESHOLD_S,
  LAST_CUE_TAIL_S,
  MAX_CATCH_UP,
  MAX_OVERRUN_S,
  SYLLABLES_PER_SECOND,
  countSyllables,
  createDubState,
  dubInterrupt,
  dubSpeechEnded,
  dubTick,
  estimateSpeechSeconds,
  planUtterance,
  prepareDubCues,
  type DubCommand,
  type DubState,
} from '../../lib/dub';
import type { Cue } from '../../lib/types';

const cue = (start: number, end: number, text?: string): Cue => ({ start, end, source: 'x', text });
/** A line of `n` syllables. */
const words = (n: number): string => Array.from({ length: n }, () => 'ta').join(' ');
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
});

describe('planUtterance', () => {
  it('reads a line that exactly fits its window at rate 1', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]); // 9 syllables = 2 s, window 2 s
    const plan = planUtterance(cues, 0, 0, 1);
    expect(plan.rate).toBe(1);
    expect(plan.catchUp).toBe(1);
    expect(plan.sped).toBe(false);
  });

  it('speeds up a long line, but never above the cap', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(12)), cue(2, 3, 'sau'), cue(10, 11, words(40)), cue(11, 12, 'x')]);
    const a = planUtterance(cues, 0, 0, 1); // 2.67 s into 2 s
    expect(a.rate).toBeCloseTo(12 / SYLLABLES_PER_SECOND / 2);
    expect(a.rate).toBeGreaterThan(1);
    expect(a.sped).toBe(true);
    const b = planUtterance(cues, 2, 10, 1); // 8.9 s into 1 s
    expect(b.rate).toBe(MAX_CATCH_UP);
  });

  it('measures the window from the given time, so a late start reads faster', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]);
    expect(planUtterance(cues, 0, 0.5, 1).rate).toBeCloseTo(2 / 1.5);
  });

  it('gives the last line its own duration plus a tail', () => {
    const cues = prepareDubCues([cue(0, 1, words(9))]);
    expect(planUtterance(cues, 0, 0, 1).window).toBe(1 + LAST_CUE_TAIL_S);
  });

  it('doubles the speech rate on a 2x video, with the cap applying to the catch-up only', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, words(40)), cue(3, 4, 'x')]);
    expect(planUtterance(cues, 0, 0, 2).rate).toBe(2);
    const capped = planUtterance(cues, 1, 2, 2);
    expect(capped.catchUp).toBe(MAX_CATCH_UP);
    expect(capped.rate).toBeCloseTo(MAX_CATCH_UP * 2);
  });
});

describe('dubTick', () => {
  const clock = (time: number, playbackRate = 1) => ({ time, playbackRate });

  it('speaks a line once when it starts, and nothing more while it is read', () => {
    const cues = prepareDubCues([cue(1, 2, words(4)), cue(5, 6, words(4))]);
    let s = createDubState();
    expect(dubTick(cues, s, clock(0.5)).commands).toEqual([]);
    const step = dubTick(cues, s, clock(1.05));
    expect(speaks(step.commands).map((c) => c.index)).toEqual([0]);
    s = step.state;
    expect(dubTick(cues, s, clock(1.3)).commands).toEqual([]);
  });

  describe('when the next line arrives while the current one is still read', () => {
    // Line 0 has `syllables` and a 1.5 s window, so it is read at the capped catch-up and may still be going at 1.5.
    const setup = (syllables: number) => {
      const nextStart = 1.5;
      const cues = prepareDubCues([cue(0, nextStart, words(syllables)), cue(nextStart, nextStart + 2, words(4))]);
      const first = dubTick(cues, createDubState(), clock(0));
      return { cues, state: first.state, plan: planUtterance(cues, 0, 0, 1) };
    };

    it('finishes the current line when less than the threshold is left, then speaks the next', () => {
      // 12 syllables at 1.6x end at 1.67: 0.17 s left when line 1 arrives at 1.5.
      const { cues, state, plan } = setup(12);
      const endsAt = plan.estimate / plan.catchUp;
      expect(endsAt - 1.5).toBeLessThan(FINISH_THRESHOLD_S);
      const atNext = dubTick(cues, state, clock(1.5));
      expect(atNext.commands).toEqual([]);
      expect(atNext.state.queued).toBe(1);
      expect(atNext.state.stats.waits).toBe(1);

      const ended = dubSpeechEnded(atNext.state, 0);
      const after = dubTick(cues, ended, clock(endsAt));
      expect(after.commands.map((c) => c.type)).toEqual(['speak']);
      expect(speaks(after.commands)[0]!.index).toBe(1);
      expect(after.state.stats.cuts).toBe(0);
    });

    it('cuts the current line when more than the threshold is left', () => {
      // 20 syllables at 1.6x end at 2.78: 1.28 s left when line 1 arrives at 1.5.
      const { cues, state, plan } = setup(20);
      const endsAt = plan.estimate / plan.catchUp;
      expect(endsAt - 1.5).toBeGreaterThan(FINISH_THRESHOLD_S);
      const step = dubTick(cues, state, clock(1.5));
      expect(step.commands.map((c) => c.type)).toEqual(['cancel', 'speak']);
      expect(speaks(step.commands)[0]!.index).toBe(1);
      expect(step.state.stats.cuts).toBe(1);
    });

    it('decides on either side of the threshold, measured in wall time', () => {
      // Line 0 is being read at catch-up 1 and is estimated to end at 2; line 1 arrives at a chosen time.
      const decide = (arriveAt: number, playbackRate: number) => {
        const cues = prepareDubCues([cue(0, 1, words(9)), cue(arriveAt, arriveAt + 2, 'sau')]);
        const s: DubState = {
          ...createDubState(),
          speaking: { index: 0, startedAt: 0, estimate: 2, catchUp: 1 },
          claimed: 0,
        };
        return dubTick(cues, s, clock(arriveAt, playbackRate)).commands.map((c) => c.type);
      };
      expect(decide(2 - 0.69, 1)).toEqual([]); // 0.69 s left: finish
      expect(decide(2 - 0.71, 1)).toEqual(['cancel', 'speak']); // 0.71 s left: cut
      // At 2x, 1.3 video seconds left is 0.65 wall seconds: finish.
      expect(decide(2 - 1.3, 2)).toEqual([]);
      expect(decide(2 - 1.5, 2)).toEqual(['cancel', 'speak']);
    });

    it('cuts a queued wait that runs far past the estimate (no end reported)', () => {
      const { cues, state, plan } = setup(12);
      const endsAt = plan.estimate / plan.catchUp;
      const queued = dubTick(cues, state, clock(1.5)).state;
      expect(queued.queued).toBe(1);
      expect(dubTick(cues, queued, clock(endsAt + MAX_OVERRUN_S - 0.05)).commands).toEqual([]);
      const step = dubTick(cues, queued, clock(endsAt + MAX_OVERRUN_S + 0.05));
      expect(step.commands.map((c) => c.type)).toEqual(['cancel', 'speak']);
    });
  });

  it('ignores the late end of a cancelled utterance', () => {
    const cues = prepareDubCues([cue(0, 1, words(20)), cue(1, 3, words(4))]);
    let s = dubTick(cues, createDubState(), clock(0)).state;
    s = dubTick(cues, s, clock(1)).state; // cut, now reading line 1
    expect(s.speaking?.index).toBe(1);
    expect(dubSpeechEnded(s, 0).speaking?.index).toBe(1);
    expect(dubSpeechEnded(s, 1).speaking).toBeNull();
  });

  it('after a seek, reads the line on screen at the new time and never lines already passed', () => {
    const cues = prepareDubCues([cue(1, 3, 'một'), cue(5, 7, 'hai'), cue(9, 11, 'ba'), cue(13, 15, 'bốn')]);
    let s = dubTick(cues, createDubState(), clock(1)).state;
    // Seek forward into the middle of line 2.
    s = dubInterrupt(s);
    let step = dubTick(cues, s, clock(10));
    expect(speaks(step.commands).map((c) => c.index)).toEqual([2]);
    // Seek back into a gap after line 0: nothing until line 1 starts.
    s = dubInterrupt(step.state);
    step = dubTick(cues, s, clock(4));
    expect(step.commands).toEqual([]);
    step = dubTick(cues, step.state, clock(5));
    expect(speaks(step.commands).map((c) => c.index)).toEqual([1]);
    // Resume after a pause mid-line reads the showing line again.
    s = dubInterrupt(step.state);
    step = dubTick(cues, s, clock(6));
    expect(speaks(step.commands).map((c) => c.index)).toEqual([1]);
  });

  it('passes the playback rate into the speech rate', () => {
    const cues = prepareDubCues([cue(0, 1.8, words(9)), cue(2, 3, 'sau')]);
    const step = dubTick(cues, createDubState(), clock(0, 2));
    expect(speaks(step.commands)[0]!.rate).toBe(2);
  });

  it('does nothing on a non-finite time or a zero rate', () => {
    const cues = prepareDubCues([cue(0, 1, 'một')]);
    expect(dubTick(cues, createDubState(), clock(NaN)).commands).toEqual([]);
    expect(dubTick(cues, createDubState(), clock(0, 0)).commands).toEqual([]);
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
        const step = dubTick(cues, s, { time, playbackRate });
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
