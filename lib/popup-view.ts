// What the popup shows for a given JobState (A-08). Pure functions, so most of the popup is tested without a DOM.
// Everything returns i18n message keys; the popup turns them into text with t().

import { editedCount } from './cue-edit';
import { isFullyTranslated } from './job';
import type { JobErrorCode, JobStatus } from './job-protocol';
import type { MessageKey } from './i18n';
import type { WaitReason } from './translate';
import { episodeKey } from './store';
import { exportableCount, isImported, type SubtitleContent } from './subtitle-file';
import type { Episode, JobState } from './types';

/** What clicking the main button does. */
export type MainAction = 'start' | 'stop';

/** A run that redoes part of the work already saved (`StartMode` in lib/job-protocol.ts). */
export type RedoAction = 'retranslate' | 'rescan';

/**
 * What is saved for the video in the active tab. `empty`: fully translated, but no line has any text (every line was
 * answered as not dialogue, e.g. a region that only caught a watermark): "Hiện bản dịch" would show nothing.
 */
export type SavedState = 'none' | 'scanned' | 'translated' | 'empty';

/** Lines of `episode` still without a translation: what "Continue translating" would send. */
export function untranslatedCount(episode: Episode | undefined): number {
  return episode?.cues.filter((c) => c.text === undefined).length ?? 0;
}

/** Reads an episode from the store as a SavedState. */
export function savedState(episode: Episode | undefined): SavedState {
  if (!episode?.cues.length) return 'none';
  if (!isFullyTranslated(episode)) return 'scanned';
  return episode.cues.some((c) => !!c.text?.trim()) ? 'translated' : 'empty';
}

/** How far an unfinished retranslation draft (`Episode.retranslation`, lib/job.ts) has got. */
export interface DraftProgress {
  /** Draft lines that have a text. */
  done: number;
  /** Lines in the draft. */
  total: number;
}

/**
 * The episode's unfinished retranslation draft, if any. While it exists the old translation stays live (it is what the
 * overlay shows), but the main button reads "Dịch tiếp", which would finish the draft at the cost of API calls.
 */
export function draftProgress(episode: Episode | undefined): DraftProgress | undefined {
  const draft = episode?.retranslation;
  if (!draft) return undefined;
  return { done: draft.cues.filter((c) => c.text !== undefined).length, total: draft.cues.length };
}

/** The episode without its retranslation draft: what "Bỏ bản dịch dở" saves. Pure. */
export function withoutDraft(episode: Episode): Episode {
  const { retranslation: _r, ...rest } = episode;
  return rest;
}

/** The warning asked before a rescan replaces `episode`, or undefined when nothing the user cares for is lost. */
export function rescanWarning(episode: Episode | undefined): { key: MessageKey; subs: string[] } | undefined {
  if (!episode?.cues.length) return undefined;
  // Lines imported from a file cannot be got back by scanning: say they will be replaced, edits or not.
  if (isImported(episode)) return { key: 'rescanImportedWarning', subs: [String(episode.cues.length)] };
  const edited = editedCount(episode.cues);
  return edited ? { key: 'rescanEditedWarning', subs: [String(edited)] } : undefined;
}

/** Extra button shown under an error message. */
export type ErrorAction = 'pick-region' | 'open-settings';

export interface ActiveTab {
  id: number;
  url?: string;
  /** Page title, used to name exported subtitle files. */
  title?: string;
}

export interface PopupView {
  button: { label: MessageKey; enabled: boolean; action: MainAction };
  /** Progress bar, present only while scanning or translating. `value` is 0..1. */
  progress?: { label: MessageKey; value: number };
  /** Status line under the button. Substitutions in `subs`. */
  message?: { key: MessageKey; subs: string[] };
  /** A note shown once under the status line, e.g. that this machine scans slowly (C-04). */
  notice?: MessageKey;
  /**
   * `untranslated`: lines still without text after a translation error, when known. `hint`: what to press to try again,
   * named after the button the popup shows now (the error text itself names none).
   */
  error?: { key: MessageKey; action?: ErrorAction; untranslated?: number; hint?: MessageKey };
  /** Buttons that redo saved work, shown when no run is active and something is saved. */
  redo: RedoAction[];
  /**
   * An unfinished retranslation draft for the tab's video, shown when no run is active: the old translation is still
   * the one in use, and can be shown without finishing the draft ("Hiện bản dịch cũ").
   */
  draft?: DraftProgress;
}

