import {
  calibrate,
  clampBaseRate,
  createCalibration,
  createDubState,
  dubInterrupt,
  dubSpeechEnded,
  dubTick,
  prepareDubCues,
  type Calibration,
  type DubCommand,
  type DubState,
} from './dub';
import {
  advanceFade,
  duckStep,
  duckTarget,
  FADE_STEPS,
  RESTORE_FADE_MS,
  tailLevel,
  UNDUCKED,
  type DuckLevel,
  type ReadLine,
} from './duck';
import { rateFor, resolveVoice, type DubVoice } from './dub-voice';
import type { DubOptions, DubStatus } from './overlay-protocol';
import type { Cue } from './types';

// Dubbing driver (B-11): runs the pure scheduler of lib/dub.ts against a real video and speechSynthesis, in the
// overlay content script. Everything it touches comes in through DubDriverDeps, so it is unit-tested with fakes.
//
//   - Clock: one scheduler tick per animation frame while dubbing is on and the video plays (not `timeupdate`, which
//     fires only every 250 ms or so).
//   - Seek, pause, a new source on the video, an edit starting, the overlay going away or another cue list:
//     speechSynthesis.cancel() and `dubInterrupt`. When the video plays again the next tick reads the line on screen
//     that started last. A rate change does not stop the voice: the line goes on at its rate, the next one is read at
//     the new playback rate.
//   - Ducking follows the line on screen (decisions in lib/duck.ts): the user's volume times `duck` while a line is
//     read; when the voice ends before its line does, a fade up to the tail level held while the line is on screen
//     and across gaps shorter than HOLD_GAP_S; then a fade back to the user's volume over RESTORE_FADE_MS, stepped
//     by timers (FADE_STEPS writes). A new line ducks again at once, also in the middle of a fade. Seek and pause
//     stop the voice and fade back the same way (the video is usually silent then; a line on screen
//     when it plays again ducks at once). Dub off, overlay removal, a video swap and Chrome blocking the voice write
//     the user's exact volume back at once.
//     The user's volume is remembered when dubbing attaches to a video. A volume change we did not make (our own
//     writes, fade steps included, are recognised by the value we last wrote) is adopted as the user's volume: the
//     user moved the slider, or the page restored its own setting. The volume then stays the user's until the next
//     line starts. Made while ducked (any level below the user's) with no user gesture in the last seconds, it also
//     counts as a reset by the page in the diagnostic line. It is never fought.
//   - Voice (C-06, lib/dub-voice.ts): the user's choice by name, else the default (a Natural or Online voice, else the
//     first Vietnamese one). Right before each utterance it is looked up again in speechSynthesis.getVoices() (and on
//     `voiceschanged`): Chrome replaces its voice objects when it reloads the list, and an utterance whose voice is not
//     in the current list is read with the default voice (on a Mac, the English Samantha reading Vietnamese). A chosen
//     voice that is gone gives the default, and the user is told once (`voiceMissing`); it is used again when it comes
//     back. If no Vietnamese voice is left, dubbing turns off and says so through `notice('no-voice')`. Each voice has
//     its own base speed (`DubOptions.rates`, else `rate`).
//   - Calibration: each utterance that runs to its end is timed from `start` to `end` and fed to `calibrate`, so the
//     reading-time estimate follows the real voice. Cut and cancelled utterances are not measured.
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

export type { DubVoice };

export interface DubUtterance {
  text: string;
  lang: string;
  rate: number;
  voice: DubVoice | null;
  onstart: ((e: unknown) => void) | null;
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
   * Chrome refused to speak (`'blocked'`, lasting until the user clicks the page), or that is over (null); or the
   * Vietnamese voice disappeared while dubbing ran and dubbing turned off (`'no-voice'`). Shown on the overlay.
   * Outcomes of turning on (no voice, on, off) are in the `DubStatus` that `configure` returns.
   */
  notice(kind: 'blocked' | 'no-voice' | null): void;
  /**
   * The voice the user chose (`choice`) is not in the browser's list, so `using` reads instead (C-06). Called until it
   * returns true (the user saw it), then not again for that choice, nor when the options say it was told already.
   */
  voiceMissing?(choice: string, using: DubVoice): boolean;
}

/** Default volume factor while a line is read. Provisional, see B-11 "Chờ người kiểm". */
export const DEFAULT_DUCK = 0.25;
/** How long to wait for the voice list when it is still empty (Chrome loads it asynchronously). */
export const VOICE_WAIT_MS = 2000;
/** Least time between two diagnostic reports while dubbing runs. */
export const REPORT_MS = 2000;

