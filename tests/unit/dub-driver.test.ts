import { describe, expect, it } from 'vitest';
import {
  createDubDriver,
  formatDubDiag,
  VOICE_WAIT_MS,
  type DubDriverDeps,
  type DubSource,
  type DubUtterance,
  type DubVideo,
  type DubVoice,
} from '../../lib/dub-driver';
import { DEFAULT_BASE_RATE, SYLLABLES_PER_SECOND, countSyllables, createCalibration } from '../../lib/dub';
import { FADE_STEPS, HOLD_GAP_S, RESTORE_FADE_MS, tailLevel } from '../../lib/duck';
import type { DubOptions } from '../../lib/overlay-protocol';
import type { Cue } from '../../lib/types';

const LINH: DubVoice = { name: 'Linh', lang: 'vi-VN', localService: true, voiceURI: 'Linh' };
const SAMANTHA: DubVoice = { name: 'Samantha', lang: 'en-US', localService: true, voiceURI: 'Samantha' };
/** A fresh object for the same voice, as Chrome hands out when it reloads its voice list. */
const copy = (v: DubVoice): DubVoice => ({ ...v });

class FakeVideo implements DubVideo {
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  private vol = 0.8;
  volumeWrites: number[] = [];
  private listeners = new Map<string, Set<() => void>>();
  get volume() {
    return this.vol;
  }
  set volume(v: number) {
    this.vol = v;
    this.volumeWrites.push(v);
    this.emit('volumechange');
  }
  /** A volume change by someone other than the driver. */
  setVolumeExternally(v: number) {
    this.vol = v;
    this.emit('volumechange');
  }
  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  listenerCount() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
}

/**
 * Like Chrome: an utterance whose voice object is not in the current `getVoices()` list is read with the default
 * voice (`used` records the voice really heard). `speak` fires `start` at once.
 */
class FakeSynth {
  voices: DubVoice[] = [LINH];
  defaultVoice: DubVoice = SAMANTHA;
  spoken: DubUtterance[] = [];
  used: DubVoice[] = [];
  cancels = 0;
  /** speak() fails at once with this error (the autoplay rule: 'not-allowed'). */
  failWith: string | null = null;
  private voiceListeners = new Set<() => void>();
  speak(u: DubUtterance) {
    this.spoken.push(u);
    this.used.push(u.voice && this.voices.includes(u.voice) ? u.voice : this.defaultVoice);
    if (this.failWith) return void u.onerror?.({ error: this.failWith });
    u.onstart?.({});
  }
  cancel() {
    this.cancels++;
  }
  getVoices() {
    return this.voices;
  }
  addEventListener(_t: 'voiceschanged', fn: () => void) {
    this.voiceListeners.add(fn);
  }
  removeEventListener(_t: 'voiceschanged', fn: () => void) {
    this.voiceListeners.delete(fn);
  }
  voicesChanged(voices: DubVoice[]) {
    this.voices = voices;
    for (const fn of [...this.voiceListeners]) fn();
  }
  /** The voice reached the end of the last utterance. */
  finish() {
    const u = this.spoken.at(-1)!;
    u.onend?.({});
  }
}

/** Cue k: [2k + 0.5, 2k + 1.7), three syllables. */
const CUES: Cue[] = Array.from({ length: 10 }, (_, k) => ({
  start: 2 * k + 0.5,
  end: 2 * k + 1.7,
  source: `s${k}`,
  text: `câu số ${k}`,
}));

function harness() {
  const video = new FakeVideo();
  const synth = new FakeSynth();
  let src: DubSource | null = { video, cues: CUES, lead: 0, editing: false, key: 'ep1' };
  let frames: Array<() => void> = [];
  let now = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  let nextTimer = 1;
  let userActive = false;
  let activationCb: (() => void) | null = null;
  const reports: string[] = [];
  const notices: Array<string | null> = [];
  /** "choice -> voice used" each time the user was shown that the chosen voice is missing. */
  const missing: string[] = [];
  let canTell = true;
  const deps: DubDriverDeps = {
    synth,
    createUtterance: (text) => ({ text, lang: '', rate: 1, voice: null, onstart: null, onend: null, onerror: null }),
    source: () => src,
    requestFrame: (cb) => {
      frames.push(cb);
      return frames.length;
    },
    cancelFrame: () => {
      frames = [];
    },
    setTimeout: (cb, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, cb });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id),
    now: () => now,
    userActive: () => userActive,
    hasBeenActive: () => true,
    onActivation: (cb) => {
      activationCb = cb;
      return () => (activationCb = null);
    },
    report: (line) => reports.push(line),
    notice: (kind) => notices.push(kind),
    voiceMissing: (choice, using) => {
      if (!canTell) return false;
      missing.push(`${choice} -> ${using.name}`);
      return true;
    },
  };
  const driver = createDubDriver(deps);
  /** Advance the wall clock (timers) and run one frame at video time `t`. */
  const frame = (t?: number) => {
    if (t !== undefined) video.currentTime = t;
    const run = frames;
    frames = [];
    for (const cb of run) cb();
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, tm] of [...timers]) {
      if (tm.at > now) continue;
      timers.delete(id);
      tm.cb();
    }
  };
  const texts = () => synth.spoken.map((u) => u.text);
  return {
    video,
    synth,
    driver,
    frame,
    advance,
    texts,
    reports,
    notices,
    missing,
    setCanTell: (v: boolean) => (canTell = v),
    setSource: (s: DubSource | null) => (src = s),
    source: () => src!,
    setUserActive: (v: boolean) => (userActive = v),
    activate: () => activationCb?.(),
    pendingTimers: () => timers.size,
  };
}