const ERROR_MESSAGES: Record<JobErrorCode, MessageKey> = {
  'bad-url': 'errorBadUrl',
  'no-region': 'errorNoRegion',
  'no-video': 'errorNoVideo',
  'region-off-screen': 'errorRegionOffScreen',
  'live-video': 'errorLiveVideo',
  capture: 'errorCapture',
  'ocr-model': 'errorOcrModel',
  'ocr-init': 'errorOcrInit',
  'start-again': 'errorStartAgain',
  scan: 'errorScan',
  'scan-stalled': 'errorScanStalled',
  'no-cues': 'errorNoCues',
  interrupted: 'errorInterrupted',
  overlay: 'errorOverlay',
  'storage-full': 'errorStorageFull',
  'storage-full-translate': 'errorStorageFullTranslate',
  'no-key': 'errorNoKey',
  'bad-key': 'errorBadKey',
  quota: 'errorQuota',
  network: 'errorNetwork',
  server: 'errorServer',
  provider: 'errorProvider',
  internal: 'errorInternal',
};

/** What the popup says while the run waits to retry, by `RetryWait.reason`. */
const WAIT_MESSAGES: Record<WaitReason, MessageKey> = {
  network: 'phaseWaitingNetwork',
  server: 'phaseWaitingServer',
  quota: 'phaseWaitingQuota',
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

/** Is `tab` showing the video the run's tab had moved to when it failed (`JobStatus.movedTo`)? */
function isMovedTarget(state: JobStatus, tab: ActiveTab | undefined): boolean {
  if (!tab || !state.movedTo || state.tabId !== tab.id) return false;
  return safeEpisodeKey(tab.url) === state.movedTo;
}

/**
 * What the popup knows now about the causes of some errors, read on every render: a job state keeps the error of the
 * last run, and the user may have fixed its cause since. `undefined` means not known (yet): the error stays.
 */
export interface PopupContext {
  /** A subtitle region is saved for the tab's site (fixes `no-region`). */
  hasRegion?: boolean;
  /** A key is saved for the server the settings point at (fixes `no-key`). */
  hasKey?: boolean;
  /** A key was saved in this popup after the run failed (may fix `bad-key`). */
  keyChanged?: boolean;
}

/** Has the user fixed what caused `code` since the run failed? */
function errorResolved(code: string, ctx: PopupContext): boolean {
  if (code === 'no-region') return ctx.hasRegion === true;
  if (code === 'no-key') return ctx.hasKey === true;
  if (code === 'bad-key') return ctx.keyChanged === true;
  return false;
}

/** Errors whose text leaves "what to press" to `retryHint`, as the button to press depends on what is saved. */
const TRANSLATE_RETRY: readonly string[] = ['quota', 'network', 'server', 'storage-full-translate'];
/** After `storage-full`, the main button (whatever it reads) saves the kept scan instead of scanning again. */
const KEPT_SCAN_HINTS: Partial<Record<SavedState, MessageKey>> = {
  none: 'hintKeptScanAndTranslate',
  scanned: 'hintKeptContinue',
  translated: 'hintKeptShow',
};
const SCAN_RETRY: readonly string[] = ['interrupted', 'no-cues'];

/**
 * Names the button that tries again after `code`, the one the popup shows: the main button continues a partial
 * translation or starts the first scan, while a full saved translation is redone from the redo row.
 */
export function retryHint(code: string, saved: SavedState, imported: boolean): MessageKey | undefined {
  if (code === 'storage-full') return KEPT_SCAN_HINTS[saved];
  if (SCAN_RETRY.includes(code)) return saved === 'none' ? 'hintScanAndTranslate' : 'hintRescan';
  if (!TRANSLATE_RETRY.includes(code)) return undefined;
  if (saved === 'scanned') return 'hintContinue';
  if (saved === 'none') return 'hintScanAndTranslate';
  // An imported translation has no source text: only a rescan redoes it.
  return imported ? 'hintRescan' : 'hintRetranslate';
}

const START_LABELS: Record<SavedState, MessageKey> = {
  none: 'actionScanAndTranslate',
  scanned: 'actionContinueTranslation',
  translated: 'actionShowTranslation',
  empty: 'actionNothingToShow',
};

/**
 * The popup for `state` (undefined until the service worker answers), the active tab (undefined when the tab has
 * no usable page) and what is saved for its video. Only one run exists at a time, so a running job shows Stop
 * whichever tab the popup opened on.
 *
 * The main button always starts in `auto` mode, which uses what is saved: it shows a saved translation again (after a
 * page reload, say), finishes an incomplete one, or scans. Redoing saved work is left to the `redo` buttons.
 *
 * `untranslated`: lines of the saved episode still without text (`untranslatedCount`), told when a run ends ready
 * with the translation incomplete.
 *
 * `draft`: the saved episode's unfinished retranslation (`draftProgress`), passed on in the view when no run is active.
 *
 * A saved translation with no text at all (`empty`) disables the main button: showing it would draw nothing.
 */
export function popupView(
  state: JobStatus | undefined,
  tab: ActiveTab | undefined,
  saved: SavedState = 'none',
  imported = false,
  untranslated = 0,
  draft?: DraftProgress,
  ctx: PopupContext = {},
): PopupView {
  const v = viewFor(state, tab, saved, imported, untranslated, !!draft, ctx);
  if (state?.phase === 'ready' && state.partialScan && isSameTarget(state, tab)) v.notice ??= 'noticePartialScan';
  const busy = state?.phase === 'scanning' || state?.phase === 'translating';
  return draft && tab && !busy ? { ...v, draft } : v;
}

const EMPTY_MESSAGE: PopupView['message'] = { key: 'savedNoTranslatedText', subs: [] };

function viewFor(
  state: JobStatus | undefined,
  tab: ActiveTab | undefined,
  saved: SavedState,
  imported: boolean,
  untranslated: number,
  hasDraft: boolean,
  ctx: PopupContext,
): PopupView {
  const START: PopupView['button'] = { label: START_LABELS[saved], enabled: saved !== 'empty', action: 'start' };
  // An imported translation has no source text to translate again: only a rescan can redo it.
  const redo: RedoAction[] = !tab || saved === 'none' ? [] : imported ? ['rescan'] : ['retranslate', 'rescan'];
  const percent = (p: number) => String(Math.round(Math.min(1, Math.max(0, p || 0)) * 100));
  switch (state?.phase) {
    case 'scanning':
    case 'translating': {
      const label: MessageKey = state.phase === 'scanning' ? 'phaseScanning' : 'phaseTranslating';
      const scanning = state.phase === 'scanning';
      // Only one run exists at a time: a run on another tab shows Stop here too, so say whose run it is.
      if (tab && state.tabId !== undefined && state.tabId !== tab.id)
        return {
          button: { label: 'actionStop', enabled: true, action: 'stop' },
          progress: { label, value: Math.min(1, Math.max(0, state.progress || 0)) },
          message: { key: scanning ? 'phaseOtherTabScanning' : 'phaseOtherTabTranslating', subs: [] },
          redo: [],
        };
      // Once the video has finished seeking, the scan waits for OCR: say how many frames are left (C-04).
      const ocrLeft = scanning && state.ocrLeft !== undefined ? Math.max(0, Math.round(state.ocrLeft)) : undefined;
      // Before the capture opens, the first scan downloads the OCR model: say so rather than sit at a silent 0%. Once
      // it is all in, the engine starts up (sessions, start-up check), which can take a while too: say that instead.
      if (scanning && state.modelDownload !== undefined)
        return {
          button: { label: 'actionStop', enabled: true, action: 'stop' },
          progress: { label, value: Math.min(1, Math.max(0, state.progress || 0)) },
          message:
            state.modelDownload >= 1
              ? { key: 'phaseStartingOcr', subs: [] }
              : { key: 'phaseLoadingModel', subs: [percent(state.modelDownload)] },
          redo: [],
        };
      return {
        button: { label: 'actionStop', enabled: true, action: 'stop' },
        progress: { label, value: Math.min(1, Math.max(0, state.progress || 0)) },
        message: state.wait
          ? {
              key: WAIT_MESSAGES[state.wait.reason ?? 'server'] ?? 'phaseWaitingServer',
              subs: [String(state.wait.seconds), percent(state.progress)],
            }
          : ocrLeft !== undefined
            ? { key: 'phaseScanningOcr', subs: [String(ocrLeft), percent(state.progress)] }
            : { key: label, subs: [percent(state.progress)] },
        ...(scanning && state.slowMachine ? { notice: 'noticeSlowMachine' as MessageKey } : {}),
        redo: [],
      };
    }
    case 'ready':
      // Still clickable: after a page reload the overlay is gone, and this brings it back. Nothing saved any more (the
      // episode was deleted since): the default view.
      if (isSameTarget(state, tab) && saved !== 'none') {
        // The overlay found no video when the cues came, and waits for one by itself (lib/overlay-follow.ts).
        if (state.overlayPending)
          return { button: START, message: { key: 'phaseReadyOverlayPending', subs: [] }, redo };
        if (saved === 'empty') return { button: START, message: EMPTY_MESSAGE, redo };
        // An unfinished retranslation: the draft box says what is shown and what "Dịch tiếp" would do.
        if (hasDraft) return { button: START, redo };
        // Shown, but some lines have no translation: the button offers to continue, so the message says why.
        if (saved === 'scanned') {
          const message: PopupView['message'] =
            untranslated > 0
              ? { key: 'phaseReadyIncomplete', subs: [String(untranslated)] }
              : { key: 'phaseReadyIncompleteNoCount', subs: [] };
          return { button: START, message, redo };
        }
        return { button: START, message: { key: 'phaseReady', subs: [] }, redo };
      }
      // The run finished after the tab moved to another video (C-10): say where the translation went. The button
      // still acts on the video the tab shows now.
      if (state.pageMoved && tab && state.tabId === tab.id)
        return { button: START, message: { key: 'phaseReadyPageMoved', subs: [] }, redo };
      break;
    case 'error':
      // An error with no tab (e.g. a restarted worker that lost track) is shown wherever the popup opens. One raised
      // after the tab moved to another video (`movedTo`: start-again, scan-stalled...) is shown on that video too,
      // or "press again" would never be seen; on any other video it stays hidden.
      if (state.tabId === undefined || isSameTarget(state, tab) || isMovedTarget(state, tab)) {
        const code = state.error?.code ?? 'internal';
        // The user fixed the cause since (picked a region, saved a key): the error no longer applies.
        if (errorResolved(code, ctx)) break;
        const error: PopupView['error'] = { key: errorMessageKey(code), action: errorAction(code) };
        if (state.untranslated) error.untranslated = state.untranslated;
        const hint = retryHint(code, saved, imported);
        if (hint) error.hint = hint;
        return { button: START, error, redo };
      }
      break;
  }
  if (!tab) return { button: { ...START, enabled: false }, message: { key: 'noTab', subs: [] }, redo };
  if (saved === 'empty') return { button: START, message: EMPTY_MESSAGE, redo };
  return { button: START, redo };
}

/**
 * A readable form of a saved episode's page address: without the scheme and a leading `www.`. The key is the fallback
 * for an unparsable URL. Shown under the title in the saved list, or alone for an episode saved without one.
 */
export function episodeLabel(episode: Pick<Episode, 'key' | 'url'>): string {
  try {
    const u = new URL(episode.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return episode.key;
    const host = u.hostname.replace(/^www\./, '');
    let rest = u.pathname === '/' ? '' : u.pathname;
    if (u.search) rest += u.search;
    try {
      rest = decodeURI(rest);
    } catch {
      // Keep the encoded form.
    }
    return host + rest;
  } catch {
    return episode.key;
  }
}

/**
 * How the saved list names an episode: its page title (`Episode.title`), else its readable address. `address` is set
 * only beside a title, as the secondary line.
 */
export function episodeName(episode: Pick<Episode, 'key' | 'url' | 'title'>): { name: string; address?: string } {
  const address = episodeLabel(episode);
  const title = episode.title?.trim();
  return title ? { name: title, address } : { name: address };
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

// ---------- Subtitle files ----------

const CONTENT_LABELS: Record<SubtitleContent, MessageKey> = {
  translation: 'subtitleContentTranslation',
  source: 'subtitleContentSource',
  both: 'subtitleContentBoth',
};

/** The message for an export content choice. */
export function contentLabel(content: SubtitleContent): MessageKey {
  return CONTENT_LABELS[content];
}

export interface SubtitleView {
  /** What an export can hold, in menu order. Empty when there is nothing to export. */
  exportContents: SubtitleContent[];
  /** The choice selected first: the translation when there is one. */
  defaultContent?: SubtitleContent;
  /** Whether a file can be imported now: the tab has a video URL and no run is active. */
  canImport: boolean;
}

/**
 * The subtitle file section for the episode saved for the tab's video. Translation needs at least one translated
 * line, source at least one scanned line (an imported episode has none), both needs the two.
 */
export function subtitleView(episode: Episode | undefined, hasVideoKey: boolean, busy: boolean): SubtitleView {
  const cues = episode?.cues ?? [];
  const has = (c: SubtitleContent) => exportableCount(cues, c) > 0;
  const exportContents: SubtitleContent[] = [];
  if (has('translation')) exportContents.push('translation');
  if (has('source')) exportContents.push('source');
  if (exportContents.length === 2) exportContents.push('both');
  return { exportContents, defaultContent: exportContents[0], canImport: hasVideoKey && !busy };
}
