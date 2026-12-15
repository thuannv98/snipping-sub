// What the popup shows for a given JobState (A-08). Pure functions, so most of the popup is tested without a DOM.
// Everything returns i18n message keys; the popup turns them into text with t().

import type { JobErrorCode } from './job-protocol';
import type { MessageKey } from './i18n';
import { episodeKey } from './store';
import type { JobState } from './types';

/** What clicking the main button does. */
export type MainAction = 'start' | 'stop' | 'none';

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
  error?: { key: MessageKey; action?: ErrorAction };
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

const START: PopupView['button'] = { label: 'actionScanAndTranslate', enabled: true, action: 'start' };

/**
 * The popup for `state` (undefined until the service worker answers) and the active tab (undefined when the tab has
 * no usable page). Only one run exists at a time, so a running job shows Stop whichever tab the popup opened on.
 */
export function popupView(state: JobState | undefined, tab: ActiveTab | undefined): PopupView {
  const percent = (p: number) => String(Math.round(Math.min(1, Math.max(0, p || 0)) * 100));
  switch (state?.phase) {
    case 'scanning':
    case 'translating': {
      const label: MessageKey = state.phase === 'scanning' ? 'phaseScanning' : 'phaseTranslating';
      return {
        button: { label: 'actionStop', enabled: true, action: 'stop' },
        progress: { label, value: Math.min(1, Math.max(0, state.progress || 0)) },
        message: { key: label, subs: [percent(state.progress)] },
      };
    }
    case 'ready':
      if (isSameTarget(state, tab))
        return {
          button: { label: 'actionReady', enabled: false, action: 'none' },
          message: { key: 'phaseReady', subs: [] },
        };
      break;
    case 'error':
      // An error with no tab (e.g. a restarted worker that lost track) is shown wherever the popup opens.
      if (state.tabId === undefined || isSameTarget(state, tab)) {
        const code = state.error?.code ?? 'internal';
        return { button: START, error: { key: errorMessageKey(code), action: errorAction(code) } };
      }
      break;
  }
  if (!tab) return { button: { ...START, enabled: false }, message: { key: 'noTab', subs: [] } };
  return { button: START };
}