/**
 * Video events that stop the voice at once. Not `ratechange`: restarting the line would read it again from its
 * start; the utterance keeps its rate and the next line is planned at the new one.
 */
const STOP_EVENTS = ['seeking', 'pause', 'emptied', 'loadstart', 'ended'] as const;

export { isVietnamese } from './dub-voice';

/**
 * True when `a` and `b` are the same voice. Chrome hands out new voice objects when it reloads the list, so voices
 * are compared by voiceURI (unique per voice) and name, never by identity.
 */
export function sameVoice(a: DubVoice, b: DubVoice): boolean {
  return a.name === b.name && (a.voiceURI ?? '') === (b.voiceURI ?? '') && a.lang === b.lang;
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
  /** Sum, least and most of the speeds lines were started at (before the playback rate). */
  speedSum: number;
  speedMin: number;
  speedMax: number;
  /** Utterances that ended while their line was still on screen; sum and most of the margin, video seconds. */
  early: number;
  earlySum: number;
  earlyMax: number;
  /** Volume changes we did not make, while ducked and with no recent user gesture. */
  volumeResets: number;
  /** Utterances Chrome refused (`not-allowed`). */
  blocked: number;
}

export interface DubDiagInfo {
  /** Voice set on the last utterance, "name (lang)", or undefined before the first one. */
  voice: string | undefined;
  duck: number;
  /** Base speed setting. */
  base: number;
  calibration: Calibration;
}

const fmt = (x: number, digits = 2) => String(Number(x.toFixed(digits)));

/** The diagnostic line (English, for the developer, like the scan and translation lines). Pure. */
export function formatDubDiag(c: DubCounters, info: DubDiagInfo): string {
  const speeds = c.spoken
    ? `speed avg ${fmt(c.speedSum / c.spoken)}, min ${fmt(c.speedMin)}, max ${fmt(c.speedMax)}`
    : 'speed none';
  const cal = info.calibration;
  const early = c.early
    ? `ended before the line ${c.early} times (avg ${fmt(c.earlySum / c.early)} s, max ${fmt(c.earlyMax)} s of video)`
    : 'ended before the line 0 times';
  return (
    `Dub: started ${c.spoken} utterances for ${c.total} lines (sped up ${c.speedups}, cut ${c.cuts}, ` +
    `waited ${c.waits}); ${early}; page reset the volume ${c.volumeResets} times while ducked; ` +
    `blocked by Chrome ${c.blocked} times; voice ${info.voice ?? 'none'}; duck ${info.duck}; ` +
    `base ${info.base}, ${speeds} (before the playback rate); ` +
    `${fmt(cal.syllablesPerSecond)} syllables/s at rate 1 from ${cal.samples} lines.`
  );
}

const sameCues = (a: readonly Cue[], b: readonly Cue[]) =>
  a.length === b.length && a.every((c, i) => c.start === b[i]!.start && c.end === b[i]!.end && c.text === b[i]!.text);

export interface DubDriver {
  /** Apply options: turn on (finding a voice first), off, or change the duck factor or the base speed. */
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
  /** Base speed of the voice in use (`rates` of its name, else `fallbackRate`). */
  let baseRate = clampBaseRate(undefined);
  let fallbackRate = baseRate;
  let rates: DubOptions['rates'];
  /** The user's voice choice by name; undefined for the default voice. */
  let choice: string | undefined;
  /** The choice the user has been told is missing (from the options, or by this driver). */
  let toldOpts: string | undefined;
  let toldHere: string | undefined;
  /** The voice in use, as found in the list when it was picked. Only its identity is used (`sameVoice`). */
  let voice: DubVoice | undefined;
  /** "name (lang)" of the voice set on the last utterance. */
  let lastVoice: string | undefined;
  /** Measured speech speed of `voice`. */
  let calibration: Calibration = createCalibration();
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
  /** Factor of `userVolume` the video is at, and the fade in progress. */
  let duckLevel: DuckLevel = UNDUCKED;
  let fadeTimer = 0;
  /** The line the voice read last, for the tail; null after an interrupt. */
  let readLine: ReadLine | null = null;
  /** The user (or the page) set the volume: leave it alone until the next line starts. */
  let userHold = false;

  // Diagnostic.
  let volumeResets = 0;
  let blockedCount = 0;
  let lastReport = '';
  let lastReportAt = -Infinity;

  const counters = (): DubCounters => ({ total: cues.length, ...state.stats, volumeResets, blocked: blockedCount });

