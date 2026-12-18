import {
  createDubState,
  dubInterrupt,
  dubSpeechEnded,
  dubTick,
  prepareDubCues,
  type DubCommand,
  type DubState,
} from './dub';
import type { DubOptions, DubStatus } from './overlay-protocol';
import type { Cue } from './types';

// Dubbing driver (B-11): runs the pure scheduler of lib/dub.ts against a real video and speechSynthesis, in the
// overlay content script. Everything it touches comes in through DubDriverDeps, so it is unit-tested with fakes.
//
//   - Clock: one scheduler tick per animation frame while dubbing is on and the video plays (not `timeupdate`, which
//     fires only every 250 ms or so).
//   - Seek, pause, rate change, a new source on the video, an edit starting, the overlay going away or another cue
//     list: speechSynthesis.cancel() and `dubInterrupt`. When the video plays again the next tick reads the line on
//     screen at that moment.
//   - Ducking: while a line is read the video volume is the user's volume times `duck`; 0.3 s after the voice goes
//     quiet it goes back. The user's volume is remembered when dubbing attaches to a video and written back on dub
//     off, video change and overlay removal. A volume change we did not make is adopted as the user's volume (the
//     user moved the slider, or the page restored its own setting); made while ducked with no user gesture in the
//     last seconds, it also counts as a reset by the page in the diagnostic line. It is never fought.
//   - Chrome may refuse speechSynthesis.speak on a page the user has not clicked or typed on yet (the utterance fails
//     with error `not-allowed`). The driver then stops, says so through `notice('blocked')`, and starts again on the
//     page's next user activation.

