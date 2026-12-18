import { describe, expect, it } from 'vitest';
import {
  createDubDriver,
  formatDubDiag,
  pickVoice,
  RESTORE_DELAY_MS,
  VOICE_WAIT_MS,
  type DubDriverDeps,
  type DubSource,
  type DubUtterance,
  type DubVideo,
  type DubVoice,
} from '../../lib/dub-driver';
import type { Cue } from '../../lib/types';

const LINH: DubVoice = { name: 'Linh', lang: 'vi-VN', localService: true };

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

class FakeSynth {
  voices: DubVoice[] = [LINH];
  spoken: DubUtterance[] = [];
  cancels = 0;
  /** speak() fails at once with this error (the autoplay rule: 'not-allowed'). */
  failWith: string | null = null;
  private voiceListeners = new Set<() => void>();
  speak(u: DubUtterance) {
    this.spoken.push(u);
    if (this.failWith) u.onerror?.({ error: this.failWith });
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
  const deps: DubDriverDeps = {
    synth,
    createUtterance: (text) => ({ text, lang: '', rate: 1, voice: null, onend: null, onerror: null }),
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
    setSource: (s: DubSource | null) => (src = s),
    source: () => src!,
    setUserActive: (v: boolean) => (userActive = v),
    activate: () => activationCb?.(),
    pendingTimers: () => timers.size,
  };
}

async function playing(h: ReturnType<typeof harness>, duck = 0.25) {
  const status = await h.driver.configure({ on: true, duck });
  h.video.paused = false;
  return status;
}

describe('pickVoice', () => {
  it('takes only Vietnamese voices, Linh first, then a local one', () => {
    const en = { name: 'Samantha', lang: 'en-US', localService: true };
    const net = { name: 'Google tiếng Việt', lang: 'vi-VN', localService: false };
    const local = { name: 'Other', lang: 'vi_VN', localService: true };
    expect(pickVoice([en])).toBeUndefined();
    expect(pickVoice([en, net])).toBe(net);
    expect(pickVoice([en, net, local])).toBe(local);
    expect(pickVoice([net, local, { name: 'Linh', lang: 'vi-VN' }])!.name).toBe('Linh');
    expect(pickVoice([{ name: 'x', lang: 'vie' }])).toBeUndefined();
  });
});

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
    expect(h.synth.spoken.every((u) => u.voice === LINH && u.lang === 'vi-VN' && u.rate === 1)).toBe(true);
    expect(h.synth.cancels).toBe(0);
  });

  it('reads at the scheduler rate, which follows the playback rate', async () => {
    const h = harness();
    await playing(h);
    h.video.playbackRate = 2;
    h.frame(0.6);
    expect(h.synth.spoken[0]!.rate).toBe(2);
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
    // A rate change counts as a seek.
    h.video.emit('ratechange');
    expect(h.synth.cancels).toBe(3);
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

  it('ducks the volume while reading, restores it 0.3 s after, and exactly on dub off', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    expect(h.video.volume).toBeCloseTo(0.8 * 0.25);
    h.synth.finish();
    expect(h.video.volume).toBeCloseTo(0.2); // the restore waits
    h.advance(RESTORE_DELAY_MS - 1);
    expect(h.video.volume).toBeCloseTo(0.2);
    h.advance(1);
    expect(h.video.volume).toBe(0.8);
    // A new line within the delay keeps the volume down without a bounce.
    h.frame(2.6);
    h.synth.finish();
    h.advance(100);
    h.frame(4.6);
    expect(h.video.volumeWrites).toEqual([0.8 * 0.25, 0.8, 0.8 * 0.25]);
    await h.driver.configure({ on: false, duck: 0.25 });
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
    h.synth.finish();
    h.advance(RESTORE_DELAY_MS);
    expect(h.video.volume).toBe(0.5); // not fought, and not put back to 0.8
    h.setUserActive(false);
    h.frame(2.6);
    expect(h.video.volume).toBeCloseTo(0.5 * 0.25);
    h.video.setVolumeExternally(1); // the page resets it, no gesture
    h.synth.finish();
    h.advance(RESTORE_DELAY_MS);
    expect(h.video.volume).toBe(1);
    await h.driver.configure({ on: false, duck: 0.25 });
    expect(h.video.volume).toBe(1);
    expect(h.reports.at(-1)).toContain('page reset the volume 1 times while ducked');
  });

  it('applies a new duck factor at once', async () => {
    const h = harness();
    await playing(h);
    h.frame(0.6);
    await h.driver.configure({ on: true, duck: 0.5 });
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
    await h.driver.configure({ on: false, duck: 0.25 });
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
    await h.driver.configure({ on: false, duck: 0.25 });
    expect(h.synth.cancels).toBe(1);
    const writes = h.video.volumeWrites.length;
    for (let t = 1; t < 8; t += 0.1) h.frame(t);
    expect(h.synth.spoken).toHaveLength(1);
    expect(h.video.volumeWrites).toHaveLength(writes);
  });

  it('reports no voice, and waits for a voice list that loads late', async () => {
    const h = harness();
    h.synth.voices = [{ name: 'Samantha', lang: 'en-US' }];
    const none = h.driver.configure({ on: true, duck: 0.25 });
    h.advance(VOICE_WAIT_MS);
    expect(await none).toMatchObject({ on: false, reason: 'no-voice' });
    expect(h.driver.on).toBe(false);

    h.synth.voices = [];
    const later = h.driver.configure({ on: true, duck: 0.25 });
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

describe('formatDubDiag', () => {
  it('lists the counters against the total', () => {
    expect(
      formatDubDiag(
        { total: 187, spoken: 150, speedups: 30, cuts: 5, waits: 12, volumeResets: 0, blocked: 0 },
        'Linh (vi-VN)',
        0.25,
      ),
    ).toBe(
      'Dub: started 150 utterances for 187 lines (sped up 30, cut 5, waited 12); page reset the volume 0 times ' +
        'while ducked; blocked by Chrome 0 times; voice Linh (vi-VN); duck 0.25.',
    );
  });
});
