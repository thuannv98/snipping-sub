// Slow machines (C-04): keep the OCR queue short by lowering the fast-forward rate, and show progress that includes
// the OCR work still waiting. Pure and unit-tested with a fake clock and a fake OCR speed (tests/unit/scan-pace.test.ts);
// lib/scan-driver.ts polls the offscreen document, asks `decidePace` for a rate cap and hands it to the page
// (`pageScanCap` in lib/page-scan.ts), which applies it the same way it lowers the rate for a thin buffer.

/**
 * Most wall seconds of OCR work the queue may hold (the queued frames times the measured OCR time per frame). Past
 * it the rate goes down. A provisional number from the C-04 brief.
 */
export const QUEUE_LIMIT_SECONDS = 3;
/** From this backlog on, the rate is held at what OCR can keep up with, so the queue stops growing. */
export const QUEUE_HOLD_SECONDS = QUEUE_LIMIT_SECONDS / 2;
/** Below this backlog the rate may go back up. */
export const QUEUE_LOW_SECONDS = QUEUE_LIMIT_SECONDS / 4;
/** How far ahead (wall seconds) the backlog is projected at the current rates, so the cap comes before the limit. */
export const LOOKAHEAD_SECONDS = 1;
/** Lowest rate the pace goes down to: the same floor as the thin-buffer slowdown in `pageScan`. */
export const MIN_SCAN_RATE = 1;
/** Rates move in steps of 0.5x, like the thin-buffer slowdown. */
export const RATE_STEP = 0.5;
/** Share of the rate OCR can sustain used when holding (a margin for frames that come in bursts). */
const HOLD_SHARE = 0.9;
/** Share used once the backlog is past the limit, so the queue drains instead of just not growing. */
const DRAIN_SHARE = 0.5;

/**
 * Video seconds allowed between two snaps while the region changes faster than OCR reads (the same gap as the snap
 * cadence, MAX_SNAP_GAP_SECONDS in lib/snap-trigger.ts). Change snaps are then spaced by the OCR time on the wall
 * clock (CHANGE_THROTTLE_MARGIN of it), so the rate decides how much video passes between two snaps.
 */
export const DENSE_GAP_SECONDS = 0.5;
/** Spacing of throttled change snaps in OCR times: CHANGE_THROTTLE_MARGIN in lib/snap-trigger.ts. */
export const THROTTLE_SPACING = 1.25;

/** A scan held at this rate or lower counts as slow (the popup suggests cloud OCR then, once per machine). */
export const SLOW_SCAN_RATE = 2;
/** Driver polls (0.5 s each) the rate must stay that low before the scan counts as slow. */
export const SLOW_SCAN_POLLS = 20;

/** `chrome.storage.local` flag: the user was told once that this machine scans slowly (OCR on WASM, C-04). */
export const SLOW_MACHINE_NOTICE_KEY = 'slowMachineNoticed';

export interface PaceInput {
  /** The rate the user asked for (video seconds per wall second). */
  requestedRate: number;
  /** The cap the page has now; `requestedRate` when nothing was capped yet. */
  cap: number;
  /** Wall seconds of OCR work waiting (`backlogSeconds` in lib/snap-trigger.ts). */
  backlog: number;
  /** Recent OCR time per frame (ms), undefined before the first frame is read. */
  ocrMs: number | undefined;
  /** Frames snapped per video second so far, undefined until the video has moved enough to tell. */
  framesPerVideoSecond: number | undefined;
  /**
   * The region changed faster than OCR reads lately (change snaps were put off, lib/snap-trigger.ts). The queue is
   * then bounded by the snap spacing, not by the rate, and the rate is set from the OCR speed (`denseCap`).
   */
  changesOutpaceOcr?: boolean;
}

/** `slow`: lowered for the queue. `raise`: the queue is short again. `hold`: unchanged. */
export type PaceReason = 'slow' | 'raise' | 'hold';

export interface PaceDecision {
  cap: number;
  reason: PaceReason;
  /** The backlog projected LOOKAHEAD_SECONDS ahead at the current cap, the number the decision was taken on. */
  projected: number;
  /** Rate OCR keeps up with (video seconds per wall second), when it can be estimated. */
  sustainable?: number;
  /** With `changesOutpaceOcr`: the highest rate that still snaps every DENSE_GAP_SECONDS of video. */
  denseCap?: number;
}

const finitePositive = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Down to a whole step, within [floor, top]. The floor never exceeds the requested rate. */
function toStep(v: number, top: number): number {
  const floor = Math.min(MIN_SCAN_RATE, top);
  const stepped = Math.floor(v / RATE_STEP + 1e-9) * RATE_STEP;
  return Math.min(top, Math.max(floor, stepped));
}

/**
 * The rate cap for the page, given how long the OCR queue is and how fast OCR and snaps run. Lowers the rate before
 * the queue reaches QUEUE_LIMIT_SECONDS (projected one second ahead), holds it at what OCR can sustain while the queue
 * is half full, drains below that past the limit, and raises it a step at a time once the queue is short.
 */