/** The parts of a <video> element the driver uses. */
export interface DubVideo {
  currentTime: number;
  playbackRate: number;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  volume: number;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** What is on screen, read every frame from the overlay. */
export interface DubSource {
  video: DubVideo;
  /** The overlay's cue list (with the user's edits). A new array means a new list. */
  cues: readonly Cue[];
  /** The overlay's `cueLeadSeconds`: lines are read when they show, not at their scanned time. */
  lead: number;
  /** The user is editing a line (B-06): stay quiet. */
  editing: boolean;
  /** Episode shown; the counters start again for another one. */
  key?: string;
}

export interface DubVoice {
  name: string;
  lang: string;
  localService?: boolean;
}

export interface DubUtterance {
  text: string;
  lang: string;
  rate: number;
  voice: DubVoice | null;
  onend: ((e: unknown) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
}

/** The parts of window.speechSynthesis the driver uses. */
export interface DubSynth {
  speak(u: DubUtterance): void;
  cancel(): void;
  getVoices(): DubVoice[];
  addEventListener(type: 'voiceschanged', fn: () => void): void;
  removeEventListener(type: 'voiceschanged', fn: () => void): void;
}

export interface DubDriverDeps {
  /** window.speechSynthesis, or undefined where there is none. */
  synth: DubSynth | undefined;
  createUtterance(text: string): DubUtterance;
  /** The overlay on the page, or null when there is none (removed, or its video left the page). */
  source(): DubSource | null;
  requestFrame(cb: () => void): number;
  cancelFrame(id: number): void;
  setTimeout(cb: () => void, ms: number): number;
  clearTimeout(id: number): void;
  /** Milliseconds, any origin. */
  now(): number;
  /** navigator.userActivation.isActive: a click or key press in the last few seconds. */
  userActive(): boolean;
  /** navigator.userActivation.hasBeenActive: a click or key press on this page at some point. */
  hasBeenActive(): boolean;
  /** Calls `cb` on the page's next user activation (click, key press). Returns an unsubscribe function. */
  onActivation(cb: () => void): () => void;
  /** The diagnostic line, whenever it changes (at most every `REPORT_MS`) and when a dubbing session ends. */
  report(line: string): void;
  /**
   * Chrome refused to speak (`'blocked'`, lasting until the user clicks the page), or that is over (null). Shown on
   * the overlay. Other outcomes (no voice, on, off) are in the `DubStatus` that `configure` returns.
   */
  notice(kind: 'blocked' | null): void;
}

/** Default volume factor while a line is read. Provisional, see B-11 "Chờ người kiểm". */
export const DEFAULT_DUCK = 0.25;
/** The video volume comes back this long after the voice goes quiet. */
export const RESTORE_DELAY_MS = 300;
/** How long to wait for the voice list when it is still empty (Chrome loads it asynchronously). */
export const VOICE_WAIT_MS = 2000;
/** Least time between two diagnostic reports while dubbing runs. */
export const REPORT_MS = 2000;

/** Video events that stop the voice at once. `ratechange` counts as a seek: the plan was made for the old rate. */
const STOP_EVENTS = ['seeking', 'pause', 'ratechange', 'emptied', 'loadstart', 'ended'] as const;

/** True for a Vietnamese voice ('vi', 'vi-VN', 'vi_VN'). */
export function isVietnamese(voice: DubVoice): boolean {
  return /^vi(?:[-_]|$)/i.test(voice.lang);
}

/** The voice to read with: Vietnamese only, Linh first (the author's voice), then a local one, then any. */
export function pickVoice(voices: readonly DubVoice[]): DubVoice | undefined {
  const vi = voices.filter(isVietnamese);
  return vi.find((v) => /linh/i.test(v.name)) ?? vi.find((v) => v.localService) ?? vi[0];
}

export function clampDuck(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : DEFAULT_DUCK;
}

export interface DubCounters {
  /** Lines the scheduler can read (translated, non-empty). */
  total: number;
  spoken: number;
  speedups: number;
  cuts: number;
  waits: number;
  /** Volume changes we did not make, while ducked and with no recent user gesture. */
  volumeResets: number;
  /** Utterances Chrome refused (`not-allowed`). */
  blocked: number;
}

/** The diagnostic line (English, for the developer, like the scan and translation lines). Pure. */
export function formatDubDiag(c: DubCounters, voice: string | undefined, duck: number): string {
  return (
    `Dub: started ${c.spoken} utterances for ${c.total} lines (sped up ${c.speedups}, cut ${c.cuts}, ` +
    `waited ${c.waits}); page reset the volume ${c.volumeResets} times while ducked; ` +
    `blocked by Chrome ${c.blocked} times; voice ${voice ?? 'none'}; duck ${duck}.`
  );
}

const sameCues = (a: readonly Cue[], b: readonly Cue[]) =>
  a.length === b.length && a.every((c, i) => c.start === b[i]!.start && c.end === b[i]!.end && c.text === b[i]!.text);

export interface DubDriver {
  /** Apply options: turn on (finding a voice first), off, or change the duck factor. */
  configure(opts: DubOptions): Promise<DubStatus>;
  /** Read the overlay and the clock now (the frame loop does this by itself; call it after the overlay changes). */
  sync(): void;
  readonly on: boolean;
  /** Turn off and remove everything. */
  destroy(): void;
}

export function createDubDriver(deps: DubDriverDeps): DubDriver {
  const { synth } = deps;
  let on = false;
  let duck = DEFAULT_DUCK;
  let voice: DubVoice | undefined;
  let frame = 0;

  // Scheduler.
  let state: DubState = createDubState();
  let rawCues: readonly Cue[] | null = null;
  let cues: Cue[] = [];
  let lead = 0;
  let key: string | undefined;
  /** The utterance handed to speechSynthesis last and not ended yet. Its events alone count. */
  let utterance: DubUtterance | null = null;

  // Blocked by the autoplay rule until the next user activation.
  let blocked = false;
  let unsubActivation: (() => void) | null = null;

  // Video and volume.
  let video: DubVideo | null = null;
  /** The user's volume, written back when ducking ends. */
  let userVolume = 1;
  /** The volume we last wrote or adopted; a `volumechange` to anything else was made by someone else. */
  let known = 1;
  let ducked = false;
  let restoreTimer = 0;

  // Diagnostic.
  let volumeResets = 0;
  let blockedCount = 0;
  let lastReport = '';
  let lastReportAt = -Infinity;

  const counters = (): DubCounters => ({ total: cues.length, ...state.stats, volumeResets, blocked: blockedCount });

  function report(force: boolean): void {
    if (!rawCues) return;
    const line = formatDubDiag(counters(), voice && `${voice.name} (${voice.lang})`, duck);
    if (line === lastReport) return;
    const now = deps.now();
    if (!force && now - lastReportAt < REPORT_MS) return;
    lastReport = line;
    lastReportAt = now;
    deps.report(line);
  }

  // ---------- Volume ----------

  function writeVolume(v: number): void {
    if (!video) return;
    known = v;
    video.volume = v;
  }

  function clearRestore(): void {
    if (restoreTimer) deps.clearTimeout(restoreTimer);
    restoreTimer = 0;
  }

  function duckNow(): void {
    clearRestore();
    if (ducked || !video) return;
    ducked = true;
    writeVolume(userVolume * duck);
  }

  function restoreNow(): void {
    clearRestore();
    if (ducked) writeVolume(userVolume);
    ducked = false;
  }

  function restoreLater(): void {
    if (!ducked || restoreTimer) return;
    restoreTimer = deps.setTimeout(() => {
      restoreTimer = 0;
      restoreNow();
    }, RESTORE_DELAY_MS);
  }

  const onVolume = () => {
    if (!video) return;
    const v = video.volume;
    if (Math.abs(v - known) < 1e-6) return; // ours
    known = v;
    if (ducked && !deps.userActive()) volumeResets++;
    // The user (or the page) chose this volume: it is the one to come back to, and this line stays at it.
    userVolume = v;
    ducked = false;
    clearRestore();
    report(false);
  };

  // ---------- Speech ----------

  /** Stop the voice and forget what was being read. Speaks no new line; the next tick decides. */
  function interrupt(): void {
    if (utterance) synth?.cancel();
    utterance = null;
    state = dubInterrupt(state);
    restoreLater();
  }

  function speak(cmd: Extract<DubCommand, { type: 'speak' }>): void {
    if (!synth || !voice) return;
    const u = deps.createUtterance(cmd.text);
    u.voice = voice;
    u.lang = voice.lang;
    u.rate = cmd.rate;
    const done = (error?: string) => {
      // cancel() reports the end of the utterance it stopped late, after the next one may have started.
      if (utterance !== u) return;
      utterance = null;
      if (error === 'not-allowed') return void onBlocked();
      state = dubSpeechEnded(state, cmd.index);
      sync();
    };
    u.onend = () => done();
    u.onerror = (e) => done(e?.error ?? 'error');
    utterance = u;
    synth.speak(u);
  }

  function apply(commands: readonly DubCommand[]): void {
    for (const cmd of commands) {
      if (blocked) return;
      if (cmd.type === 'cancel') {
        utterance = null;
        synth?.cancel();
      } else speak(cmd);
    }
  }

  function onBlocked(): void {
    blockedCount++;
    blocked = true;
    interrupt();
    restoreNow();
    deps.notice('blocked');
    report(true);
    unsubActivation?.();
    unsubActivation = deps.onActivation(() => {
      unsubActivation?.();
      unsubActivation = null;
      blocked = false;
      deps.notice(null);
      sync();
    });
  }

  // ---------- Video ----------

  function attach(v: DubVideo): void {
    video = v;
    userVolume = v.volume;
    known = v.volume;
    ducked = false;
    for (const type of STOP_EVENTS) v.addEventListener(type, interrupt);
    v.addEventListener('volumechange', onVolume);
  }

  function detach(): void {
    interrupt();
    restoreNow();
    if (video) {
      for (const type of STOP_EVENTS) video.removeEventListener(type, interrupt);
      video.removeEventListener('volumechange', onVolume);
    }
    video = null;
    report(true);
  }

  // ---------- Loop ----------

  function sync(): void {
    if (!on) return;
    const src = deps.source();
    if (!src) {
      if (video) detach();
      return;
    }
    if (src.video !== video) {
      if (video) detach();
      attach(src.video);
    }
    if (src.key !== key) {
      key = src.key;
      interrupt();
      state = createDubState();
      volumeResets = 0;
      blockedCount = 0;
      lastReport = '';
    }
    if (src.cues !== rawCues || src.lead !== lead) {
      rawCues = src.cues;
      const next = prepareDubCues(src.cues);
      // The same lines sent again (a translation saved, a redraw) must not restart the line being read.
      if (src.lead !== lead || !sameCues(next, cues)) {
        lead = src.lead;
        cues = next;
        interrupt();
      }
    }
    if (blocked) return;
    const v = src.video;
    if (src.editing || v.paused || v.ended || v.seeking) {
      if (utterance || state.speaking || state.queued !== null) interrupt();
      else state = dubInterrupt(state);
      return;
    }
    const step = dubTick(cues, state, { time: v.currentTime + lead, playbackRate: v.playbackRate });
    state = step.state;
    apply(step.commands);
    if (blocked) return;
    if (state.speaking) duckNow();
    else restoreLater();
    report(false);
  }

  function loop(): void {
    frame = 0;
    if (!on) return;
    sync();
    frame = deps.requestFrame(loop);
  }

  async function findVoice(): Promise<DubVoice | undefined> {
    if (!synth) return undefined;
    const now = pickVoice(synth.getVoices());
    if (now) return now;
    // The list may still be loading: wait for it (Chrome fires voiceschanged once it has it).
    return new Promise((resolve) => {
      let timer = 0;
      const finish = () => {
        deps.clearTimeout(timer);
        synth.removeEventListener('voiceschanged', onChange);
        resolve(pickVoice(synth.getVoices()));
      };
      const onChange = () => {
        if (pickVoice(synth.getVoices())) finish();
      };
      synth.addEventListener('voiceschanged', onChange);
      timer = deps.setTimeout(finish, VOICE_WAIT_MS);
    });
  }

  function turnOff(): void {
    if (!on) return;
    on = false;
    if (frame) deps.cancelFrame(frame);
    frame = 0;
    unsubActivation?.();
    unsubActivation = null;
    if (blocked) deps.notice(null);
    blocked = false;
    if (video) detach();
    else interrupt();
  }

  const status = (reason?: DubStatus['reason']): DubStatus => {
    const out: DubStatus = { on, overlay: !!deps.source(), activation: deps.hasBeenActive() };
    if (reason) out.reason = reason;
    if (on && voice) out.voice = `${voice.name} (${voice.lang})`;
    return out;
  };

  let generation = 0;

  return {
    async configure(opts) {
      const gen = ++generation;
      duck = clampDuck(opts.duck);
      if (!opts.on) {
        turnOff();
        return status();
      }
      if (on) {
        // Already on: a new duck factor applies to the line being read too.
        if (ducked && video) writeVolume(userVolume * duck);
        return status();
      }
      if (!synth) return status('no-synth');
      const found = await findVoice();
      // Turned off (or on again) while the voice list loaded: the later call decides.
      if (gen !== generation) return status();
      if (!found) return status('no-voice');
      voice = found;
      on = true;
      loop();
      return status();
    },
    sync,
    get on() {
      return on;
    },
    destroy() {
      generation++;
      turnOff();
    },
  };
}