async function playing(h: ReturnType<typeof harness>, duck = 0.25, rate = DEFAULT_BASE_RATE) {
  const status = await h.driver.configure({ on: true, duck, rate });
  h.video.paused = false;
  return status;
}

describe('dub driver', () => {
  it('reads each line once during continuous play, with the chosen voice', async () => {
    const h = harness();
    const status = await playing(h);
    expect(status).toEqual({ on: true, overlay: true, activation: true, voice: 'Linh (vi-VN)' });
    for (let t = 0; t < 20; t += 0.05) {
      h.frame(t);
      // The voice ends each line well before the next one (3 syllables, about 0.7 s).
      const last = h.synth.spoken.at(-1);
      if (last && last.onend && t > 0.9 + 2 * (h.synth.spoken.length - 1)) h.synth.finish();
    }
    expect(h.texts()).toEqual(CUES.map((c) => c.text));
    // At the default base speed: every line fits its window, so none is read faster than the base.
    expect(h.synth.spoken.every((u) => u.voice === LINH && u.lang === 'vi-VN' && u.rate === DEFAULT_BASE_RATE)).toBe(
      true,
    );
    expect(h.synth.used.every((v) => v === LINH)).toBe(true);
    expect(h.synth.cancels).toBe(0);
  });

  it('reads at the scheduler rate, which follows the playback rate', async () => {
    const h = harness();
    await playing(h);
    h.video.playbackRate = 2;
    h.frame(0.6);
    expect(h.synth.spoken[0]!.rate).toBeCloseTo(2 * DEFAULT_BASE_RATE);
  });

  it('reads at the base speed from the settings, and a new one applies from the next line', async () => {
    const h = harness();
    await playing(h, 0.25, 1.5);
    h.frame(0.6);
    expect(h.synth.spoken[0]!.rate).toBe(1.5);
    await h.driver.configure({ on: true, duck: 0.25, rate: 0.9 });
    // The voice ends each line 0.7 s before the next one: a short silence, so the speed comes down one step a line.
    const endAt = (t: number) => {
      h.video.currentTime = t;
      h.synth.finish();
    };
    endAt(1.9);
    h.frame(2.6);
    expect(h.synth.spoken[1]!.rate).toBeCloseTo(1.4);
    endAt(3.9);
    h.frame(4.6);
    expect(h.synth.spoken[2]!.rate).toBeCloseTo(1.3);
    // A silence of 1.5 s or more: straight back to the base.
    endAt(5.1);
    h.frame(6.6);
    expect(h.synth.spoken[3]!.rate).toBeCloseTo(0.9);
  });

  it('stops at once on pause and seek, and reads the line on screen when playing again', async () => {
    const h = harness();
    await playing(h);
    h.frame(4.6);
    expect(h.texts()).toEqual(['câu số 2']);
    h.video.paused = true;
    h.video.emit('pause');
    expect(h.synth.cancels).toBe(1);
    h.frame(4.7);
    expect(h.synth.spoken).toHaveLength(1);
    // Playing again inside the same line: it is read again from the start.
    h.video.paused = false;
    h.frame(4.8);
    expect(h.texts()).toEqual(['câu số 2', 'câu số 2']);
    // A seek backwards: stop, then the line at the new time.
    h.video.seeking = true;
    h.video.emit('seeking');
    expect(h.synth.cancels).toBe(2);
    h.frame(0.9);
    h.video.seeking = false;
    h.frame(0.9);
    expect(h.texts().at(-1)).toBe('câu số 0');
  });

  it('keeps reading the line on a rate change, and reads the next line at the new rate', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.video.playbackRate = 2;
    h.video.emit('ratechange');
    h.frame(0.7);
    expect(h.synth.cancels).toBe(0);
    expect(h.texts()).toEqual(['câu số 0']);
    h.synth.finish();
    h.frame(2.6);
    expect(h.texts()).toEqual(['câu số 0', 'câu số 1']);
    expect(h.synth.spoken[1]!.rate).toBeCloseTo(2 * DEFAULT_BASE_RATE);
  });

  it('ignores the late end of a cancelled utterance', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    const first = h.synth.spoken[0]!;
    h.video.emit('seeking');
    h.frame(0.7);
    expect(h.synth.spoken).toHaveLength(2); // the same line again, from the start
    first.onerror?.({ error: 'interrupted' }); // arrives after the new one started
    h.frame(0.8);
    h.frame(2.6);
    // Still speaking the second one: the new line waits or cuts, it is not started as if the voice were idle.
    expect(h.synth.spoken).toHaveLength(3);
    expect(h.texts()).toEqual(['câu số 0', 'câu số 0', 'câu số 1']);
  });

  it('ducks the volume while reading, and gives back the exact volume at once on dub off', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    expect(h.video.volume).toBeCloseTo(0.8 * 0.25);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.video.volume).toBe(0.8);
    expect(h.video.listenerCount()).toBe(0);
    expect(h.pendingTimers()).toBe(0);
  });

  it('adopts a volume the user sets while ducked, and counts one the page sets by itself', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.setUserActive(true);
    h.video.setVolumeExternally(0.5); // the user drags the slider while ducked
    h.frame(0.7); // still reading: not ducked again
    expect(h.video.volume).toBe(0.5);
    h.synth.finish();
    h.advance(RESTORE_FADE_MS);
    expect(h.video.volume).toBe(0.5); // not fought, and not put back to 0.8
    h.setUserActive(false);
    h.frame(2.6);
    expect(h.video.volume).toBeCloseTo(0.5 * 0.25);
    h.video.setVolumeExternally(1); // the page resets it, no gesture
    h.synth.finish();
    h.advance(RESTORE_FADE_MS);
    expect(h.video.volume).toBe(1);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.video.volume).toBe(1);
    expect(h.reports.at(-1)).toContain('page reset the volume 1 times while ducked');
  });

  it('applies a new duck factor at once', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    await h.driver.configure({ on: true, duck: 0.5, rate: 1 });
    expect(h.video.volume).toBeCloseTo(0.4);
  });

  it('stays quiet while a line is edited, and stops when the overlay goes away', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.setSource({ ...h.source(), editing: true });
    h.frame(0.7);
    expect(h.synth.cancels).toBe(1);
    h.frame(2.6);
    expect(h.synth.spoken).toHaveLength(1);
    h.setSource({ ...h.source(), editing: false });
    h.frame(2.7);
    expect(h.texts().at(-1)).toBe('câu số 1');
    h.setSource(null);
    h.frame(2.8);
    expect(h.synth.cancels).toBe(2);
    expect(h.video.volume).toBe(0.8);
    expect(h.video.listenerCount()).toBe(0);
  });

  it('a page scan (no source) on the same video: quiet and hands off for the scan, then reads again', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    expect(h.video.volume).toBeCloseTo(0.8 * 0.25);
    // The overlay content script yields no source while the video carries the scan mark (sync is called at once).
    const src = h.source();
    h.setSource(null);
    h.driver.sync();
    expect(h.synth.cancels).toBe(1);
    expect(h.video.volume).toBe(0.8);
    expect(h.video.listenerCount()).toBe(0);
    // The scan fast-forwards over several lines: nothing is read and the volume is not touched.
    const writes = h.video.volumeWrites.length;
    h.video.playbackRate = 8;
    for (const t of [1, 3, 5, 7, 9]) h.frame(t);
    expect(h.synth.spoken).toHaveLength(1);
    expect(h.video.volumeWrites).toHaveLength(writes);
    // The scan puts the video back (paused, rate 1) and the mark goes: the source returns on the same element.
    h.video.playbackRate = 1;
    h.video.paused = true;
    h.video.currentTime = 0.6;
    h.setSource(src);
    h.driver.sync();
    h.frame(0.6);
    expect(h.synth.spoken).toHaveLength(1);
    h.video.paused = false;
    h.frame(2.6);
    expect(h.texts().at(-1)).toBe('câu số 1');
    expect(h.video.volume).toBeCloseTo(0.8 * 0.25);
  });

  it('moves to a new video element: restores the old one and remembers the new volume', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    const other = new FakeVideo();
    other.setVolumeExternally(0.6);
    other.paused = false;
    other.currentTime = 0.6;
    h.setSource({ ...h.source(), video: other, key: 'ep2' });
    h.frame();
    expect(h.video.volume).toBe(0.8);
    expect(h.video.listenerCount()).toBe(0);
    expect(other.volume).toBeCloseTo(0.6 * 0.25);
    expect(h.reports.some((r) => r.startsWith('Dub: started 1 utterances for 10 lines'))).toBe(true);
  });

  it('does not restart the line when the same cues are sent again, but does for changed ones', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.setSource({ ...h.source(), cues: CUES.map((c) => ({ ...c })) });
    h.frame(0.7);
    expect(h.synth.cancels).toBe(0);
    h.setSource({ ...h.source(), cues: CUES.map((c, i) => (i === 0 ? { ...c, text: 'đã sửa' } : c)) });
    h.frame(0.8);
    expect(h.synth.cancels).toBe(1);
    expect(h.texts().at(-1)).toBe('đã sửa');
  });

  it('off: never speaks, cancels or touches the volume', async () => {
    const h = harness();
    h.video.paused = false;
    for (let t = 0; t < 5; t += 0.1) h.frame(t);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    h.video.emit('pause');
    expect(h.synth.spoken).toHaveLength(0);
    expect(h.synth.cancels).toBe(0);
    expect(h.video.volumeWrites).toEqual([]);
    expect(h.video.listenerCount()).toBe(0);
  });

  it('turned off mid-line: cancels and makes no more calls', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.synth.cancels).toBe(1);
    const writes = h.video.volumeWrites.length;
    for (let t = 1; t < 8; t += 0.1) h.frame(t);
    expect(h.synth.spoken).toHaveLength(1);
    expect(h.video.volumeWrites).toHaveLength(writes);
  });

  it('reports no voice, and waits for a voice list that loads late', async () => {
    const h = harness();
    h.synth.voices = [{ name: 'Samantha', lang: 'en-US' }];
    const none = h.driver.configure({ on: true, duck: 0.25, rate: 1 });
    h.advance(VOICE_WAIT_MS);
    expect(await none).toMatchObject({ on: false, reason: 'no-voice' });
    expect(h.driver.on).toBe(false);

    h.synth.voices = [];
    const later = h.driver.configure({ on: true, duck: 0.25, rate: 1 });
    h.synth.voicesChanged([LINH]);
    expect(await later).toMatchObject({ on: true, voice: 'Linh (vi-VN)' });
  });

  it('when Chrome refuses to speak, says so and starts again on the next click', async () => {
    const h = harness();
    await playing(h);
    h.synth.failWith = 'not-allowed';
    h.frame(0.6);
    expect(h.notices).toEqual(['blocked']);
    expect(h.video.volume).toBe(0.8);
    h.frame(0.7);
    expect(h.synth.spoken).toHaveLength(1); // no retry on every frame
    h.synth.failWith = null;
    h.activate();
    expect(h.notices).toEqual(['blocked', null]);
    expect(h.texts()).toEqual(['câu số 0', 'câu số 0']);
    expect(h.reports.at(-1)).toContain('blocked by Chrome 1 times');
  });
});

