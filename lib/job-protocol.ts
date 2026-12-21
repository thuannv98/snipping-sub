import type { RetryWait, TranslateErrorCode } from './translate';
import type { JobState } from './types';

/**
 * - `auto`: use what is saved (show a complete translation, finish an incomplete one, scan when nothing is saved).
 * - `retranslate`: keep the scanned lines, translate them all again.
 * - `rescan`: scan the video again, then translate. The saved episode is replaced only once the new scan succeeds.
 * - `control`: control scan (B-01), from the Diagnostics section. 1x with fixed snaps for `controlSeconds`, saved
 *   apart from the episode (lib/control-scan.ts), never translated. Ends in idle.
 */
export type StartMode = 'auto' | 'retranslate' | 'rescan' | 'control';

/**
 * Messages between the UI (popup, A-08) and the service worker's job (A-05). The job runs entirely in the service
 * worker, so the popup may close and reopen at any time: on open, send `job-get`, then listen for `job-state`.
 *
 *   popup -> SW   chrome.runtime.sendMessage(JobRequest)   reply: Reply<JobState> (lib/messages.ts)
 *   SW -> all     chrome.runtime.sendMessage(JobStateMsg)  on every state change (progress is throttled to 1%)
 *
 * `job-start` must be sent straight from the user's click (tabCapture needs the activeTab grant of that click).
 * Starting while a run is active does nothing and replies with the current state.
 */
export type JobRequest =
  | {
      to: 'bg';
      type: 'job-start';
      tabId: number;
      /** Page URL; the SW reads it from the tab when absent. */
      url?: string;
      /** What to do with data already saved for the episode. Default `auto`: see `StartMode` in lib/job.ts. */
      mode?: StartMode;
      /** Mode `control`: video seconds to scan (clamped by `controlSeconds` in lib/control-scan.ts). */
      controlSeconds?: number;
    }
  | { to: 'bg'; type: 'job-stop' }
  | { to: 'bg'; type: 'job-get' };

/**
 * What the job actually stores and broadcasts: a JobState plus fields only the job and the popup read. Kept here
 * rather than in lib/types.ts, the shared data contract. Any JobState is a valid JobStatus.
 */
export interface JobStatus extends JobState {
  /**
   * While translating: the provider is busy (5xx), unreachable (network error) or rate-limited (429), and the run waits
   * before retrying. `wait.reason` says which.
   */
  wait?: RetryWait;
  /** With a translation error: lines still without text, which the next start ("Dịch tiếp") sends again. */
  untranslated?: number;
  /**
   * With `ready`: when the run finished, the tab showed another video than the one scanned (YouTube autoplay, C-10).
   * The translation is saved under `episodeKey`, the scanned video; the popup says so on the tab's new video.
   */
  pageMoved?: boolean;
  /**
   * With `ready`, after a scan: it covered clearly less than the whole video (started late or ended early,
   * `isPartialScan` in lib/job.ts). The popup says so on the scanned video.
   */
  partialScan?: boolean;
  /**
   * With `error`: the run failed after the tab moved on to another video (`start-again` because the page moved while
   * OCR started, `scan-stalled` after a navigation, ...), and this is the episode key the tab showed then. The popup
   * shows the error on that video too, besides `episodeKey`, so the user sees what to do; on any other video it stays
   * hidden. Absent when the tab's key was unreadable or equal to `episodeKey`.
   */
  movedTo?: string;
  /**
   * With `ready`: the overlay found no video to draw on when the run sent the cues, and waits for one by itself
   * (bounded, lib/overlay-follow.ts). The popup says the translation shows once the video is there.
   */
  overlayPending?: boolean;
  /** While scanning, once the video has finished seeking: frames OCR still has to read (C-04). */
  ocrLeft?: number;
  /** While scanning: OCR runs without WebGPU and the user has not been told before that this machine scans slowly. */
  slowMachine?: boolean;
  /**
   * While scanning, before the capture opens: the OCR model is being downloaded (first scan, or the local copy was
   * lost), this fraction (0..1) received so far. Absent when the model comes from the local copy.
   */
  modelDownload?: number;
  /**
   * With `translating`: `retranslate` when the run translates into the episode's retranslation draft
   * (`Episode.retranslation`) rather than in place. `resume` restarts in the same mode after a service worker restart.
   */
  mode?: StartMode;
}

export interface JobStateMsg {
  to: 'ui';
  type: 'job-state';
  state: JobStatus;
}