export function decidePace(input: PaceInput): PaceDecision {
  const queued = decideForQueue(input);
  if (!input.changesOutpaceOcr || !finitePositive(input.ocrMs)) return queued;
  // Snaps come every THROTTLE_SPACING OCR times of wall clock however fast the video plays, so the queue stays short
  // and the queue rules above would pin the rate to 1x for nothing. Play as fast as still snaps every DENSE_GAP_SECONDS
  // of video. A queue past the limit anyway (OCR slowed down) still slows the rate.
  const top = finitePositive(input.requestedRate) ? input.requestedRate : MIN_SCAN_RATE;
  const cap = toStep(finitePositive(input.cap) ? input.cap : top, top);
  const denseCap = (DENSE_GAP_SECONDS * 1000) / (THROTTLE_SPACING * input.ocrMs);
  let next = toStep(denseCap, top);
  if (queued.reason === 'slow' && Number.isFinite(input.backlog) && input.backlog >= QUEUE_LIMIT_SECONDS)
    next = Math.min(next, queued.cap);
  const reason: PaceReason = next < cap ? 'slow' : next > cap ? 'raise' : 'hold';
  return { ...queued, cap: next, reason, denseCap };
}

function decideForQueue(input: PaceInput): PaceDecision {
  const top = finitePositive(input.requestedRate) ? input.requestedRate : MIN_SCAN_RATE;
  const cap = toStep(finitePositive(input.cap) ? input.cap : top, top);
  const backlog = Number.isFinite(input.backlog) && input.backlog > 0 ? input.backlog : 0;
  const known = finitePositive(input.ocrMs) && finitePositive(input.framesPerVideoSecond);
  // Rate OCR keeps up with: frames it reads per wall second over frames snapped per video second.
  const sustainable = known ? 1000 / input.ocrMs! / input.framesPerVideoSecond! : undefined;
  // Wall seconds of OCR work added per wall second at the current cap, minus the one second OCR works off.
  const growth = known ? (cap * input.framesPerVideoSecond! * input.ocrMs!) / 1000 - 1 : 0;
  const projected = Math.max(0, backlog + growth * LOOKAHEAD_SECONDS);

  if (projected >= QUEUE_HOLD_SECONDS) {
    const drain = backlog >= QUEUE_LIMIT_SECONDS;
    // Without the speeds, step down blindly; with them, go straight to a rate OCR can follow.
    const target =
      sustainable !== undefined ? sustainable * (drain ? DRAIN_SHARE : HOLD_SHARE) : cap - (drain ? 2 : 1) * RATE_STEP;
    let next = Math.min(cap, toStep(target, top));
    // Past the limit and still growing: the estimate was too kind, so go down at least a step.
    if (drain && growth > 0 && next === cap) next = toStep(cap - RATE_STEP, top);
    return { cap: next, reason: next < cap ? 'slow' : 'hold', projected, sustainable };
  }
  if (projected < QUEUE_LOW_SECONDS && cap < top) {
    // One step up, or straight to what OCR sustains when that is higher. The next decisions come back down if the
    // estimate was optimistic.
    const sustained = sustainable !== undefined ? toStep(sustainable * HOLD_SHARE, top) : cap;
    const next = Math.min(top, Math.max(cap + RATE_STEP, sustained));
    return { cap: next, reason: 'raise', projected, sustainable };
  }
  return { cap, reason: 'hold', projected, sustainable };
}

export interface ProgressInput {
  /** Wall seconds since the scan started. */
  elapsed: number;
  /** Video seconds still to fast-forward (0 once playback is done). */
  videoLeft: number;
  /** Current rate (video seconds per wall second), the real rate where known. */
  rate: number;
  /** Wall seconds of OCR work waiting. */
  backlog: number;
}

/**
 * Scan progress 0..1 as the share of the scan's wall time already spent: elapsed over elapsed plus what is left, where
 * what is left is the fast-forward still to do plus the OCR queue. The OCR queue counts, so the bar keeps moving while
 * OCR reads the last frames instead of standing at the end of playback. Never reports 1: the scan says when it is done.
 */
export function scanProgress(input: ProgressInput): number {
  const elapsed = Number.isFinite(input.elapsed) && input.elapsed > 0 ? input.elapsed : 0;
  const videoLeft = Number.isFinite(input.videoLeft) && input.videoLeft > 0 ? input.videoLeft : 0;
  const rate = Number.isFinite(input.rate) ? Math.max(MIN_SCAN_RATE, input.rate) : MIN_SCAN_RATE;
  const backlog = Number.isFinite(input.backlog) && input.backlog > 0 ? input.backlog : 0;
  const left = videoLeft / rate + backlog;
  if (elapsed + left <= 0) return 0;
  return Math.min(0.99, elapsed / (elapsed + left));
}

/**
 * Hard cap on the offscreen OCR queue, in frames. A queued frame is a JPEG of the downscaled crop (at most 1280 px
 * wide, a band of the picture), typically some tens of KB, so the cap bounds the queue to the order of 100 MB. The
 * pace (`decidePace`) keeps the queue far shorter on any machine that reads faster than 1x video; only a backend slower
 * than that, with motion behind the subtitles, over a long episode, gets here.
 */
export const MAX_OCR_QUEUE = 3000;

/**
 * Appends `shot` to `queue`, keeping it at most `max` long. When full, drops the oldest cadence snap (one taken with no
 * change in the region, B-02) before any change snap, and the oldest frame when none is a cadence snap, so the frames
 * kept stay in video order. Returns the frame dropped, if any.
 */
export function pushBounded<T extends { cadence?: boolean }>(queue: T[], shot: T, max = MAX_OCR_QUEUE): T | undefined {
  let dropped: T | undefined;
  if (queue.length >= max) {
    const i = queue.findIndex((s) => s.cadence);
    dropped = queue.splice(i >= 0 ? i : 0, 1)[0];
  }
  queue.push(shot);
  return dropped;
}