describe('dub driver: ducking follows the line on screen', () => {
  const STEP = RESTORE_FADE_MS / FADE_STEPS;
  /** Run the fade timers for `ms` of wall time, one step at a time. */
  const fadeFor = (h: ReturnType<typeof harness>, ms: number) => {
    for (let t = 0; t < ms; t += STEP) h.advance(STEP);
  };
  /** The voice ends the current line at video time `t`. */
  const endAt = (h: ReturnType<typeof harness>, t: number) => {
    h.video.currentTime = t;
    h.synth.finish();
  };
  const TAIL = 0.8 * tailLevel(0.25);
  /** Two lines with a gap longer than HOLD_GAP_S between them. */
  const APART: Cue[] = [
    { start: 0.5, end: 1.7, source: 'a', text: 'câu một' },
    { start: 1.7 + HOLD_GAP_S + 0.5, end: 4.4, source: 'b', text: 'câu hai' },
  ];

  it('holds the tail level while the line is still on screen after the voice ends', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    expect(h.video.volume).toBeCloseTo(0.2);
    endAt(h, 1.0);
    expect(h.video.volume).toBeCloseTo(0.2); // the rise is a fade, not a jump
    fadeFor(h, RESTORE_FADE_MS);
    expect(h.video.volume).toBeCloseTo(TAIL);
    expect(tailLevel(0.25)).toBeCloseTo(0.55);
    const writes = h.video.volumeWrites.length;
    h.frame(1.5);
    h.advance(1000);
    expect(h.video.volumeWrites).toHaveLength(writes);
    expect(h.video.volume).toBeCloseTo(TAIL);
  });

  it('stays at the tail across a gap shorter than HOLD_GAP_S, then ducks for the next line', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    endAt(h, 1.0);
    fadeFor(h, RESTORE_FADE_MS);
    // CUES: line 0 ends at 1.7, line 1 starts at 2.5, a gap of 0.8 s.
    h.frame(1.8);
    fadeFor(h, 1000);
    h.frame(2.4);
    expect(h.video.volume).toBeCloseTo(TAIL);
    h.frame(2.6);
    expect(h.video.volume).toBeCloseTo(0.2);
    expect(Math.max(...h.video.volumeWrites)).toBeCloseTo(TAIL); // never back to 0.8 in between
  });

  it('fades back to the exact user volume over RESTORE_FADE_MS when the line ends before a long gap', async () => {
    const h = harness();
    await playing(h);
    h.setSource({ ...h.source(), cues: APART });
    h.frame(0.6);
    endAt(h, 1.0);
    fadeFor(h, RESTORE_FADE_MS);
    h.frame(1.8);
    const before = h.video.volumeWrites.length;
    fadeFor(h, RESTORE_FADE_MS - STEP);
    const steps = h.video.volumeWrites.slice(before);
    expect(steps).toHaveLength(FADE_STEPS - 1);
    // Rising evenly from the tail, not there yet.
    for (let i = 1; i < steps.length; i++) expect(steps[i]!).toBeGreaterThan(steps[i - 1]!);
    expect(steps.at(-1)!).toBeLessThan(0.8);
    expect(steps[0]!).toBeCloseTo(TAIL + (0.8 - TAIL) / FADE_STEPS);
    h.advance(STEP);
    expect(h.video.volume).toBe(0.8);
    expect(h.pendingTimers()).toBe(0);
    // The fade's own writes were not taken for the user's or the page's.
    h.frame(3.3);
    expect(h.video.volume).toBeCloseTo(0.2);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.video.volume).toBe(0.8);
    expect(h.reports.at(-1)).toContain('page reset the volume 0 times while ducked');
    expect(h.reports.at(-1)).toContain('ended before the line 1 times (avg 0.7 s, max 0.7 s of video)');
  });

  it('a new line during a fade ducks again at once', async () => {
    const h = harness();
    await playing(h);
    h.setSource({ ...h.source(), cues: APART });
    h.frame(0.6);
    endAt(h, 1.0);
    fadeFor(h, RESTORE_FADE_MS);
    h.frame(1.8);
    fadeFor(h, 3 * STEP);
    expect(h.video.volume).toBeGreaterThan(TAIL);
    h.frame(APART[1]!.start + 0.01);
    expect(h.video.volume).toBeCloseTo(0.2);
    fadeFor(h, 1000);
    expect(h.video.volume).toBeCloseTo(0.2); // no step of the old fade left
  });

  it('adopts a volume the user sets during the tail or a fade, and counts a page reset during a fade', async () => {
    const h = harness();
    await playing(h);
    h.setSource({ ...h.source(), cues: APART });
    h.frame(0.6);
    endAt(h, 1.0);
    fadeFor(h, 2 * STEP);
    h.setUserActive(true);
    h.video.setVolumeExternally(0.5);
    h.setUserActive(false);
    fadeFor(h, 1000);
    h.frame(1.5);
    h.frame(1.8);
    fadeFor(h, 1000);
    expect(h.video.volume).toBe(0.5);
    // The next line ducks from the new volume.
    h.frame(3.3);
    expect(h.video.volume).toBeCloseTo(0.125);
    endAt(h, 3.6);
    fadeFor(h, RESTORE_FADE_MS);
    h.frame(4.5); // past the last line: fade up
    fadeFor(h, 2 * STEP);
    h.video.setVolumeExternally(0.9); // the page, no gesture
    fadeFor(h, 1000);
    expect(h.video.volume).toBe(0.9);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.video.volume).toBe(0.9);
    expect(h.reports.at(-1)).toContain('page reset the volume 1 times while ducked');
  });

  it('pause fades back to the user volume; dub off during the tail restores it exactly at once', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.video.paused = true;
    h.video.emit('pause');
    fadeFor(h, RESTORE_FADE_MS);
    expect(h.video.volume).toBe(0.8);
    h.video.paused = false;
    h.frame(0.7); // the line on screen is read again
    expect(h.video.volume).toBeCloseTo(0.2);
    endAt(h, 1.0);
    fadeFor(h, 2 * STEP);
    await h.driver.configure({ on: false, duck: 0.25, rate: 1 });
    expect(h.video.volume).toBe(0.8);
    expect(h.pendingTimers()).toBe(0);
  });

  it('a new duck factor moves the tail level too', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    endAt(h, 1.0);
    fadeFor(h, RESTORE_FADE_MS);
    await h.driver.configure({ on: true, duck: 0.5, rate: DEFAULT_BASE_RATE });
    expect(h.video.volume).toBeCloseTo(0.8 * tailLevel(0.5));
  });
});