/** `chrome.storage.session` item holding the current JobState, so a restarted service worker knows where it was. */
export const JOB_STATE_KEY = 'job';

/**
 * `chrome.storage.local` item holding the latest scan diagnostic line (a plain English string for the developer;
 * rule 6). Written at the end of every scan, failed ones included, for the popup's "Diagnostics" section. Lines saved
 * by older versions may be in Vietnamese.
 */
export const SCAN_DIAG_KEY = 'scanDiag';

/** `chrome.storage.local` item holding the diagnostic line of the latest translation run (`TranslateResult.diag`). */
export const TRANSLATE_DIAG_KEY = 'translateDiag';

/**
 * `JobState.error.code` values. Show users text keyed on the code; `error.message` is an English developer note.
 *
 * - `bad-url`: the tab has no usable page URL.
 * - `no-region`: no subtitle region saved for this site yet (pick one first, A-07). Only a run that scans needs one:
 *   showing or translating a saved episode uses the default placement (`DEFAULT_REGION` in lib/job.ts).
 * - `no-video`: no visible video found under the region.
 * - `region-off-screen`: the region lies outside the visible part of the page.
 * - `live-video`: the video has no known length (a live stream, or a player that reports an infinite or unknown
 *   duration), so a scan to the end would never finish. Refused before the video is touched.
 * - `capture`: tab capture or the offscreen document could not start.
 * - `ocr-model`: the OCR model files could not be downloaded (offline, Hugging Face blocked or too slow) or did not
 *   match their pinned hash. Nothing on the page was touched; check the network and start again.
 * - `ocr-init`: the model is there but onnxruntime could not start the OCR engine.
 * - `start-again`: the OCR engine took long to start (first-run download, start-up) and then the tab capture was
 *   refused, or the page moved to another video meanwhile. Nothing on the page was touched and the engine is ready
 *   now: pressing the button again starts at once.
 * - `scan`: the scan started but failed (e.g. the video never moved). See the diagnostic line.
 * - `scan-stalled`: the page stopped reporting its video clock mid-scan (tab closed, reloaded or navigated away), or
 *   the clock stopped moving (network gone). The video was put back; the lines read so far were dropped.
 * - `no-cues`: the scan finished without reading any subtitle (wrong region?). Nothing is saved.
 * - `interrupted`: the service worker restarted during a scan; the video was put back. Start again.
 * - `overlay`: the overlay script could not be injected or did not answer. No video on the page is not an error: the
 *   run ends ready with `overlayPending` and the overlay waits for the video.
 * - `no-key`, `bad-key`, `quota`, `network`, `server`, `provider`: from translation (lib/translate.ts). Scanned cues are kept,
 *   so starting again goes straight to translating.
 * - `storage-full`: chrome.storage.local is full (10 MB, no `unlimitedStorage`) even after evicting every older episode
 *   it may evict, when saving a finished scan. The scan is kept in the service worker's memory: the next `auto` start
 *   on the same video saves it and goes on translating; it is also kept in chrome.storage.session, so it survives the
 *   worker being stopped and is lost only when the browser closes.
 * - `storage-full-translate`: the same, hit by a translation save. The run stops; the scan and the lines already saved
 *   stay, and the next start continues the translation.
 * - `internal`: anything unexpected.
 */
export type JobErrorCode =
  | 'bad-url'
  | 'no-region'
  | 'no-video'
  | 'region-off-screen'
  | 'live-video'
  | 'capture'
  | 'ocr-model'
  | 'ocr-init'
  | 'start-again'
  | 'scan'
  | 'scan-stalled'
  | 'no-cues'
  | 'interrupted'
  | 'overlay'
  | 'storage-full'
  | 'storage-full-translate'
  | TranslateErrorCode
  | 'internal';

export function isJobRequest(m: unknown): m is JobRequest {
  const o = m as { to?: unknown; type?: unknown } | null;
  if (o?.to !== 'bg') return false;
  if (o.type === 'job-start') {
    const mode = (m as { mode?: unknown }).mode;
    return mode === undefined || mode === 'auto' || mode === 'retranslate' || mode === 'rescan' || mode === 'control';
  }
  return o.type === 'job-stop' || o.type === 'job-get';
}

export function isJobStateMsg(m: unknown): m is JobStateMsg {
  const o = m as { to?: unknown; type?: unknown } | null;
  return o?.to === 'ui' && o.type === 'job-state';
}
