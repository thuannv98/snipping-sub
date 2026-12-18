// Wall-clock timing of each run (B-01): how long the user waits, phase by phase.
//
// The job runs in the service worker, the scan's playback and OCR in the offscreen document. Each side measures what
// it sees with its own clock, and only durations cross the boundary, so the two clocks never need to agree:
//
//   service worker (this module, `now`)        click ── scan() ────────── translate() ── showOverlay() ── ready
//   offscreen (performance.now, ScanOutcome.wall)            ├ playback ┤├ OCR wait ┤
//
// `setup` is the scan step minus playback and OCR wait: finding the video, opening the capture, loading OCR (the model
// download on a first run) and up to one 500 ms poll of the scan driver.
//
// `createRunTimer` wraps the job's deps (lib/job.ts) instead of changing the job: it times the calls to scan, translate
// and showOverlay, and watches the broadcast states for the end of the run. `begin()` marks the click. Pure apart from
// the injected clock and writer, so it is unit-tested with fakes.

import type { JobDeps } from './job';
import type { JobState } from './types';

/** `chrome.storage.local` item holding the timing line of the latest run that scanned or translated. */
export const TIMING_DIAG_KEY = 'timingDiag';

export type RunKind = 'run' | 'control';
/** How the run ended: ready (overlay shown), done (control scan saved), error, or stopped by the user. */
export type RunOutcome = 'ready' | 'done' | 'error' | 'stopped';