describe('dub driver: voice', () => {
  it('keeps reading with the Vietnamese voice when Chrome replaces its voice objects', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    // The list reloads with new objects for the same voices (Chrome does this, with or without voiceschanged).
    h.synth.voicesChanged([copy(SAMANTHA), copy(LINH)]);
    h.synth.finish();
    h.frame(2.6);
    h.synth.voices = [copy(SAMANTHA), copy(LINH)]; // silently, no event
    h.synth.finish();
    h.frame(4.6);
    expect(h.synth.spoken).toHaveLength(3);
    expect(h.synth.used.map((v) => v.name)).toEqual(['Linh', 'Linh', 'Linh']);
    expect(h.synth.spoken.every((u) => u.lang === 'vi-VN')).toBe(true);
    h.synth.finish();
    expect(h.reports.at(-1)).toContain('voice Linh (vi-VN)');
  });

  it('the stale object would have fallen back to the default voice (what the fake simulates)', () => {
    const synth = new FakeSynth();
    synth.voices = [copy(SAMANTHA), copy(LINH)];
    synth.speak({ text: 'x', lang: 'vi-VN', rate: 1, voice: LINH, onstart: null, onend: null, onerror: null });
    expect(synth.used[0]!.name).toBe('Samantha');
  });

  it('picks another Vietnamese voice when the chosen one is gone, and starts measuring it again', async () => {
    const h = harness();
    const other: DubVoice = { name: 'Other', lang: 'vi-VN', localService: true, voiceURI: 'other' };
    await playing(h);
    h.frame(0.6);
    h.advance((3 / SYLLABLES_PER_SECOND / DEFAULT_BASE_RATE / 2) * 1000); // twice as fast as the estimate
    h.synth.finish();
    h.synth.voicesChanged([SAMANTHA, other]);
    h.frame(2.6);
    expect(h.synth.used.at(-1)).toBe(other);
    h.advance(700);
    h.synth.finish();
    h.advance(3000);
    h.frame(4.6);
    expect(h.reports.at(-1)).toContain('voice Other (vi-VN)');
    expect(h.reports.at(-1)).toContain('from 1 lines'); // the sample taken with Linh was dropped
  });

  it('turns off and says so when no Vietnamese voice is left', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    h.synth.voicesChanged([copy(SAMANTHA)]);
    expect(h.driver.on).toBe(false);
    expect(h.notices).toEqual(['no-voice']);
    expect(h.synth.cancels).toBe(1);
    expect(h.video.volume).toBe(0.8);
    for (let t = 2; t < 6; t += 0.1) h.frame(t);
    expect(h.synth.spoken).toHaveLength(1);
    expect(h.synth.used.every((v) => v === LINH)).toBe(true);
  });

  it('also when the voice is found missing right before a line, without an event', async () => {
    const h = harness();
    await playing(h);
    h.synth.voices = [copy(SAMANTHA)];
    h.frame(0.6);
    expect(h.synth.spoken).toHaveLength(0);
    expect(h.driver.on).toBe(false);
    expect(h.notices).toEqual(['no-voice']);
  });

  it('skips a line while the voice list is empty (reloading), then reads with the voice again', async () => {
    const h = harness();
    await playing(h);
    h.synth.voices = [];
    h.frame(0.6);
    expect(h.synth.spoken).toHaveLength(0);
    expect(h.driver.on).toBe(true);
    h.synth.voicesChanged([]); // still loading: nothing happens
    expect(h.driver.on).toBe(true);
    h.synth.voicesChanged([copy(SAMANTHA), copy(LINH)]);
    h.frame(2.6);
    expect(h.synth.used.map((v) => v.name)).toEqual(['Linh']);
  });
});

