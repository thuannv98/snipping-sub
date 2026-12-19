// What the popup shows for a given JobState (A-08). Pure functions, so most of the popup is tested without a DOM.
// Everything returns i18n message keys; the popup turns them into text with t().

import { isFullyTranslated } from './job';
import type { JobErrorCode, JobStatus } from './job-protocol';
import type { MessageKey } from './i18n';
import { episodeKey } from './store';
import type { Episode, JobState } from './types';

/** What clicking the main button does. */
export type MainAction = 'start' | 'stop';

/** A run that redoes part of the work already saved (`StartMode` in lib/job-protocol.ts). */
export type RedoAction = 'retranslate' | 'rescan';

/** What is saved for the video in the active tab. */
export type SavedState = 'none' | 'scanned' | 'translated';

/** Reads an episode from the store as a SavedState. */
export function savedState(episode: Episode | undefined): SavedState {
  if (!episode?.cues.length) return 'none';
  return isFullyTranslated(episode) ? 'translated' : 'scanned';
}

/** Extra button shown under an error message. */
export type ErrorAction = 'pick-region' | 'open-settings';

export interface ActiveTab {
  id: number;
  url?: string;
}

export interface PopupView {
  button: { label: MessageKey; enabled: boolean; action: MainAction };
  /** Progress bar, present only while scanning or translating. `value` is 0..1. */
  progress?: { label: MessageKey; value: number };
  /** Status line under the button. Substitutions in `subs`. */
  message?: { key: MessageKey; subs: string[] };
  /** `untranslated`: lines still without text after a translation error, when known. */
  error?: { key: MessageKey; action?: ErrorAction; untranslated?: number };
  /** Buttons that redo saved work, shown when no run is active and something is saved. */
  redo: RedoAction[];
}

const ERROR_MESSAGES: Record<JobErrorCode, MessageKey> = {
  'bad-url': 'errorBadUrl',
  'no-region': 'errorNoRegion',
  'no-video': 'errorNoVideo',
  'region-off-screen': 'errorRegionOffScreen',
  capture: 'errorCapture',
  scan: 'errorScan',
  'no-cues': 'errorNoCues',
  interrupted: 'errorInterrupted',
  overlay: 'errorOverlay',
  'no-key': 'errorNoKey',
  'bad-key': 'errorBadKey',
  quota: 'errorQuota',
  network: 'errorNetwork',
  server: 'errorServer',
  provider: 'errorProvider',
  internal: 'errorInternal',
};

/** Every JobErrorCode, for tests and exhaustive checks. */
export const JOB_ERROR_CODES = Object.keys(ERROR_MESSAGES) as JobErrorCode[];

/** The message for a `JobState.error.code`. Unknown codes read as `internal`. */
export function errorMessageKey(code: string): MessageKey {
  return ERROR_MESSAGES[code as JobErrorCode] ?? ERROR_MESSAGES.internal;
}

/** The button that leads straight to the fix, if there is one. */
export function errorAction(code: string): ErrorAction | undefined {
  switch (code) {
    case 'no-region':
    case 'no-cues':
      return 'pick-region';
    case 'no-key':
    case 'bad-key':
    case 'provider':
      return 'open-settings';
    default:
      return undefined;
  }
}

function safeEpisodeKey(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return episodeKey(url);
  } catch {
    return undefined;
  }
}

/** Is `state` about the video open in `tab`? A finished or failed run on another tab or video does not apply here. */
export function isSameTarget(state: JobState, tab: ActiveTab | undefined): boolean {
  if (!tab || state.tabId === undefined || state.tabId !== tab.id) return false;
  const key = safeEpisodeKey(tab.url);
  return !state.episodeKey || !key || state.episodeKey === key;
}

const START_LABELS: Record<SavedState, MessageKey> = {
  none: 'actionScanAndTranslate',
  scanned: 'actionContinueTranslation',
  translated: 'actionShowTranslation',
};

/**
 * The popup for `state` (undefined until the service worker answers), the active tab (undefined when the tab has
 * no usable page) and what is saved for its video. Only one run exists at a time, so a running job shows Stop
 * whichever tab the popup opened on.
 *
 * The main button always starts in `auto` mode, which uses what is saved: it shows a saved translation again (after a
 * page reload, say), finishes an incomplete one, or scans. Redoing saved work is left to the `redo` buttons.
 */
export function popupView(
  state: JobStatus | undefined,
  tab: ActiveTab | undefined,
  saved: SavedState = 'none',
): PopupView {
  const START: PopupView['button'] = { label: START_LABELS[saved], enabled: true, action: 'start' };
  const redo: RedoAction[] = tab && saved !== 'none' ? ['retranslate', 'rescan'] : [];
  const percent = (p: number) => String(Math.round(Math.min(1, Math.max(0, p || 0)) * 100));
  switch (state?.phase) {
    case 'scanning':
    case 'translating': {
      const label: MessageKey = state.phase === 'scanning' ? 'phaseScanning' : 'phaseTranslating';
      return {
        button: { label: 'actionStop', enabled: true, action: 'stop' },
        progress: { label, value: Math.min(1, Math.max(0, state.progress || 0)) },
        message: state.wait
          ? { key: 'phaseWaitingServer', subs: [String(state.wait.seconds), percent(state.progress)] }
          : { key: label, subs: [percent(state.progress)] },
        redo: [],
      };
    }
    case 'ready':
      // Still clickable: after a page reload the overlay is gone, and this brings it back.
      if (isSameTarget(state, tab)) {
        // The overlay found no video when the cues came, and waits for one by itself (lib/overlay-follow.ts).
        const key: MessageKey = state.overlayPending ? 'phaseReadyOverlayPending' : 'phaseReady';
        return { button: START, message: { key, subs: [] }, redo };
      }
      // The run finished after the tab moved to another video (C-10): say where the translation went. The button
      // still acts on the video the tab shows now.
      if (state.pageMoved && tab && state.tabId === tab.id)
        return { button: START, message: { key: 'phaseReadyPageMoved', subs: [] }, redo };
      break;
    case 'error':
      // An error with no tab (e.g. a restarted worker that lost track) is shown wherever the popup opens.
      if (state.tabId === undefined || isSameTarget(state, tab)) {
        const code = state.error?.code ?? 'internal';
        const error: PopupView['error'] = { key: errorMessageKey(code), action: errorAction(code) };
        if (state.untranslated) error.untranslated = state.untranslated;
        return { button: START, error, redo };
      }
      break;
  }
  if (!tab) return { button: { ...START, enabled: false }, message: { key: 'noTab', subs: [] }, redo };
  return { button: START, redo };
}

/**
 * The job's error as a diagnostic line (developer English, like the other lines): code and message from
 * `JobState.error`, which the popup otherwise shows only as a sentence keyed on the code. Undefined unless in error.
 */
export function jobErrorDiag(state: JobState | undefined): string | undefined {
  if (state?.phase !== 'error' || !state.error) return undefined;
  const { code, message } = state.error;
  return message ? `Job error (${code}): ${message}` : `Job error (${code})`;
}