/** Durations in seconds. A phase the run never entered is absent. */
export interface RunTiming {
  kind: RunKind;
  outcome: RunOutcome;
  scan?: number;
  /** Parts of `scan` (present when the offscreen document reported its timing). */
  setup?: number;
  playback?: number;
  ocrWait?: number;
  translate?: number;
  /** Injecting the overlay and handing it the cues. */
  overlay?: number;
  /** From the click to the end of the run. */
  total: number;
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const sec = (x: number) => `${round1(x).toFixed(1)} s`;

/** Measurements in ms on the service worker clock, plus the offscreen durations in seconds. */
export interface RunMarks {
  kind: RunKind;
  outcome: RunOutcome;
  t0: number;
  end: number;
  scanMs?: number;
  wall?: { playSeconds: number; ocrWaitSeconds: number };
  translateMs?: number;
  overlayMs?: number;
}

/** Turns raw marks into the per-phase record. Pure. */
export function runTiming(m: RunMarks): RunTiming {
  const out: RunTiming = { kind: m.kind, outcome: m.outcome, total: round1((m.end - m.t0) / 1000) };
  if (m.scanMs !== undefined) {
    out.scan = round1(m.scanMs / 1000);
    if (m.wall) {
      out.playback = round1(m.wall.playSeconds);
      out.ocrWait = round1(m.wall.ocrWaitSeconds);
      out.setup = round1(Math.max(0, m.scanMs / 1000 - m.wall.playSeconds - m.wall.ocrWaitSeconds));
    }
  }
  if (m.translateMs !== undefined) out.translate = round1(m.translateMs / 1000);
  if (m.overlayMs !== undefined) out.overlay = round1(m.overlayMs / 1000);
  return out;
}

/** The diagnostic line (English, for the developer, like the scan and translation lines). Pure. */
export function formatTiming(t: RunTiming): string {
  const parts: string[] = [];
  if (t.scan !== undefined) {
    const split =
      t.playback !== undefined
        ? ` (setup ${sec(t.setup ?? 0)}, playback ${sec(t.playback)}, OCR wait ${sec(t.ocrWait ?? 0)})`
        : '';
    parts.push(`scan ${sec(t.scan)}${split}`);
  }
  if (t.translate !== undefined) parts.push(`translate ${sec(t.translate)}`);
  if (t.overlay !== undefined) parts.push(`overlay ${sec(t.overlay)}`);
  parts.push(`total from click to ${t.outcome} ${sec(t.total)}`);
  return `Timing (${t.kind === 'control' ? 'control scan' : 'run'}, ${t.outcome}): ${parts.join(', ')}.`;
}

/** Offscreen durations from the scan report's two wall-clock figures (`ScanResult.scanWallSeconds`, `ocrWallSeconds`). */
export function scanWall(
  scanWallSeconds: number,
  ocrWallSeconds: number,
): { playSeconds: number; ocrWaitSeconds: number } {
  return { playSeconds: scanWallSeconds, ocrWaitSeconds: Math.max(0, round1(ocrWallSeconds - scanWallSeconds)) };
}

export interface RunTimer {
  /** The user clicked start: call right before `job.start`. Ignored while a timed run is under way. */
  begin(): void;
  /** The job deps with scan, translate, showOverlay and broadcast timed. */
  wrap(deps: JobDeps): JobDeps;
}

interface Open {
  kind: RunKind;
  t0: number;
  scanAt?: number;
  scanMs?: number;
  scanOk?: boolean;
  wall?: { playSeconds: number; ocrWaitSeconds: number };
  translateAt?: number;
  translateMs: number;
  translated?: boolean;
  overlayAt?: number;
  overlayMs?: number;
}

/**
 * `write` receives one line per run that scanned or translated (a run that only showed a saved translation writes
 * nothing, so it does not hide the last useful line). It must not throw.
 */
export function createRunTimer(opts: { now(): number; write(line: string, timing: RunTiming): void }): RunTimer {
  const { now, write } = opts;
  let run: Open | null = null;

  const started = (r: Open) => r.scanAt !== undefined || r.translateAt !== undefined;
  const open = (): Open => (run ??= { kind: 'run', t0: now(), translateMs: 0 });

  function finish(state: JobState): void {
    const r = run;
    if (!r) return;
    run = null;
    if (!started(r)) return;
    const end = now();
    const outcome: RunOutcome =
      state.phase === 'ready'
        ? 'ready'
        : state.phase === 'error'
          ? 'error'
          : r.kind === 'control' && r.scanOk
            ? 'done'
            : 'stopped';
    // A phase still open (stopped mid-way) counts up to now.
    const scanMs = r.scanAt === undefined ? undefined : (r.scanMs ?? end - r.scanAt);
    const translateMs = r.translated
      ? r.translateMs + (r.translateAt !== undefined ? end - r.translateAt : 0)
      : undefined;
    const timing = runTiming({
      kind: r.kind,
      outcome,
      t0: r.t0,
      end,
      scanMs,
      wall: r.wall,
      translateMs,
      overlayMs: r.overlayMs ?? (r.overlayAt !== undefined ? end - r.overlayAt : undefined),
    });
    write(formatTiming(timing), timing);
  }

  return {
    begin() {
      if (run && started(run)) return;
      run = { kind: 'run', t0: now(), translateMs: 0 };
    },
    wrap(deps) {
      return {
        ...deps,
        broadcast(state) {
          deps.broadcast(state);
          if (state.phase === 'ready' || state.phase === 'error' || state.phase === 'idle') finish(state);
        },
        async scan(req, hooks) {
          const r = open();
          if (req.control) r.kind = 'control';
          r.scanAt = now();
          try {
            const out = await deps.scan(req, hooks);
            r.wall = out.wall;
            r.scanOk = true;
            return out;
          } finally {
            r.scanMs = now() - r.scanAt;
          }
        },
        async translate(cues, settings, options) {
          const r = open();
          r.translated = true;
          r.translateAt = now();
          try {
            return await deps.translate(cues, settings, options);
          } finally {
            r.translateMs += now() - r.translateAt;
            r.translateAt = undefined;
          }
        },
        async showOverlay(tabId, msg) {
          const r = open();
          r.overlayAt = now();
          try {
            return await deps.showOverlay(tabId, msg);
          } finally {
            r.overlayMs = now() - r.overlayAt;
          }
        },
      };
    },
  };
}