describe('dub driver: calibration', () => {
  /** Play `n` lines with a fake voice that really reads `sps` syllables per second at rate 1. */
  async function run(sps: number, n: number, opts: { cut?: (k: number) => boolean } = {}) {
    const h = harness();
    await playing(h);
    for (let k = 0; k < n; k++) {
      h.frame(2 * k + 0.6);
      const u = h.synth.spoken.at(-1)!;
      const ms = (countSyllables(u.text) / sps / u.rate) * 1000;
      if (opts.cut?.(k)) {
        h.advance(ms / 3);
        h.video.emit('seeking'); // cancelled: its end is reported as an error, late
        u.onerror?.({ error: 'interrupted' });
        h.advance(2000);
        continue;
      }
      h.advance(ms);
      h.synth.finish();
      h.advance(2000 - ms);
    }
    return h;
  }
  /** The calibration as the diagnostic line shows it once the session ends (the report is not throttled then). */
  async function ended(h: ReturnType<typeof harness>) {
    await h.driver.configure({ on: false, duck: 0.25, rate: DEFAULT_BASE_RATE });
    return calibrated(h);
  }
  const calibrated = (h: ReturnType<typeof harness>) => {
    const m = /([\d.]+) syllables\/s at rate 1 from (\d+) lines/.exec(h.reports.at(-1) ?? '');
    return { sps: Number(m?.[1]), samples: Number(m?.[2]) };
  };

  it('moves the estimate toward the real speed of the voice', async () => {
    const slow = await ended(await run(3.2, 10));
    expect(slow.samples).toBe(10);
    expect(slow.sps).toBeLessThan(3.5);
    const fast = await ended(await run(6, 10));
    expect(fast.sps).toBeGreaterThan(5.6);
  });

  it('does not measure cancelled lines', async () => {
    const h = await run(3.2, 6, { cut: (k) => k % 2 === 1 });
    expect((await ended(h)).samples).toBe(3);
  });

  it('uses the calibrated speed to plan: a slow voice gets lines sped up sooner', async () => {
    const h = await run(3.2, 10);
    // A 12-syllable line with a 2 s window: at 4.5 syl/s it fits at the base (needs 1.33), at about 3.3 it needs
    // about 1.8.
    const text = 'một hai ba bốn năm sáu bảy tám chín mười mười một';
    const cues: Cue[] = [{ start: 0.5, end: 2, source: 'a', text }, CUES[1]!];
    expect(countSyllables(text)).toBe(12);
    h.setSource({ ...h.source(), cues, key: 'ep1' });
    h.video.emit('seeking');
    h.frame(0.5);
    expect(h.synth.spoken.at(-1)!.rate).toBeGreaterThan(1.75);
  });
});