  function report(force: boolean): void {
    if (!rawCues) return;
    const line = formatDubDiag(counters(), { voice: lastVoice, duck, base: baseRate, calibration });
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

  /** Write the volume for a level; at level 1 exactly the user's volume. */
  function writeLevel(level: number): void {
    writeVolume(level === 1 ? userVolume : userVolume * level);
  }

  function clearFade(): void {
    if (fadeTimer) deps.clearTimeout(fadeTimer);
    fadeTimer = 0;
  }

  function scheduleFade(): void {
    clearFade();
    fadeTimer = deps.setTimeout(fadeTick, RESTORE_FADE_MS / FADE_STEPS);
  }

  function fadeTick(): void {
    fadeTimer = 0;
    if (!video || !duckLevel.fade) return;
    duckLevel = advanceFade(duckLevel, deps.now());
    writeLevel(duckLevel.level);
    if (duckLevel.fade) scheduleFade();
  }

  /** Where the volume should be now, from the scheduler and the line on screen. */
  function currentTarget() {
    if (userHold) return 'full' as const;
    return duckTarget(!!state.speaking, readLine, clockTime());
  }

  /** Move the volume toward where it should be: duck at once, start or keep a fade, or hold. */
  function updateVolume(): void {
    if (!video) return;
    const prev = duckLevel;
    const next = duckStep(prev, currentTarget(), duck, deps.now());
    duckLevel = next;
    if (next.fade) {
      // A fade just started (or the one running goes on: its timer writes the steps).
      if (next.fade !== prev.fade) scheduleFade();
      return;
    }
    clearFade();
    if (next.level !== prev.level || prev.fade) writeLevel(next.level);
  }

  /** Back to the user's exact volume at once (dub off, overlay gone, another video, blocked). */
  function restoreNow(): void {
    clearFade();
    if (duckLevel.level !== 1 || duckLevel.fade) writeLevel(1);
    duckLevel = UNDUCKED;
  }

  const onVolume = () => {
    if (!video) return;
    const v = video.volume;
    if (Math.abs(v - known) < 1e-6) return; // ours, fade steps included
    known = v;
    if ((duckLevel.level < 1 || duckLevel.fade) && !deps.userActive()) volumeResets++;
    // The user (or the page) chose this volume: it is the one to come back to, and it stays until the next line.
    userVolume = v;
    duckLevel = UNDUCKED;
    userHold = true;
    clearFade();
    report(false);
  };

  // ---------- Speech ----------

  /** Stop the voice and forget what was being read. Speaks no new line; the next tick decides. */
  function interrupt(): void {
    if (utterance) synth?.cancel();
    utterance = null;
    state = dubInterrupt(state);
    readLine = null;
    updateVolume();
  }

  /** Video time on the scheduler's clock now, or undefined without a video. */
  const clockTime = (): number | undefined => (video ? video.currentTime + lead : undefined);

  function speak(cmd: Extract<DubCommand, { type: 'speak' }>): void {
    if (!synth) return;
    const v = currentVoice();
    if (!v) {
      // The list is empty for a moment (Chrome reloading it): skip this line rather than let the default voice read
      // it. `voiceschanged` or the next line will find the voice again.
      if (synth.getVoices().length === 0) state = dubSpeechEnded(state, cmd.index, clockTime(), false);
      else noVoiceLeft();
      return;
    }
    const u = deps.createUtterance(cmd.text);
    u.voice = v;
    u.lang = v.lang;
    u.rate = cmd.rate;
    lastVoice = `${v.name} (${v.lang})`;
    let startedAt: number | undefined;
    const done = (error?: string) => {
      // cancel() reports the end of the utterance it stopped late, after the next one may have started.
      if (utterance !== u) return;
      utterance = null;
      if (error === 'not-allowed') return void onBlocked();
      if (!error && startedAt !== undefined) {
        calibration = calibrate(calibration, { text: u.text, seconds: (deps.now() - startedAt) / 1000, rate: u.rate });
      }
      state = dubSpeechEnded(state, cmd.index, clockTime(), !error);
      sync();
    };
    u.onstart = () => {
      if (utterance === u) startedAt = deps.now();
    };
    u.onend = () => done();
    u.onerror = (e) => done(e?.error ?? 'error');
    utterance = u;
    readLine = { end: cues[cmd.index]!.end, nextStart: cues[cmd.index + 1]?.start };
    userHold = false;
    synth.speak(u);
  }

  function apply(commands: readonly DubCommand[]): void {
    for (const cmd of commands) {
      if (blocked || !on) return;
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

  // ---------- Voice ----------

  /**
   * The voice to read with as it is in the current list (Chrome may have replaced the objects): the user's choice, or
   * the default when there is none or it is gone (then the user is told once). Undefined when the list has no
   * Vietnamese voice.
   */
  function currentVoice(): DubVoice | undefined {
    if (!synth) return undefined;
    const pick = resolveVoice(synth.getVoices(), choice);
    if (pick.voice) {
      choose(pick.voice);
      if (pick.missing) tellMissing(pick.voice);
    }
    return pick.voice;
  }

  function choose(v: DubVoice): void {
    // Another voice speaks at another speed: measure it again.
    if (!voice || !sameVoice(v, voice)) calibration = createCalibration();
    voice = v;
    baseRate = rateFor({ rate: fallbackRate, rates }, v.name);
  }

  function tellMissing(using: DubVoice): void {
    if (!choice || toldOpts === choice || toldHere === choice) return;
    if (deps.voiceMissing?.(choice, using)) toldHere = choice;
  }

  /** The Vietnamese voice is gone from a non-empty list: turn off and say so. */
  function noVoiceLeft(): void {
    if (!on) return;
    turnOff();
    deps.notice('no-voice');
  }

  const onVoicesChanged = () => {
    if (!on || !synth) return;
    const voices = synth.getVoices();
    if (voices.length === 0) return; // still loading
    if (!currentVoice()) noVoiceLeft();
  };

  // ---------- Video ----------

  function attach(v: DubVideo): void {
    video = v;
    userVolume = v.volume;
    known = v.volume;
    duckLevel = UNDUCKED;
    readLine = null;
    userHold = false;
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
      if (utterance || state.speaking || state.queued !== null || readLine) interrupt();
      else state = dubInterrupt(state);
      return;
    }
    const step = dubTick(
      cues,
      state,
      { time: v.currentTime + lead, playbackRate: v.playbackRate },
      { baseRate, syllablesPerSecond: calibration.syllablesPerSecond },
    );
    state = step.state;
    apply(step.commands);
    if (blocked || !on) return;
    updateVolume();
    report(false);
  }

  function loop(): void {
    frame = 0;
    if (!on) return;
    sync();
    frame = deps.requestFrame(loop);
  }

  /** Resolves once the chosen voice (or, with no choice, any Vietnamese voice) is in the list, or after the wait. */
  async function findVoice(): Promise<DubVoice | undefined> {
    if (!synth) return undefined;
    const ready = () => {
      const pick = resolveVoice(synth.getVoices(), choice);
      return pick.missing ? undefined : pick.voice;
    };
    const now = ready();
    if (now) return now;
    // The list may still be loading (Chrome fires voiceschanged once it has it; Edge adds its online voices late):
    // wait for it, then take the default if the chosen voice never came.
    return new Promise((resolve) => {
      let timer = 0;
      const finish = () => {
        deps.clearTimeout(timer);
        synth.removeEventListener('voiceschanged', onChange);
        resolve(resolveVoice(synth.getVoices(), choice).voice);
      };
      const onChange = () => {
        if (ready()) finish();
      };
      synth.addEventListener('voiceschanged', onChange);
      timer = deps.setTimeout(finish, VOICE_WAIT_MS);
    });
  }

  function turnOff(): void {
    if (!on) return;
    on = false;
    synth?.removeEventListener('voiceschanged', onVoicesChanged);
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
      // Voice and speed apply from the next line.
      fallbackRate = clampBaseRate(opts.rate);
      rates = opts.rates;
      toldOpts = opts.voiceMissingTold;
      if (opts.voice !== choice) toldHere = undefined;
      choice = opts.voice || undefined;
      baseRate = rateFor({ rate: fallbackRate, rates }, voice?.name);
      if (!opts.on) {
        turnOff();
        return status();
      }
      if (on) {
        // Already on: another choice takes effect now (a voice that is gone gives the default, see currentVoice).
        if (synth && synth.getVoices().length) currentVoice();
        // A new duck factor applies to the line being read (or the tail held) too.
        if (video && !duckLevel.fade) {
          const target = currentTarget();
          const level =
            target === 'duck' ? duck : target === 'tail' && duckLevel.level < 1 ? tailLevel(duck) : duckLevel.level;
          if (level !== duckLevel.level) {
            duckLevel = { level, fade: null };
            writeLevel(level);
          }
        }
        return status();
      }
      if (!synth) return status('no-synth');
      const found = await findVoice();
      // Turned off (or on again) while the voice list loaded: the later call decides.
      if (gen !== generation) return status();
      if (!found) return status('no-voice');
      choose(found);
      const pick = resolveVoice(synth.getVoices(), choice);
      if (pick.missing && pick.voice) tellMissing(pick.voice);
      on = true;
      synth.addEventListener('voiceschanged', onVoicesChanged);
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
