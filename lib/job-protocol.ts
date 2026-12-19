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
  /** While translating: the provider is busy (5xx or network error) and the run waits before retrying. */
  wait?: RetryWait;
  /** With a translation error: lines still without text, which the next start ("Dịch tiếp") sends again. */
  untranslated?: number;
  /**
   * With `ready`: when the run finished, the tab showed another video than the one scanned (YouTube autoplay, C-10).
   * The translation is saved under `episodeKey`, the scanned video; the popup says so on the tab's new video.
   */
  pageMoved?: boolean;
  /**
   * With `ready`: the overlay found no video to draw on when the run sent the cues, and waits for one by itself
   * (bounded, lib/overlay-follow.ts). The popup says the translation shows once the video is there.
   */
  overlayPending?: boolean;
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
 * - `no-region`: no subtitle region saved for this site yet (pick one first, A-07).
 * - `no-video`: no visible video found under the region.
 * - `region-off-screen`: the region lies outside the visible part of the page.
 * - `capture`: tab capture or the offscreen document could not start.
 * - `scan`: the scan started but failed (e.g. the video never moved). See the diagnostic line.
 * - `no-cues`: the scan finished without reading any subtitle (wrong region?). Nothing is saved.
 * - `interrupted`: the service worker restarted during a scan; the video was put back. Start again.
 * - `overlay`: the overlay script could not be injected or did not answer. No video on the page is not an error: the
 *   run ends ready with `overlayPending` and the overlay waits for the video.
 * - `no-key`, `bad-key`, `quota`, `network`, `server`, `provider`: from translation (lib/translate.ts). Scanned cues are kept,
 *   so starting again goes straight to translating.
 * - `internal`: anything unexpected.
 */
export type JobErrorCode =
  | 'bad-url'
  | 'no-region'
  | 'no-video'
  | 'region-off-screen'
  | 'capture'
  | 'scan'
  | 'no-cues'
  | 'interrupted'
  | 'overlay'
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