describe('formatDubDiag', () => {
  it('lists the counters against the total', () => {
    expect(
      formatDubDiag(
        {
          total: 187,
          spoken: 150,
          speedups: 30,
          cuts: 5,
          waits: 12,
          speedSum: 150 * 1.3,
          speedMin: 1.2,
          speedMax: 1.92,
          early: 40,
          earlySum: 40 * 0.4321,
          earlyMax: 1.25,
          volumeResets: 0,
          blocked: 0,
        },
        { voice: 'Linh (vi-VN)', duck: 0.25, base: 1.2, calibration: { syllablesPerSecond: 3.8123, samples: 97 } },
      ),
    ).toBe(
      'Dub: started 150 utterances for 187 lines (sped up 30, cut 5, waited 12); ended before the line 40 times ' +
        '(avg 0.43 s, max 1.25 s of video); page reset the volume 0 times ' +
        'while ducked; blocked by Chrome 0 times; voice Linh (vi-VN); duck 0.25; base 1.2, speed avg 1.3, ' +
        'min 1.2, max 1.92 (before the playback rate); 3.81 syllables/s at rate 1 from 97 lines.',
    );
    expect(
      formatDubDiag(
        {
          total: 3,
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
          volumeResets: 0,
          blocked: 0,
        },
        { voice: undefined, duck: 0.25, base: 1.2, calibration: createCalibration() },
      ),
    ).toContain('waited 0); ended before the line 0 times; page reset');
    expect(
      formatDubDiag(
        {
          total: 3,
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
          volumeResets: 0,
          blocked: 0,
        },
        { voice: undefined, duck: 0.25, base: 1.2, calibration: createCalibration() },
      ),
    ).toContain('voice none; duck 0.25; base 1.2, speed none (before the playback rate); 4.5 syllables/s');
  });
});

describe('dub driver: chosen voice and speed per voice (C-06)', () => {
  const AN: DubVoice = { name: 'Microsoft An - Vietnamese (Vietnam)', lang: 'vi-VN', localService: true };
  const HOAIMY: DubVoice = {
    name: 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)',
    lang: 'vi-VN',
    localService: false,
  };
  const NAMMINH: DubVoice = {
    name: 'Microsoft NamMinh Online (Natural) - Vietnamese (Vietnam)',
    lang: 'vi-VN',
    localService: false,
  };
  const EDGE = [SAMANTHA, AN, HOAIMY, NAMMINH];

  /** Turn on with `opts` on top of the defaults and play; read the line at 0.6 s. */
  async function start(h: ReturnType<typeof harness>, opts: Partial<DubOptions> = {}) {
    const status = await h.driver.configure({ on: true, duck: 0.25, rate: DEFAULT_BASE_RATE, ...opts });
    h.video.paused = false;
    h.frame(0.6);
    return status;
  }

  it('with no choice reads with a Natural voice when there is one, else the first Vietnamese voice', async () => {
    const edge = harness();
    edge.synth.voices = EDGE;
    expect(await start(edge)).toMatchObject({ on: true, voice: `${HOAIMY.name} (vi-VN)` });
    expect(edge.synth.used).toEqual([HOAIMY]);

    const windowsChrome = harness();
    windowsChrome.synth.voices = [SAMANTHA, AN, LINH];
    await start(windowsChrome);
    expect(windowsChrome.synth.used).toEqual([AN]);

    const none = harness();
    none.synth.voices = [SAMANTHA];
    const status = none.driver.configure({ on: true, duck: 0.25, rate: DEFAULT_BASE_RATE });
    none.advance(VOICE_WAIT_MS);
    expect(await status).toMatchObject({ on: false, reason: 'no-voice' });
  });

  it("reads with the user's choice over the default, at that voice's own base speed", async () => {
    const h = harness();
    h.synth.voices = EDGE;
    await start(h, { voice: NAMMINH.name, rate: 1.65, rates: { [NAMMINH.name]: 1.2, [HOAIMY.name]: 1.4 } });
    expect(h.synth.used).toEqual([NAMMINH]);
    expect(h.synth.spoken[0]!.rate).toBe(1.2);
    h.synth.finish();
    h.advance(3000);
    h.frame(2.6);
    expect(h.reports.at(-1)).toContain(`voice ${NAMMINH.name} (vi-VN); duck 0.25; base 1.2`);
    expect(h.missing).toEqual([]);
  });

  it('a voice without its own speed reads at the stored single speed (from before C-06)', async () => {
    const h = harness();
    await start(h, { rate: 1.4, rates: { [HOAIMY.name]: 1.1 } });
    expect(h.synth.used).toEqual([LINH]);
    expect(h.synth.spoken[0]!.rate).toBe(1.4);
  });

  it('switches voice and speed from the next line when the choice changes while dubbing runs', async () => {
    const h = harness();
    h.synth.voices = EDGE;
    const opts = { on: true, duck: 0.25, rate: 1.65, rates: { [AN.name]: 1.3 } };
    await start(h, opts);
    expect(h.synth.used.at(-1)).toBe(HOAIMY);
    await h.driver.configure({ ...opts, voice: AN.name });
    h.synth.finish();
    h.frame(2.6);
    expect(h.synth.used.at(-1)).toBe(AN);
    expect(h.synth.spoken.at(-1)!.rate).toBe(1.3);
  });

  it('a chosen voice that is gone reads with the default and tells the user once; it comes back when the voice does', async () => {
    const h = harness();
    h.synth.voices = [SAMANTHA, LINH]; // chosen on Edge, now on Chrome
    const status = start(h, { voice: HOAIMY.name });
    h.advance(VOICE_WAIT_MS); // waited for the list in case the voice loads late
    expect(await status).toMatchObject({ on: true, voice: 'Linh (vi-VN)' });
    h.frame(0.6);
    expect(h.synth.used).toEqual([LINH]);
    expect(h.missing).toEqual([`${HOAIMY.name} -> Linh`]);
    for (const t of [2.6, 4.6, 6.6]) {
      h.synth.finish();
      h.frame(t);
    }
    expect(h.synth.used).toHaveLength(4);
    expect(h.missing).toHaveLength(1);
    // The voice is back (Edge's online voices return with the network): used again.
    h.synth.voicesChanged(EDGE);
    h.synth.finish();
    h.frame(8.6);
    expect(h.synth.used.at(-1)).toBe(HOAIMY);
  });

  it('does not tell again when the options say the user was told, and retries until the overlay could show it', async () => {
    const told = harness();
    const status = start(told, { voice: HOAIMY.name, voiceMissingTold: HOAIMY.name });
    told.advance(VOICE_WAIT_MS);
    await status;
    told.frame(0.6);
    expect(told.synth.used).toEqual([LINH]);
    expect(told.missing).toEqual([]);

    const later = harness();
    later.setCanTell(false); // no overlay to show it on yet
    const s2 = start(later, { voice: HOAIMY.name });
    later.advance(VOICE_WAIT_MS);
    await s2;
    expect(later.missing).toEqual([]);
    later.frame(0.6); // the first line was read, the overlay could not tell yet
    expect(later.synth.used).toEqual([LINH]);
    expect(later.missing).toEqual([]);
    later.setCanTell(true);
    later.synth.finish();
    later.frame(2.6);
    expect(later.missing).toEqual([`${HOAIMY.name} -> Linh`]);
  });

  it('waits for a chosen voice that loads late instead of taking the default at once', async () => {
    const h = harness();
    h.synth.voices = [SAMANTHA, AN]; // Edge lists its online voices a moment later
    const status = h.driver.configure({ on: true, duck: 0.25, rate: 1.65, voice: HOAIMY.name });
    h.synth.voicesChanged(EDGE);
    expect(await status).toMatchObject({ on: true, voice: `${HOAIMY.name} (vi-VN)` });
    expect(h.missing).toEqual([]);
  });
});
