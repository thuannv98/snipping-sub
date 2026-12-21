// The popup (A-08): one main button driven by JobState, settings and diagnostics in collapsible sections.
//
// Settings live in the popup rather than a separate options page: they share the popup's store and active tab, an
// error such as `no-key` can open them in place, and there is one entrypoint less to wire and test.
//
// Every browser API comes in through PopupDeps, so tests mount the popup in happy-dom with fakes. The API key is
// written to the store and never read back into the page: the key field is always emptied after a save, and the
// popup only ever learns whether a key exists.

import { autoshowOrigin, type Autoshow } from '../../lib/autoshow';
import { clampBaseRate, DEFAULT_BASE_RATE, MAX_BASE_RATE, MIN_BASE_RATE } from '../../lib/dub';
import { defaultVoice, rateFor, resolveVoice, vietnameseVoices, voiceKind, type DubVoice } from '../../lib/dub-voice';
import {
  CONTROL_DEFAULT_SECONDS,
  CONTROL_MAX_SECONDS,
  CONTROL_MIN_SECONDS,
  controlReport,
  controlSeconds,
  formatControlReport,
  formatVideoTime,
  type ControlStore,
} from '../../lib/control-scan';
import { serializeGlossary, type GlossaryEntry } from '../../lib/glossary';
import { glossaryCheckView, glossaryEditorView, glossarySite } from '../../lib/glossary-view';
import { COMMANDS, shortcutRows, type CommandName } from '../../lib/commands';
import { t, type MessageKey } from '../../lib/i18n';
import type { JobRequest, StartMode } from '../../lib/job-protocol';
import { keyTestMessageKey, type KeyTestOutcome } from '../../lib/key-test';
import { PRESETS } from '../../lib/llm';
import type { CropImage } from '../../lib/scan-diag';
import type { Reply } from '../../lib/messages';
import type { CaptionStyleModeReply, DubOptions, DubSetReply, OverlayShowSavedReply } from '../../lib/overlay-protocol';
import {
  jobErrorDiag,
  contentLabel,
  draftProgress,
  episodeName,
  popupView,
  rescanWarning,
  savedState,
  untranslatedCount,
  subtitleView,
  type ActiveTab,
  type ErrorAction,
  type PopupContext,
  type PopupView,
  type RedoAction,
  type SavedState,
} from '../../lib/popup-view';
import type { RegionPickResult } from '../../lib/region-protocol';
import {
  BATCH_SIZE_MAX,
  BATCH_SIZE_MIN,
  episodeKey,
  GlossaryLimitError,
  MAX_GLOSSARY_SITES,
  originOf,
  PROVIDERS,
  resolveBaseUrl,
  type KeyState,
  type Provider,
  type Store,
} from '../../lib/store';
import { secureOriginOf } from '../../lib/base-url';
import {
  exportableCount,
  isImported,
  serializeCues,
  SUBTITLE_MIME,
  subtitleFileName,
  type SubtitleContent,
  type SubtitleFormat,
} from '../../lib/subtitle-file';
import type { ImportTarget } from '../../lib/subtitle-import';
import type { EpisodeWriteMsg, EpisodeWriteReply } from '../../lib/episode-write';
import type { DubWrite, DubWriteMsg, DubWriteReply } from '../../lib/popup-write';
import {
  episodeOffsetMs,
  formatOffset,
  OFFSET_STEPS_MS,
  type EpisodeOffsetReply,
  type OffsetChange,
} from '../../lib/timing-offset';
import { DEFAULT_BATCH_SIZE, toLlmProvider } from '../../lib/translate';
import type { Episode, JobState, Settings } from '../../lib/types';

/** Gemini API terms: what Google may do with what the free tier is sent (cloud OCR privacy note). */
const GEMINI_TERMS_URL = 'https://ai.google.dev/gemini-api/terms';

export interface PopupDeps {
  /**
   * Everything but episode and dubbing writes: the service worker is the only writer of episodes (`writeEpisode`) and
   * of the dubbing options (`writeDub`), so a delete or a discarded draft goes through the queue the job's batch saves
   * go through, a voice change through the one dubbing on and off goes through, and neither can undo the other.
   */
  store: Omit<Store, 'updateEpisode' | 'putEpisode' | 'deleteEpisode' | 'putDubOptions' | 'putDubRate'>;
  /** Sends an episode write to the service worker (lib/episode-write.ts). */
  writeEpisode(msg: EpisodeWriteMsg): Promise<EpisodeWriteReply | undefined>;
  /** Sends a dubbing option write to the service worker (lib/popup-write.ts). */
  writeDub(msg: DubWriteMsg): Promise<DubWriteReply | undefined>;
  /** The tab the popup was opened on, or undefined when there is none. */
  activeTab(): Promise<ActiveTab | undefined>;
  sendJob(req: JobRequest): Promise<Reply<JobState>>;
  /**
   * Cloud OCR (lib/cloud-ocr.ts, experiment): read the subtitles with the translation model instead of the local
   * engine. `check` sends the check image and says whether the model read it.
   */
  cloudOcr?: {
    get(): Promise<boolean>;
    set(on: boolean): Promise<void>;
    check(): Promise<{ ok: true; read: string } | { ok: false; why: string }>;
  };
  /** Calls `cb` with every `job-state` broadcast from the service worker. */
  onJobState(cb: (state: JobState) => void): void;
  pickRegion(tabId: number): Promise<RegionPickResult>;
  /** Asks for an optional host permission, e.g. `https://example.com/*`. Must run inside a click. */
  requestOrigin(pattern: string): Promise<boolean>;
  /**
   * The latest diagnostic lines: scan (`SCAN_DIAG_KEY`), translation (`TRANSLATE_DIAG_KEY`), timing
   * (`TIMING_DIAG_KEY`), overlay (`OVERLAY_DIAG_KEY`), dubbing (`DUB_DIAG_KEY`). The popup puts the job's error, if
   * any, above them.
   */
  readDiag(): Promise<string | undefined>;
  copyText(text: string): Promise<void>;
  openBench(): void;
  testKey(settings: Settings, apiKey: string | undefined): Promise<KeyTestOutcome>;
  /** Opens the welcome page with the API key guide (C-08). Without it the settings have no button for it. */
  openWelcome?(): void;
  /** The key combination bound to a manifest command (`pick-region`, `toggle-dub`), if any. */
  shortcut(command: string): Promise<string | undefined>;
  /**
   * Every manifest command with its key (`chrome.commands.getAll()`), for the shortcut list in the settings
   * (lib/commands.ts). Without it the list is not shown.
   */
  shortcuts?(): Promise<ReadonlyArray<{ name?: string; shortcut?: string }>>;
  /** Opens chrome://extensions/shortcuts, where Chrome lets the user change the keys. */
  openShortcuts?(): void;
  /** Dubbing (B-11): store the change and apply it on the active tab, through the service worker. Call from the click. */
  setDub(tabId: number, patch: Partial<DubOptions>): Promise<DubSetReply>;
  /**
   * Caption style mode (C-11): turn it on or off on the active tab, through the service worker. Call from the click.
   * Without it the popup has no caption style button.
   */
  captionStyle?(tabId: number): Promise<CaptionStyleModeReply>;
  /** Auto-show after a reload (B-07). `grant` must be called straight from the click. */
  autoshow: Pick<Autoshow, 'list' | 'grant' | 'revoke'>;
  /** Control scans (B-01). Without it the Diagnostics section has no control scan tools. */
  controlScans?: ControlStore;
  /**
   * The image OCR read last in the latest scan (C-02): `read` it, `save` it to a local file. Without it the
   * Diagnostics section has no "save the crop" button. The image never leaves the machine.
   */
  cropImage?: { read(): Promise<CropImage | undefined>; save(image: CropImage): void };
  /** The popup's own speechSynthesis (C-06): the voice list and the preview. Without it no voice list is shown. */
  speech?: PopupSpeech;
  /** EXPERIMENT (lib/speechify.ts): the user's Speechify key. Without it there is no key field. */
  speechifyKey?: { get(): Promise<string>; set(key: string): Promise<void> };
  /**
   * Hands an exported subtitle file to the user. Default: a Blob URL clicked as a download link in the popup, which
   * needs no `downloads` permission and sends nothing anywhere.
   */
  saveFile?(name: string, blob: Blob): void;
  /**
   * Opens the subtitle import page (entrypoints/import/) in a tab for `target`. The import happens there, not in the
   * popup: on some platforms the file dialog closes the popup and its code with it. Without it there is no import
   * button.
   */
  openImport?(target: ImportTarget): void;
  /**
   * Shows the saved (live) translation on the tab without starting a run, so without any API call: for an episode
   * whose retranslation draft is unfinished, where the main button would continue the draft. Resolves with what
   * happened (`overlay-show-saved`, lib/overlay-protocol.ts). Call from the click. Without it there is no "show the
   * old translation" button.
   */
  showSaved?(tabId: number): Promise<OverlayShowSavedReply['result']>;
  /**
   * Changes the timing offset of the tab's episode (lib/timing-offset.ts) through the service worker, which stores it
   * and sends the overlay in the tab its cues again. Without it there are no offset buttons.
   */
  setOffset?(tabId: number, change: OffsetChange): Promise<EpisodeOffsetReply>;
}

/**
 * The browser's voices, seen from the popup (C-06). The popup and the page share the browser's voice list, so the
 * choice made here by name is found again by the dubbing driver in the content script.
 */
export interface PopupSpeech {
  /** speechSynthesis.getVoices(); may be empty until the list has loaded. */
  getVoices(): DubVoice[];
  /** Calls `cb` on every `voiceschanged` (the list loaded, or Edge added its online voices). */
  onVoicesChanged(cb: () => void): void;
  /**
   * Reads `text` with `voice` (the browser's default when undefined) at `rate`, stopping anything read before. May
   * return a promise that rejects with the reason the line could not be read (EXPERIMENT: Speechify voices).
   */
  speak(text: string, voice: DubVoice | undefined, rate: number): void | Promise<void>;
}

/** Downloads `blob` as `name` through a temporary link: no permission needed, nothing leaves the machine. */
function downloadBlob(doc: Document, name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  doc.body.append(a);
  a.click();
  a.remove();
  // The download has its own copy once started; a closing popup frees the URL anyway.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const PROVIDER_LABELS: Record<Provider, MessageKey> = {
  gemini: 'providerGemini',
  anthropic: 'providerAnthropic',
  'openai-compatible': 'providerOpenAiCompatible',
};

type Attrs = Record<string, string>;

function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Attrs = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

/** Builds the popup inside `root` and wires it to `deps`. Resolves once the first state has been rendered. */
export async function mountPopup(root: HTMLElement, deps: PopupDeps): Promise<void> {
  const doc = root.ownerDocument;
  const { store } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...c: Array<Node | string>) =>
    h(doc, tag, attrs, ...c);

  const option = (label: string, value: string) => el('option', { value }, label);

  // ---------- Main: button, progress, message, error ----------

  const mainBtn = el('button', { id: 'main', class: 'primary' });
  const progress = el('progress', {
    id: 'progress',
    max: '1',
    value: '0',
    hidden: '',
    'aria-label': t('progressLabel'),
  });
  const message = el('p', { id: 'message', class: 'message', 'aria-live': 'polite' });
  const notice = el('p', { id: 'notice', class: 'status', hidden: '' });
  const errorText = el('p', { id: 'error-text' });
  const errorBtn = el('button', { id: 'error-action' });
  const errorBox = el('div', { id: 'error', class: 'error', role: 'alert', hidden: '' }, errorText, errorBtn);
  const redoBtns: Record<RedoAction, HTMLButtonElement> = {
    retranslate: el('button', { id: 'retranslate', title: t('actionRetranslateHint') }, t('actionRetranslate')),
    rescan: el('button', { id: 'rescan', title: t('actionRescanHint') }, t('actionRescan')),
  };
  const redoRow = el('div', { id: 'redo', class: 'row', hidden: '' }, redoBtns.retranslate, redoBtns.rescan);
  // What each redo button costs, in plain sight: one click sends the whole video to the provider again.
  const redoHints: Record<RedoAction, HTMLParagraphElement> = {
    retranslate: el('p', { id: 'retranslate-hint', class: 'status' }, t('actionRetranslateHint')),
    rescan: el('p', { id: 'rescan-hint', class: 'status' }, t('actionRescanHint')),
  };
  const redoHintBox = el('div', { id: 'redo-hints', hidden: '' }, redoHints.retranslate, redoHints.rescan);
  const autoshowBtn = el('button', { id: 'autoshow-on', hidden: '' }, t('autoshowOffer'));
  // Dubbing (B-11): read the translation aloud.
  const dubInput = el('input', { id: 'dub', type: 'checkbox' });
  const dubShortcut = el('p', { id: 'dub-shortcut', class: 'status' });
  const dubStatus = el('p', { id: 'dub-status', class: 'status', 'aria-live': 'polite' });
  const dubBox = el(
    'div',
    { id: 'dub-box' },
    el('label', { class: 'check' }, dubInput, t('dubToggle')),
    dubStatus,
    dubShortcut,
  );
  // Caption style mode (C-11): move and restyle the translation on the video.
  const styleBtn = el('button', { id: 'caption-style' }, t('captionStyleButton'));
  const styleStatus = el('p', { id: 'caption-style-status', class: 'status', 'aria-live': 'polite' });
  const styleShortcut = el('p', { id: 'caption-style-shortcut', class: 'status' });
  const styleBox = el('div', { id: 'caption-style-box' }, styleBtn, styleStatus, styleShortcut);
  // Timing offset of the tab's episode: show every line earlier or later by a constant amount.
  const offsetValue = el('span', { id: 'offset-value' });
  const offsetStepBtn = (sign: 1 | -1, ms: number) => {
    const btn = el('button', { class: 'offset-step', 'data-delta': String(sign * ms) }, formatOffset(ms).slice(1));
    btn.title = t(sign < 0 ? 'offsetEarlierHint' : 'offsetLaterHint', formatOffset(ms).slice(1));
    return btn;
  };
  const offsetEarlierBtns = [...OFFSET_STEPS_MS].reverse().map((ms) => offsetStepBtn(-1, ms));
  const offsetLaterBtns = OFFSET_STEPS_MS.map((ms) => offsetStepBtn(1, ms));
  const offsetResetBtn = el('button', { id: 'offset-reset' }, t('offsetReset'));
  const offsetStatus = el('p', { id: 'offset-status', class: 'status', 'aria-live': 'polite' });
  const offsetBox = el(
    'div',
    { id: 'offset-box', hidden: '' },
    el('p', { class: 'status' }, t('offsetLabel'), ' ', offsetValue),
    el(
      'div',
      { class: 'row' },
      el('span', { class: 'offset-side' }, t('offsetEarlier')),
      ...offsetEarlierBtns,
      el('span', { class: 'offset-side' }, t('offsetLater')),
      ...offsetLaterBtns,
    ),
    el('div', { class: 'row' }, offsetResetBtn),
    offsetStatus,
  );
  styleBox.hidden = !deps.captionStyle;
  const autoshowStatus = el('p', { id: 'autoshow-status', class: 'status', 'aria-live': 'polite' });
  // An unfinished retranslation (Episode.retranslation): the old translation is still live. Show it without an API
  // call, or throw the draft away after an inline confirmation.
  const draftText = el('p', { id: 'draft-text' });
  const draftShowBtn = el('button', { id: 'draft-show-old', title: t('draftShowOldHint') }, t('draftShowOld'));
  draftShowBtn.hidden = !deps.showSaved;
  const draftDiscardBtn = el('button', { id: 'draft-discard' }, t('draftDiscard'));
  const draftAskText = el('p', { id: 'draft-discard-warning' });
  const draftConfirmBtn = el('button', { id: 'draft-discard-confirm' }, t('draftDiscardConfirm'));
  const draftCancelBtn = el('button', { id: 'draft-discard-cancel' }, t('draftDiscardCancel'));
  const draftAsk = el(
    'div',
    { id: 'draft-discard-ask', class: 'error', role: 'alert', hidden: '' },
    draftAskText,
    el('div', { class: 'row' }, draftConfirmBtn, draftCancelBtn),
  );
  const draftBox = el(
    'div',
    { id: 'draft', hidden: '' },
    draftText,
    el('div', { class: 'row' }, draftShowBtn, draftDiscardBtn),
    el(
      'p',
      { id: 'draft-show-old-hint', class: 'status', ...(deps.showSaved ? {} : { hidden: '' }) },
      t('draftShowOldHint'),
    ),
    draftAsk,
  );
  const draftStatus = el('p', { id: 'draft-status', class: 'status', 'aria-live': 'polite' });
  // Asked before a rescan drops lines the user edited on the overlay (B-06), or lines imported from a file.
  const rescanWarnText = el('p', { id: 'rescan-warning' });
  const rescanConfirmBtn = el('button', { id: 'rescan-confirm' }, t('rescanConfirm'));
  const rescanCancelBtn = el('button', { id: 'rescan-cancel' }, t('rescanCancel'));
  const rescanAsk = el(
    'div',
    { id: 'rescan-ask', class: 'error', role: 'alert', hidden: '' },
    rescanWarnText,
    el('div', { class: 'row' }, rescanConfirmBtn, rescanCancelBtn),
  );

  // ---------- Subtitle files: export and import ----------

  const subFormatSel = el('select', { id: 'subtitle-format' });
  subFormatSel.add(option(t('subtitleFormatSrt'), 'srt'));
  subFormatSel.add(option(t('subtitleFormatVtt'), 'vtt'));
  const subContentSel = el('select', { id: 'subtitle-content' });
  const subExportBtn = el('button', { id: 'subtitle-export' }, t('subtitleExport'));
  const subExportBox = el(
    'div',
    { id: 'subtitle-export-box' },
    el('label', {}, t('subtitleFormat'), subFormatSel),
    el('label', {}, t('subtitleContent'), subContentSel),
    el('div', { class: 'row' }, subExportBtn),
  );
  const subExportNone = el('p', { id: 'subtitle-export-none', class: 'status' }, t('subtitleExportNone'));
  // Import happens on its own page (entrypoints/import/): the file dialog may close the popup (see `openImport`).
  const subImportBtn = el('button', { id: 'subtitle-import' }, t('subtitleImport'));
  const subImportBox = el(
    'div',
    { id: 'subtitle-import-box' },
    el('div', { class: 'row' }, subImportBtn),
    el('p', { class: 'status' }, t('subtitleImportOpenHint')),
  );
  subImportBox.hidden = !deps.openImport;
  const subStatus = el('p', { id: 'subtitle-status', class: 'status', 'aria-live': 'polite' });
  const subtitles = el(
    'details',
    { id: 'subtitles' },
    el('summary', {}, t('subtitlesTitle')),
    subExportBox,
    subExportNone,
    subImportBox,
    subStatus,
  );

  // ---------- Glossary ----------

  const glossaryScopeSel = el('select', { id: 'glossary-scope' });
  const glossaryText = el('textarea', {
    id: 'glossary-text',
    rows: '6',
    spellcheck: 'false',
    'aria-label': t('glossaryTextLabel'),
    placeholder: t('glossaryPlaceholder'),
  });
  const glossaryStatus = el('p', { id: 'glossary-status', class: 'status', 'aria-live': 'polite' });
  const glossaryIssues = el('ul', { id: 'glossary-issues', class: 'issues' });
  const glossarySaveBtn = el('button', { id: 'glossary-save' }, t('glossarySave'));
  const glossaryCheckBtn = el('button', { id: 'glossary-check', title: t('glossaryCheckHint') }, t('glossaryCheck'));
  const glossaryCheckResult = el('p', { id: 'glossary-check-result', class: 'status', 'aria-live': 'polite' });
  const glossarySection = el(
    'details',
    { id: 'glossary' },
    el('summary', {}, t('glossaryTitle')),
    el('label', {}, t('glossaryScope'), glossaryScopeSel),
    glossaryText,
    el('p', { class: 'status' }, t('glossaryHint')),
    glossaryStatus,
    glossaryIssues,
    el('div', { class: 'row' }, glossarySaveBtn),
    el('div', { class: 'row' }, glossaryCheckBtn),
    el('p', { class: 'status' }, t('glossaryCheckHint')),
    glossaryCheckResult,
  );

  // ---------- Settings ----------

  const providerSel = el('select', { id: 'provider' });
  for (const p of PROVIDERS) providerSel.add(option(t(PROVIDER_LABELS[p]), p));
  // One visible caption for two controls (only one shows at a time): each names itself by it, as a <label> holding
  // both would give the hidden one's state to the shown one.
  const modelSel = el('select', { id: 'model-select', 'aria-labelledby': 'model-label' });
  const modelInput = el('input', {
    id: 'model-input',
    type: 'text',
    placeholder: t('settingsModelPlaceholder'),
    'aria-labelledby': 'model-label',
  });
  const baseUrlInput = el('input', { id: 'base-url', type: 'url', placeholder: 'https://api.openai.com/v1' });
  const baseUrlBtn = el('button', { id: 'base-url-save' }, t('settingsBaseUrlSave'));
  const baseUrlStatus = el('p', { id: 'base-url-status', class: 'status' });
  const baseUrlRow = el(
    'div',
    { id: 'base-url-row' },
    el('label', {}, t('settingsBaseUrl'), el('div', { class: 'row' }, baseUrlInput, baseUrlBtn)),
    baseUrlStatus,
  );
  const keyInput = el('input', {
    id: 'key',
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const keySaveBtn = el('button', { id: 'key-save' }, t('keySave'));
  const keyTestBtn = el('button', { id: 'key-test' }, t('keyTest'));
  const keyClearBtn = el('button', { id: 'key-clear' }, t('keyClear'));
  const keyStatus = el('p', { id: 'key-status', class: 'status', 'aria-live': 'polite' });
  const welcomeBtn = el('button', { id: 'open-welcome' }, t('welcomeOpen'));
  welcomeBtn.hidden = !deps.openWelcome;
  const rateSel = el('select', { id: 'scan-rate' });
  rateSel.add(option(t('scanRate4'), '4'));
  rateSel.add(option(t('scanRate8'), '8'));
  const batchInput = el('input', {
    id: 'batch-size',
    type: 'number',
    min: String(BATCH_SIZE_MIN),
    max: String(BATCH_SIZE_MAX),
    step: '10',
    placeholder: String(DEFAULT_BATCH_SIZE),
  });
  const castInput = el('input', { id: 'cast', type: 'checkbox' });
  // What OCR runs on (advanced): automatic (WebGPU when it works) or CPU only, and a WebGPU failure this machine
  // remembers (lib/ocr-backend.ts), with a way to try WebGPU again.
  const ocrBackendSel = el('select', { id: 'ocr-backend' });
  ocrBackendSel.add(option(t('settingsOcrBackendAuto'), 'auto'));
  ocrBackendSel.add(option(t('settingsOcrBackendWasm'), 'wasm'));
  const ocrGpuStatus = el('p', { id: 'ocr-gpu-status', class: 'status' });
  const ocrGpuRetryBtn = el('button', { id: 'ocr-gpu-retry' }, t('settingsOcrGpuRetry'));
  const ocrGpuBox = el('div', { id: 'ocr-gpu-box' }, ocrGpuStatus, el('div', { class: 'row' }, ocrGpuRetryBtn));
  ocrGpuBox.hidden = true;
  const cloudOcrInput = el('input', { id: 'cloud-ocr', type: 'checkbox' });
  const cloudOcrStatus = el('p', { id: 'cloud-ocr-status', class: 'status', 'aria-live': 'polite' });
  const cloudOcrBox = el(
    'div',
    { id: 'cloud-ocr-box' },
    el('label', { class: 'check' }, cloudOcrInput, t('settingsCloudOcr')),
    el('p', { class: 'status' }, t('settingsCloudOcrHint')),
    el(
      'p',
      { class: 'status' },
      t('settingsCloudOcrPrivacy'),
      ' ',
      el('a', { href: GEMINI_TERMS_URL, target: '_blank', rel: 'noopener' }, t('settingsCloudOcrTerms')),
    ),
    cloudOcrStatus,
  );
  cloudOcrBox.hidden = !deps.cloudOcr;
  if (deps.cloudOcr) {
    const cloud = deps.cloudOcr;
    void cloud.get().then((on) => (cloudOcrInput.checked = on));
    cloudOcrInput.addEventListener('change', async () => {
      if (!cloudOcrInput.checked) {
        cloudOcrStatus.textContent = '';
        return void (await cloud.set(false));
      }
      // Turned on only once the model has read the check image: a text-only model would read nothing in a scan.
      cloudOcrInput.disabled = true;
      cloudOcrStatus.textContent = t('settingsCloudOcrChecking');
      const r = await cloud.check();
      cloudOcrInput.disabled = false;
      if (r.ok) {
        await cloud.set(true);
        cloudOcrStatus.textContent = t('settingsCloudOcrOk', r.read);
      } else {
        cloudOcrInput.checked = false;
        cloudOcrStatus.textContent = t('settingsCloudOcrFailed', r.why);
      }
    });
  }
  const duckInput = el('input', { id: 'dub-duck', type: 'number', min: '0', max: '1', step: '0.05' });
  const dubRateInput = el('input', {
    id: 'dub-rate',
    type: 'number',
    min: String(MIN_BASE_RATE),
    max: String(MAX_BASE_RATE),
    step: '0.05',
    placeholder: String(DEFAULT_BASE_RATE),
  });
  // Dubbing voice (C-06): the browser's Vietnamese voices, '' for the default.
  const dubVoiceSel = el('select', { id: 'dub-voice' });
  const dubVoiceTestBtn = el('button', { id: 'dub-voice-test' }, t('settingsDubVoiceTest'));
  const dubVoiceStatus = el('p', { id: 'dub-voice-status', class: 'status', 'aria-live': 'polite' });
  const dubVoiceBox = el(
    'div',
    { id: 'dub-voice-box' },
    el('label', {}, t('settingsDubVoice'), el('div', { class: 'row' }, dubVoiceSel, dubVoiceTestBtn)),
    dubVoiceStatus,
    el('p', { class: 'status' }, t('settingsDubVoiceHint')),
  );
  // EXPERIMENT: Speechify key for the "Speechify ..." voices (lib/speechify.ts).
  const speechifyKeyInput = el('input', {
    id: 'speechify-key',
    type: 'password',
    autocomplete: 'off',
    placeholder: 'sk_...',
  });
  const speechifyKeySave = el('button', { id: 'speechify-key-save' }, t('settingsSpeechifyKeySave'));
  const speechifyKeyStatus = el('p', { id: 'speechify-key-status', class: 'status', 'aria-live': 'polite' });
  if (deps.speechifyKey) {
    dubVoiceBox.append(
      el('label', {}, t('settingsSpeechifyKey'), el('div', { class: 'row' }, speechifyKeyInput, speechifyKeySave)),
      speechifyKeyStatus,
      el('p', { class: 'status' }, t('settingsSpeechifyPrivacy')),
    );
    void deps.speechifyKey.get().then((k) => {
      speechifyKeyStatus.textContent = t(k ? 'settingsSpeechifyKeySet' : 'settingsSpeechifyKeyNone');
    });
    speechifyKeySave.addEventListener('click', async () => {
      await deps.speechifyKey!.set(speechifyKeyInput.value.trim());
      speechifyKeyInput.value = '';
      const k = await deps.speechifyKey!.get();
      speechifyKeyStatus.textContent = t(k ? 'settingsSpeechifyKeySet' : 'settingsSpeechifyKeyNone');
    });
  }
  dubVoiceBox.hidden = !deps.speech;
  const repickBtn = el('button', { id: 'repick' }, t('actionRepickRegion'));
  const shortcutHint = el('p', { id: 'shortcut', class: 'status' });
  const regionStatus = el('p', { id: 'region-status', class: 'status' });
  // Keyboard shortcuts (lib/commands.ts): Chrome owns the keys, the user changes them on its shortcuts page.
  const shortcutsList = el('ul', { id: 'shortcuts', class: 'episodes' });
  const shortcutsUnset = el('p', { id: 'shortcuts-unset', class: 'status', hidden: '' }, t('shortcutUnsetHint'));
  const shortcutsOpenBtn = el('button', { id: 'shortcuts-open' }, t('shortcutsOpen'));
  shortcutsOpenBtn.hidden = !deps.openShortcuts;
  const shortcutsBox = el(
    'div',
    { id: 'shortcuts-box' },
    el('h2', {}, t('shortcutsTitle')),
    shortcutsList,
    shortcutsUnset,
    el('p', { class: 'status' }, t('shortcutsHint')),
    el('div', { class: 'row' }, shortcutsOpenBtn),
  );
  shortcutsBox.hidden = true;
  const episodesList = el('ul', { id: 'episodes', class: 'episodes' });
  const episodesStatus = el('p', { id: 'episodes-status', class: 'status', 'aria-live': 'polite' });
  const autoshowList = el('ul', { id: 'autoshow-sites', class: 'episodes' });

  const settings = el(
    'details',
    { id: 'settings' },
    el('summary', {}, t('settingsTitle')),
    el('p', { id: 'settings-note', class: 'status' }, t('settingsSavedNote')),
    el('label', {}, t('settingsProvider'), providerSel),
    el('div', { class: 'field' }, el('span', { id: 'model-label' }, t('settingsModel')), modelSel, modelInput),
    baseUrlRow,
    el('label', {}, t('settingsKey'), keyInput),
    el('div', { class: 'row' }, keySaveBtn, keyTestBtn, keyClearBtn),
    keyStatus,
    el('div', { class: 'row' }, welcomeBtn),
    el('label', {}, t('settingsScanRate'), rateSel),
    el('label', {}, t('settingsBatchSize'), batchInput),
    el('p', { class: 'status' }, t('settingsBatchSizeHint', String(DEFAULT_BATCH_SIZE))),
    el('label', { class: 'check' }, castInput, t('settingsCast')),
    el('p', { class: 'status' }, t('settingsCastHint')),
    el('label', {}, t('settingsOcrBackend'), ocrBackendSel),
    el('p', { class: 'status' }, t('settingsOcrBackendHint')),
    ocrGpuBox,
    cloudOcrBox,
    el('label', {}, t('settingsDuck'), duckInput),
    el('p', { class: 'status' }, t('settingsDuckHint')),
    dubVoiceBox,
    el('label', {}, t('settingsDubRate'), dubRateInput),
    el('p', { class: 'status' }, t('settingsDubRateHint')),
    el('div', { class: 'field' }, el('span', {}, t('settingsRegion')), repickBtn, shortcutHint, regionStatus),
    shortcutsBox,
    el('h2', {}, t('episodesTitle')),
    episodesList,
    episodesStatus,
    el('h2', {}, t('autoshowSitesTitle')),
    autoshowList,
  );

  // ---------- Diagnostics ----------

  const diagText = el('pre', { id: 'diag-text' });
  const diagCopyBtn = el('button', { id: 'diag-copy' }, t('diagCopy'));
  const benchBtn = el('button', { id: 'open-bench' }, t('diagOpenBench'));
  const cropSaveBtn = el('button', { id: 'diag-save-crop' }, t('diagSaveCrop'));
  cropSaveBtn.hidden = !deps.cropImage;
  const diagStatus = el('p', { id: 'diag-status', class: 'status' });
  // Control scan (B-01): a 1x scan with fixed snaps, saved apart, to count the lines a normal scan misses.
  const controlStatus = el('p', { id: 'control-status', class: 'status' });
  const controlSecondsInput = el('input', {
    id: 'control-seconds',
    type: 'number',
    min: String(CONTROL_MIN_SECONDS),
    max: String(CONTROL_MAX_SECONDS),
    step: '10',
    value: String(CONTROL_DEFAULT_SECONDS),
  });
  const controlStartBtn = el('button', { id: 'control-start' }, t('controlStart'));
  const controlCompareBtn = el('button', { id: 'control-compare' }, t('controlCompare'));
  const controlCopyBtn = el('button', { id: 'control-copy', hidden: '' }, t('controlCopy'));
  const controlResult = el('pre', { id: 'control-result', hidden: '' });
  const controlBox = el(
    'div',
    { id: 'control' },
    el('h2', {}, t('controlTitle')),
    el('p', { class: 'status' }, t('controlHint')),
    el('label', {}, t('controlSeconds'), controlSecondsInput),
    el('div', { class: 'row' }, controlStartBtn, controlCompareBtn),
    controlStatus,
    controlResult,
    controlCopyBtn,
  );
  controlBox.hidden = !deps.controlScans;
  const diag = el(
    'details',
    { id: 'diag' },
    el('summary', {}, t('diagTitle')),
    diagText,
    el('div', { class: 'row' }, diagCopyBtn, benchBtn, cropSaveBtn),
    diagStatus,
    controlBox,
  );

  root.replaceChildren(
    el('h1', {}, t('popupTitle')),
    mainBtn,
    progress,
    message,
    notice,
    errorBox,
    redoRow,
    redoHintBox,
    draftBox,
    draftStatus,
    autoshowBtn,
    autoshowStatus,
    rescanAsk,
    dubBox,
    styleBox,
    offsetBox,
    subtitles,
    glossarySection,
    settings,
    diag,
  );

  // ---------- State ----------

  const tab = await deps.activeTab();
  let tabKey: string | undefined;
  try {
    tabKey = tab?.url ? episodeKey(tab.url) : undefined;
  } catch {
    tabKey = undefined;
  }
  let saved: SavedState = 'none';
  /** Lines of the tab's episode still without a translation. */
  let untranslated = 0;
  /** Whether the saved key belongs to another server than the one the settings point at (rule 1). */
  let keyOtherServer = false;
  /** What is known now about the causes of the last run's error (region, key), so a fixed one is no longer shown. */
  const fixes: PopupContext = {};
  /** What is saved for the tab's video, for the subtitle file section. */
  let tabEpisode: Episode | undefined;
  let lastState: JobState | undefined;
  let view: PopupView = popupView(undefined, tab);
  let errorActionKind: ErrorAction | undefined;
  /** The tab's https origin, where auto-show can be offered. */
  const tabOrigin = autoshowOrigin(tab?.url);
  let autoshowOrigins: string[] = [];

  /** Re-reads what is saved for the tab's video. A run that ends changes it, so this follows every broadcast. */
  async function refreshSaved(): Promise<void> {
    const episode = tabKey ? await store.getEpisode(tabKey).catch(() => undefined) : undefined;
    saved = savedState(episode);
    untranslated = untranslatedCount(episode);
    tabEpisode = episode;
  }

  /** Stored diagnostic lines, read once on open. */
  let diagLine: string | undefined;

  /** Diagnostics: the job's error detail (code and message) first, then the stored lines. */
  function diagFull(): string | undefined {
    const lines = [jobErrorDiag(lastState), diagLine].filter((l): l is string => !!l);
    return lines.length ? lines.join('\n') : undefined;
  }

  function renderDiag(): void {
    const text = diagFull();
    diagText.textContent = text || t('diagEmpty');
    diagCopyBtn.disabled = !text;
  }

  function render(state: JobState | undefined): void {
    lastState = state;
    // A run that starts uses the key saved then: a `bad-key` error it raises is about that key.
    if (state?.phase === 'scanning' || state?.phase === 'translating') fixes.keyChanged = false;
    renderDiag();
    view = popupView(state, tab, saved, isImported(tabEpisode), untranslated, draftProgress(tabEpisode), fixes);
    renderSubtitles();
    renderOffset();
    redoRow.hidden = !view.redo.length;
    redoHintBox.hidden = !view.redo.length;
    for (const [kind, btn] of Object.entries(redoBtns)) btn.hidden = !view.redo.includes(kind as RedoAction);
    for (const [kind, p] of Object.entries(redoHints)) p.hidden = !view.redo.includes(kind as RedoAction);
    if (!view.redo.includes('rescan')) rescanAsk.hidden = true;
    // Only once the job state is known: until its reply lands a run may be writing the draft, and a discard then would
    // be undone by its next batch. The view itself has no draft while a run is active.
    draftBox.hidden = !view.draft || !state;
    if (view.draft && state)
      draftText.textContent = t('draftPending', String(view.draft.done), String(view.draft.total));
    else draftAsk.hidden = true;
    mainBtn.textContent = t(view.button.label);
    mainBtn.disabled = !view.button.enabled;
    if (view.progress) {
      progress.hidden = false;
      progress.value = view.progress.value;
    } else progress.hidden = true;
    message.textContent = view.message ? t(view.message.key, ...view.message.subs) : '';
    if (state?.phase === 'scanning' || state?.phase === 'translating') message.textContent += ' ' + t('busyHint');
    notice.hidden = !view.notice;
    notice.textContent = view.notice ? t(view.notice) : '';
    // Offered once the tab's video has a translation to show, on a site where auto-show is not on yet.
    const shownKeys: MessageKey[] = ['phaseReady', 'phaseReadyIncomplete', 'phaseReadyIncompleteNoCount'];
    const ready =
      saved === 'translated' || (state?.phase === 'ready' && !!view.message && shownKeys.includes(view.message.key));
    autoshowBtn.hidden = !tabOrigin || !ready || autoshowOrigins.includes(tabOrigin);
    if (tabOrigin) autoshowBtn.title = t('autoshowOfferHint', new URL(tabOrigin).host);
    errorBox.hidden = !view.error;
    // No key reached the run because the saved one belongs to another server: say that, not "no key".
    const errorKey = view.error?.key === 'errorNoKey' && keyOtherServer ? 'errorKeyOtherServer' : view.error?.key;
    errorText.textContent = errorKey ? t(errorKey) : '';
    if (view.error?.hint) errorText.textContent += ' ' + t(view.error.hint);
    if (view.error?.untranslated) errorText.textContent += ' ' + t('errorLinesLeft', String(view.error.untranslated));
    errorActionKind = view.error?.action;
    errorBtn.hidden = !errorActionKind;
    // A control scan shares the job (one run at a time): it cannot start while a run is active.
    controlStartBtn.disabled = !tab || view.button.action === 'stop';
    errorBtn.textContent =
      errorActionKind === 'pick-region'
        ? t('actionPickRegion')
        : errorActionKind === 'open-settings'
          ? t('actionOpenSettings')
          : '';
  }

  function applyReply(reply: Reply<JobState> | undefined): void {
    if (reply?.ok) render(reply.data);
    else render({ phase: 'error', progress: 0, tabId: tab?.id, error: { code: 'internal', message: '' } });
  }

  function start(mode: StartMode): void {
    if (!tab) return;
    // Sent straight from the click, with nothing awaited first: tabCapture needs the click's activeTab grant.
    const req: JobRequest = { to: 'bg', type: 'job-start', tabId: tab.id, url: tab.url };
    if (mode !== 'auto') req.mode = mode;
    void deps.sendJob(req).then(applyReply, () => applyReply(undefined));
  }

  mainBtn.addEventListener('click', () => {
    const action = view.button.action;
    if (action === 'start') start('auto');
    else if (action === 'stop') {
      void deps.sendJob({ to: 'bg', type: 'job-stop' }).then(applyReply, () => applyReply(undefined));
    }
  });

  async function pick(): Promise<void> {
    regionStatus.textContent = '';
    if (!tab) return void (regionStatus.textContent = t('regionUnavailable'));
    const result = await deps.pickRegion(tab.id);
    if (result.ok) {
      regionStatus.textContent = t('regionSaved');
      fixes.hasRegion = true;
      render(lastState);
    } else if (result.reason === 'busy') regionStatus.textContent = t('regionBusy');
    else if (result.reason === 'unavailable' || result.reason === 'bad-message')
      regionStatus.textContent = t('regionUnavailable');
    // cancelled, no-video, save-failed: the page itself told the user.
  }

  redoBtns.retranslate.addEventListener('click', () => start('retranslate'));
  redoBtns.rescan.addEventListener('click', () => {
    // Nothing awaited before `start`: the scan needs this click's tab capture grant.
    const warning = rescanWarning(tabEpisode);
    if (!warning) return start('rescan');
    rescanWarnText.textContent = t(warning.key, ...warning.subs);
    rescanAsk.hidden = false;
  });
  // The confirming click is itself a user gesture, so the scan still gets its tab capture grant.
  rescanConfirmBtn.addEventListener('click', () => {
    rescanAsk.hidden = true;
    start('rescan');
  });
  rescanCancelBtn.addEventListener('click', () => (rescanAsk.hidden = true));

  // ---------- Unfinished retranslation ----------

  draftShowBtn.addEventListener('click', () => {
    if (!tab || !deps.showSaved) return;
    draftStatus.textContent = '';
    // Sent straight from the click: the service worker injects the overlay with the activeTab grant.
    const said: Record<OverlayShowSavedReply['result'], MessageKey> = {
      shown: 'draftShowOldShown',
      'no-video': 'draftShowOldNoVideo',
      'no-episode': 'draftShowOldNoEpisode',
      unavailable: 'draftShowOldFailed',
    };
    void deps.showSaved(tab.id).then(
      (result) => void (draftStatus.textContent = t(said[result] ?? 'draftShowOldFailed')),
      () => void (draftStatus.textContent = t('draftShowOldFailed')),
    );
  });
  draftDiscardBtn.addEventListener('click', () => {
    if (!view.draft) return;
    draftStatus.textContent = '';
    draftAskText.textContent = t('draftDiscardWarning', String(view.draft.done), String(view.draft.total));
    draftAsk.hidden = false;
  });
  draftCancelBtn.addEventListener('click', () => (draftAsk.hidden = true));
  draftConfirmBtn.addEventListener('click', async () => {
    draftAsk.hidden = true;
    // A run writes the draft as it goes: never drop it under one. The view has no draft while a run is active, and the
    // box shows only once the job state is known.
    if (!tabKey || !view.draft || !lastState) return;
    // Applied by the service worker in its episode queue, on what is stored then: a line edited on the overlay
    // meanwhile is kept, and a run that started since is never undercut (it refuses with `busy`).
    const reply = await deps
      .writeEpisode({ to: 'bg', type: 'episode-discard-draft', key: tabKey })
      .catch(() => undefined);
    if (!reply?.ok) return void (draftStatus.textContent = t('draftDiscardFailed'));
    draftStatus.textContent = t('draftDiscarded');
    await refreshSaved();
    render(lastState);
    await renderEpisodes();
  });

  // The popup closes as soon as the user clicks the page, so the pick usually outlives it; that is fine.
  repickBtn.addEventListener('click', () => void pick());
  errorBtn.addEventListener('click', () => {
    if (errorActionKind === 'pick-region') {
      settings.open = true;
      void pick();
    } else if (errorActionKind === 'open-settings') {
      settings.open = true;
      keyInput.focus();
    }
  });

  // ---------- Subtitle file behaviour ----------

  function renderSubtitles(): void {
    const sv = subtitleView(tabEpisode, !!tabKey && !!tab?.url, view.button.action === 'stop');
    subExportBox.hidden = !sv.exportContents.length;
    subExportNone.hidden = !!sv.exportContents.length;
    const chosen = subContentSel.value as SubtitleContent;
    const before = [...subContentSel.options].map((o) => o.value).join();
    if (before !== sv.exportContents.join()) {
      subContentSel.replaceChildren(...sv.exportContents.map((c) => option(t(contentLabel(c)), c)));
      subContentSel.value = sv.exportContents.includes(chosen) ? chosen : (sv.defaultContent ?? '');
    }
    subImportBtn.disabled = !sv.canImport;
  }

  subExportBtn.addEventListener('click', () => {
    if (!tabEpisode) return;
    const format = subFormatSel.value as SubtitleFormat;
    const content = subContentSel.value as SubtitleContent;
    const offsetMs = episodeOffsetMs(tabEpisode);
    const count = exportableCount(tabEpisode.cues, content, offsetMs);
    if (!count) return void (subStatus.textContent = t('subtitleExportEmpty'));
    const text = serializeCues(tabEpisode.cues, { format, content, offsetMs });
    const name = subtitleFileName({ title: tab?.title, url: tab?.url, format, content, date: new Date() });
    const blob = new Blob([text], { type: `${SUBTITLE_MIME[format]};charset=utf-8` });
    if (deps.saveFile) deps.saveFile(name, blob);
    else downloadBlob(doc, name, blob);
    subStatus.textContent = t('subtitleExported', name, String(count));
  });

  // The page asks before replacing what is saved, and checks again that no run is active when the file is picked.
  subImportBtn.addEventListener('click', () => {
    if (!tab?.url || !tabKey) return;
    subStatus.textContent = '';
    deps.openImport?.({ tabId: tab.id, url: tab.url, ...(tab.title ? { title: tab.title } : {}) });
  });

  // ---------- Timing offset behaviour ----------

  /** Shown for a translated episode on the tab, with the stored offset. */
  function renderOffset(): void {
    offsetBox.hidden = !deps.setOffset || !tab || !tabEpisode?.cues.some((c) => c.text);
    const ms = episodeOffsetMs(tabEpisode);
    offsetValue.textContent =
      formatOffset(ms) + (ms > 0 ? ` (${t('offsetLaterState')})` : ms < 0 ? ` (${t('offsetEarlierState')})` : '');
    offsetResetBtn.disabled = !ms;
  }

  /** Changes are sent one at a time, in click order, so quick clicks add up rather than race. */
  let offsetQueue: Promise<void> = Promise.resolve();
  function changeOffset(change: OffsetChange): void {
    if (!tab || !deps.setOffset) return;
    const tabId = tab.id;
    const send = deps.setOffset;
    offsetQueue = offsetQueue.then(async () => {
      const reply = await send(tabId, change).catch((): EpisodeOffsetReply => ({ result: 'unavailable' }));
      if (reply.result === 'ok' && tabEpisode) {
        const { offsetMs: _old, ...rest } = tabEpisode;
        tabEpisode = reply.offsetMs ? { ...rest, offsetMs: reply.offsetMs } : rest;
        offsetStatus.textContent = '';
      } else offsetStatus.textContent = t('offsetFailed');
      renderOffset();
    });
  }
  for (const btn of [...offsetEarlierBtns, ...offsetLaterBtns]) {
    btn.addEventListener('click', () => changeOffset({ deltaMs: Number(btn.dataset.delta) }));
  }
  offsetResetBtn.addEventListener('click', () => changeOffset({ reset: true }));

  // ---------- Glossary behaviour ----------

  /** The tab's site, whose glossary can be edited beside the shared one. */
  const glossaryOrigin = glossarySite(tab?.url);
  if (glossaryOrigin) glossaryScopeSel.add(option(t('glossaryScopeSite', new URL(glossaryOrigin).host), 'site'));
  glossaryScopeSel.add(option(t('glossaryScopeShared'), 'shared'));
  /** Text form of the glossary stored for the chosen scope, to tell whether the box was changed. */
  let glossarySaved = '';
  /** The store's scope argument: the site's origin, or null for the shared glossary. */
  const glossaryScope = () => (glossaryScopeSel.value === 'site' && glossaryOrigin ? glossaryOrigin : null);

  function renderGlossary(): void {
    const v = glossaryEditorView(glossaryText.value, glossarySaved);
    glossaryStatus.textContent = t(v.status.key, ...v.status.subs);
    glossaryIssues.replaceChildren(...v.issues.map((m) => el('li', {}, t(m.key, ...m.subs))));
    glossarySaveBtn.disabled = !v.canSave;
  }

  /** Unsaved text per scope (`site`, `shared`), kept while the other scope is shown so switching loses nothing. */
  const glossaryDrafts = new Map<string, string>();
  /** The scope whose glossary the box shows now. */
  let glossaryShown = glossaryScopeSel.value;

  /** Shows the chosen scope: its unsaved text if it was left with some, else what is stored. */
  async function loadGlossary(): Promise<void> {
    const scope = glossaryScopeSel.value;
    const entries = await store.getGlossary(glossaryScope()).catch(() => []);
    glossarySaved = serializeGlossary(entries);
    glossaryText.value = glossaryDrafts.get(scope) ?? glossarySaved;
    glossaryDrafts.delete(scope);
    glossaryShown = scope;
    renderGlossary();
  }

  glossaryText.addEventListener('input', renderGlossary);
  glossaryScopeSel.addEventListener('change', () => {
    if (glossaryText.value !== glossarySaved) glossaryDrafts.set(glossaryShown, glossaryText.value);
    else glossaryDrafts.delete(glossaryShown);
    void loadGlossary();
  });

  glossarySaveBtn.addEventListener('click', async () => {
    const v = glossaryEditorView(glossaryText.value, glossarySaved);
    if (!v.canSave) return;
    let stored: GlossaryEntry[];
    try {
      stored = await store.putGlossary(glossaryScope(), v.entries);
    } catch (e) {
      glossaryStatus.textContent =
        e instanceof GlossaryLimitError
          ? t('glossaryTooManySites', String(MAX_GLOSSARY_SITES))
          : t('glossarySaveFailed');
      return;
    }
    glossarySaved = serializeGlossary(stored);
    glossaryText.value = glossarySaved;
    renderGlossary();
    glossaryStatus.textContent = stored.length ? t('glossarySaved', String(stored.length)) : t('glossaryCleared');
  });

  // No API call and no write: the saved translation is only compared with the saved glossary.
  glossaryCheckBtn.addEventListener('click', async () => {
    const [episode, entries] = await Promise.all([
      tabKey ? store.getEpisode(tabKey).catch(() => undefined) : undefined,
      (glossaryOrigin ? store.getGlossaryFor(glossaryOrigin) : store.getGlossary(null)).catch(() => []),
    ]);
    const m = glossaryCheckView(episode, entries);
    glossaryCheckResult.textContent = t(m.key, ...m.subs);
  });

  // ---------- Settings behaviour ----------

  let current: Settings = await store.getSettings();

  function presetsFor(provider: Provider) {
    const llm = toLlmProvider(provider);
    return PRESETS.filter((p) => p.provider === llm && p.model);
  }

  /** Host of an origin, for messages. */
  const hostOf = (origin: string | undefined) => (origin && originOf(origin) ? new URL(origin).host : '?');

  const SHORTCUT_NAMES: Record<CommandName, MessageKey> = {
    [COMMANDS.toggleOverlay]: 'shortcutNameToggleOverlay',
    [COMMANDS.toggleDub]: 'shortcutNameToggleDub',
    [COMMANDS.pickRegion]: 'shortcutNamePickRegion',
    [COMMANDS.captionStyle]: 'shortcutNameCaptionStyle',
    [COMMANDS.openPopup]: 'shortcutNameOpenPopup',
  };
  /**
   * The shortcut list: each command and its key, or `shortcutUnset`. A command other than the popup one (which has no
   * suggested key) without a key was cleared, or its key was taken by another extension at install: say where to fix
   * it.
   */
  async function renderShortcuts(): Promise<void> {
    if (!deps.shortcuts) return;
    const all = await deps.shortcuts().catch(() => undefined);
    const rows = all ? shortcutRows(all) : [];
    shortcutsBox.hidden = !rows.length;
    shortcutsList.replaceChildren(
      ...rows.map((row) =>
        el(
          'li',
          { 'data-command': row.name },
          el('span', {}, t(SHORTCUT_NAMES[row.name])),
          el('span', { class: row.keys ? 'keys' : 'keys unset' }, row.keys ?? t('shortcutUnset')),
        ),
      ),
    );
    shortcutsUnset.hidden = !rows.some((row) => !row.keys && row.name !== COMMANDS.openPopup);
  }

  /**
   * Shows whether a key is saved for the server the settings point at. Only that state and origins reach the page,
   * never the key. A key saved for another server is not used (rule 1): say so, so the user fixes the base URL or
   * enters the key again. Returns the state.
   */
  async function renderKeyState(): Promise<KeyState> {
    const state = await store.keyState(current.provider);
    const wasOther = keyOtherServer;
    keyOtherServer = state.status === 'other-server';
    const hadKey = fixes.hasKey;
    fixes.hasKey = state.status === 'ok';
    keyInput.placeholder = t(
      state.status === 'ok'
        ? 'keyPlaceholderSaved'
        : state.status === 'other-server'
          ? 'keyPlaceholderOtherServer'
          : 'keyPlaceholderEmpty',
    );
    keyClearBtn.hidden = state.status === 'none';
    if (keyOtherServer) keyStatus.textContent = t('keyOtherServerHosts', hostOf(state.savedFor), hostOf(state.target));
    if (keyOtherServer !== wasOther || fixes.hasKey !== hadKey) render(lastState);
    return state;
  }

  function renderModel(): void {
    providerSel.value = current.provider;
    const free = current.provider === 'openai-compatible';
    modelSel.hidden = free;
    modelInput.hidden = !free;
    baseUrlRow.hidden = !free;
    if (free) {
      const isOtherPreset = PRESETS.some((p) => p.provider !== 'openai' && p.model === current.model);
      modelInput.value = isOtherPreset ? '' : current.model;
      baseUrlInput.value = current.baseUrl ?? '';
    } else {
      modelSel.replaceChildren();
      const presets = presetsFor(current.provider);
      if (!presets.some((p) => p.model === current.model)) modelSel.add(option(current.model, current.model));
      for (const p of presets) modelSel.add(option(p.label, p.model));
      modelSel.value = current.model;
    }
    rateSel.value = String(current.scanRate);
  }

  providerSel.addEventListener('change', async () => {
    // The store remembers the model and base URL of the provider left and brings back those of the one chosen, so a
    // round trip through another provider keeps the server a key was saved for.
    current = await store.switchProvider(providerSel.value as Provider);
    keyStatus.textContent = '';
    renderModel();
    await renderKeyState();
  });

  modelSel.addEventListener('change', async () => {
    current = await store.putSettings({ model: modelSel.value });
  });

  modelInput.addEventListener('change', async () => {
    const model = modelInput.value.trim();
    if (model) current = await store.putSettings({ model });
  });

  async function saveBaseUrl(): Promise<void> {
    baseUrlStatus.textContent = '';
    const raw = baseUrlInput.value.trim();
    if (!raw) {
      current = await store.putSettings({ baseUrl: undefined });
      keyStatus.textContent = '';
      await renderKeyState();
      return;
    }
    const origin = secureOriginOf(raw);
    if (!origin) return void (baseUrlStatus.textContent = t('baseUrlInvalid'));
    const url = new URL(origin);
    // Ask first, inside the click: the request needs the user gesture. Already granted hosts answer at once.
    const granted = await deps.requestOrigin(`${origin}/*`).catch(() => false);
    current = await store.putSettings({ baseUrl: raw.replace(/\/+$/, '') });
    baseUrlStatus.textContent = granted ? t('baseUrlSaved') : t('baseUrlDenied', url.host);
    keyStatus.textContent = '';
    await renderKeyState();
  }

  baseUrlBtn.addEventListener('click', () => void saveBaseUrl());
  baseUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void saveBaseUrl();
  });

  /** Moves a typed key into the store and empties the field. Returns false if nothing was typed or saving failed. */
  async function saveTypedKey(): Promise<boolean> {
    const typed = keyInput.value;
    keyInput.value = '';
    if (!typed.trim()) return false;
    try {
      // Bound to the server the settings point at now (lib/store.ts).
      await store.putKey(current.provider, typed, resolveBaseUrl(current));
    } catch {
      keyStatus.textContent = t('keySaveFailed');
      return false;
    }
    // A `bad-key` error was about the key before this one.
    fixes.keyChanged = true;
    await renderKeyState();
    render(lastState);
    keyStatus.textContent = t('keySaved');
    return true;
  }

  welcomeBtn.addEventListener('click', () => deps.openWelcome?.());
  shortcutsOpenBtn.addEventListener('click', () => deps.openShortcuts?.());
  keySaveBtn.addEventListener('click', () => void saveTypedKey());
  keyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void saveTypedKey();
  });

  keyClearBtn.addEventListener('click', async () => {
    keyInput.value = '';
    await store.putKey(current.provider, '');
    keyStatus.textContent = t('keyCleared');
    await renderKeyState();
  });

  keyTestBtn.addEventListener('click', async () => {
    if (keyInput.value.trim() && !(await saveTypedKey())) return;
    keyStatus.textContent = t('keyTesting');
    keyTestBtn.disabled = true;
    try {
      // The key only goes to the server it was saved for: a key saved for another one is not sent at all.
      const target = resolveBaseUrl(current);
      const state = await store.keyState(current.provider, target);
      const outcome: KeyTestOutcome =
        state.status === 'other-server'
          ? 'other-server'
          : await deps.testKey(current, await store.getKey(current.provider, target));
      keyStatus.textContent = t(keyTestMessageKey(outcome));
    } finally {
      keyTestBtn.disabled = false;
    }
  });

  rateSel.addEventListener('change', async () => {
    current = await store.putSettings({ scanRate: rateSel.value === '4' ? 4 : 8 });
  });

  // Empty means the default. The store clamps and rounds what is typed; the field shows what was kept.
  batchInput.addEventListener('change', async () => {
    const raw = batchInput.value.trim();
    const kept = await store.putBatchSize(raw ? Number(raw) : undefined);
    batchInput.value = kept === undefined ? '' : String(kept);
  });

  castInput.addEventListener('change', () => void store.putCastEnabled(castInput.checked));
  const renderOcrBackend = async () => {
    const [choice, failure] = await Promise.all([store.getOcrBackend(), store.getGpuFailure()]);
    ocrBackendSel.value = choice;
    ocrGpuBox.hidden = choice !== 'auto' || !failure;
    if (failure)
      ocrGpuStatus.textContent = t(
        'settingsOcrGpuSkipped',
        t(failure.during === 'start' ? 'settingsOcrGpuFailedStart' : 'settingsOcrGpuFailedScan'),
        failure.version || '?',
      );
  };
  ocrBackendSel.addEventListener('change', async () => {
    await store.putOcrBackend(ocrBackendSel.value === 'wasm' ? 'wasm' : 'auto');
    await renderOcrBackend();
  });
  // Picking automatic again: forget the failure, so the next scan tries WebGPU.
  ocrGpuRetryBtn.addEventListener('click', async () => {
    await store.putOcrBackend('auto');
    await renderOcrBackend();
  });

  /** Whether a subtitle region is saved for the tab's site: a `no-region` error is not shown once one is. */
  async function renderRegionState(): Promise<void> {
    if (!tab?.url) return;
    const region = await store.getRegion(tab.url).catch(() => undefined);
    fixes.hasRegion = !!region;
    render(lastState);
  }

  // ---------- Caption style behaviour (C-11) ----------

  const STYLE_TEXT: Record<CaptionStyleModeReply['result'], MessageKey> = {
    on: 'captionStyleOn',
    off: 'captionStyleOff',
    'no-video': 'captionStyleNoVideo',
    unavailable: 'captionStyleUnavailable',
  };
  styleBtn.disabled = !tab;
  styleBtn.addEventListener('click', () => {
    if (!tab || !deps.captionStyle) return;
    void deps.captionStyle(tab.id).then(
      (reply) => void (styleStatus.textContent = t(STYLE_TEXT[reply.result])),
      () => void (styleStatus.textContent = t('captionStyleUnavailable')),
    );
  });

  // ---------- Dubbing behaviour ----------

  function showDub(reply: DubSetReply): void {
    dubInput.checked = reply.on;
    let text = '';
    if (reply.result === 'on') text = t('dubOn', reply.voice ?? '');
    else if (reply.result === 'no-overlay') text = t('dubNoOverlay');
    else if (reply.result === 'no-voice') text = t('dubNoVoice');
    else if (reply.result === 'unavailable') text = t('dubUnavailable');
    if (reply.on && reply.activation === false) text += ' ' + t('dubNeedsClick');
    dubStatus.textContent = text.trim();
  }

  /**
   * Stores a dubbing change through the service worker and resolves with the options as stored. When the worker does
   * not answer, with the options as they are (the field then shows what is really stored).
   */
  async function writeDub(change: DubWrite): Promise<DubOptions> {
    const reply = await deps.writeDub({ to: 'bg', ...change }).catch(() => undefined);
    return reply?.ok ? reply.dub : store.getDubOptions();
  }

  function sendDub(patch: Partial<DubOptions>): void {
    if (!tab) return void (dubStatus.textContent = t('dubUnavailable'));
    // Nothing awaited first: the service worker injects the overlay with the activeTab grant.
    void deps.setDub(tab.id, patch).then(showDub, () => showDub({ on: false, result: 'unavailable' }));
  }

  dubInput.addEventListener('change', () => sendDub({ on: dubInput.checked }));
  dubInput.disabled = !tab;

  duckInput.addEventListener('change', async () => {
    const raw = Number(duckInput.value);
    const duck = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : undefined;
    const kept = duck === undefined ? await store.getDubOptions() : await writeDub({ type: 'dub-options', duck });
    duckInput.value = String(kept.duck);
    // Applies at once where dubbing runs; stored only when it is off.
    if (kept.on && tab) sendDub({ duck: kept.duck });
  });

  // ---------- Dubbing voice (C-06) ----------

  /** The stored options, as last read or written here. */
  let dubOpts: DubOptions | undefined;

  /** The voice that reads with the current choice (the default when none or missing), from the popup's list. */
  const voiceInUse = () => resolveVoice(deps.speech?.getVoices() ?? [], dubOpts?.voice);

  /** The speed shown and edited is that of the voice in use; without a known voice, the fallback speed. */
  function renderDubRate(): void {
    if (dubOpts) dubRateInput.value = String(rateFor(dubOpts, voiceInUse().voice?.name));
  }

  function renderVoices(): void {
    if (!deps.speech || !dubOpts) return;
    const voices = deps.speech.getVoices();
    const vi = vietnameseVoices(voices);
    const fallback = defaultVoice(voices);
    const choice = dubOpts.voice;
    const pick = resolveVoice(voices, choice);
    // Each voice says whether it runs on this device or sends the line read to its vendor (PRIVACY.md).
    const withKind = (label: string, v: DubVoice) => {
      const kind = voiceKind(v);
      return kind ? `${label} · ${t(kind === 'local' ? 'settingsDubVoiceLocal' : 'settingsDubVoiceOnline')}` : label;
    };
    dubVoiceSel.replaceChildren(
      option(
        fallback ? t('settingsDubVoiceDefault', withKind(fallback.name, fallback)) : t('settingsDubVoiceDefaultNone'),
        '',
      ),
      ...vi.map((v) => option(withKind(`${v.name} (${v.lang})`, v), v.name)),
    );
    // A choice this browser does not have stays listed and selected: choosing again is the user's call.
    if (choice && pick.missing) dubVoiceSel.add(option(t('settingsDubVoiceMissingOption', choice), choice));
    dubVoiceSel.value = choice && !pick.missing ? (pick.voice?.name ?? '') : (choice ?? '');
    if (!vi.length) dubVoiceStatus.textContent = t('settingsDubVoiceNone');
    else if (choice && pick.missing && pick.voice)
      dubVoiceStatus.textContent = t('settingsDubVoiceMissing', choice, pick.voice.name);
    else dubVoiceStatus.textContent = '';
    dubVoiceTestBtn.disabled = !vi.length;
    renderDubRate();
  }

  dubVoiceSel.addEventListener('change', async () => {
    // A new choice: the overlay may tell again if this one goes missing.
    dubOpts = await writeDub({ type: 'dub-options', voice: dubVoiceSel.value || null });
    renderVoices();
    // Stored above; an empty patch has the worker send the stored options to the tab where dubbing runs.
    if (dubOpts.on && tab) sendDub({});
  });

  dubVoiceTestBtn.addEventListener('click', () => {
    const v = voiceInUse().voice;
    if (!deps.speech || !v || !dubOpts) return;
    dubVoiceStatus.textContent = '';
    void Promise.resolve(deps.speech.speak(t('dubVoiceSample'), v, rateFor(dubOpts, v.name))).catch((e: Error) => {
      dubVoiceStatus.textContent = t('speechifyError', e.message);
    });
  });

  deps.speech?.onVoicesChanged(() => renderVoices());

  dubRateInput.addEventListener('change', async () => {
    const raw = dubRateInput.value.trim();
    const name = voiceInUse().voice?.name;
    dubOpts =
      raw === '' || !Number.isFinite(Number(raw))
        ? await store.getDubOptions()
        : await writeDub({ type: 'dub-rate', rate: clampBaseRate(Number(raw)), ...(name ? { voice: name } : {}) });
    renderDubRate();
    // Applies from the next line where dubbing runs; stored only when it is off. A per-voice speed is already stored,
    // so the worker just sends the stored options (an empty patch).
    if (dubOpts.on && tab) sendDub(name ? {} : { rate: dubOpts.rate });
  });

  async function renderEpisodes(): Promise<void> {
    const episodes = await store.listEpisodes();
    if (!episodes.length) {
      episodesList.replaceChildren(el('li', { class: 'empty' }, t('episodesEmpty')));
      return;
    }
    episodesList.replaceChildren(
      ...episodes.map((ep) => {
        const date = new Date(ep.scannedAt).toLocaleDateString();
        const count = String(ep.cues.length);
        const meta = ep.translation?.complete ? t('episodeMeta', date, count) : t('episodeMetaPartial', date, count);
        const { name, address } = episodeName(ep);
        const del = el(
          'button',
          { class: 'delete', 'data-key': ep.key, 'aria-label': t('episodeDeleteLabel', name) },
          t('episodeDelete'),
        );
        // Asked inline first, like the draft discard: a delete cannot be undone.
        const yes = el('button', { class: 'delete-confirm', 'data-key': ep.key }, t('episodeDeleteConfirm'));
        const no = el('button', { class: 'delete-cancel' }, t('episodeDeleteCancel'));
        const ask = el(
          'div',
          { class: 'delete-ask error', role: 'alert', hidden: '' },
          el('p', {}, t('episodeDeleteAsk')),
          el('div', { class: 'row' }, yes, no),
        );
        del.addEventListener('click', () => {
          episodesStatus.textContent = '';
          ask.hidden = false;
          del.hidden = true;
        });
        no.addEventListener('click', () => {
          ask.hidden = true;
          del.hidden = false;
          del.focus();
        });
        yes.addEventListener('click', async () => {
          ask.hidden = true;
          del.hidden = false;
          episodesStatus.textContent = '';
          // The service worker deletes, in the queue its batch saves go through, so the next batch cannot write the
          // episode back. It refuses while a run scans or translates this episode: the user stops the run first.
          const reply = await deps
            .writeEpisode({ to: 'bg', type: 'episode-delete', key: ep.key })
            .catch(() => undefined);
          if (!reply?.ok) {
            episodesStatus.textContent = t(reply?.reason === 'busy' ? 'episodeDeleteBusy' : 'episodeDeleteFailed');
            return;
          }
          await renderEpisodes();
          // Always: an episode saved under its legacy key (lib/store.ts `legacyEpisodeKey`) is the tab's too.
          await refreshSaved();
          render(lastState);
        });
        return el(
          'li',
          {},
          el(
            'div',
            { class: 'ep' },
            el('span', { class: 'ep-key', title: ep.url }, name),
            ...(address ? [el('small', { class: 'ep-address' }, address)] : []),
            el('small', {}, meta),
          ),
          del,
          ask,
        );
      }),
    );
  }

  // ---------- Auto-show behaviour ----------

  async function renderAutoshow(): Promise<void> {
    autoshowOrigins = await deps.autoshow.list().catch(() => []);
    if (!autoshowOrigins.length) {
      autoshowList.replaceChildren(el('li', { class: 'empty' }, t('autoshowSitesEmpty')));
    } else {
      autoshowList.replaceChildren(
        ...autoshowOrigins.map((origin) => {
          const host = new URL(origin).host;
          const del = el(
            'button',
            { class: 'delete', 'data-origin': origin, 'aria-label': t('autoshowRemoveLabel', host) },
            t('autoshowRemove'),
          );
          del.addEventListener('click', async () => {
            await deps.autoshow.revoke(origin).catch(() => {});
            if (origin === tabOrigin) autoshowStatus.textContent = '';
            await renderAutoshow();
          });
          return el('li', {}, el('span', { class: 'ep-key', title: origin }, host), del);
        }),
      );
    }
    render(lastState);
  }

  autoshowBtn.addEventListener('click', () => {
    if (!tabOrigin) return;
    // Nothing awaited before the call: the permission prompt needs the click.
    void deps.autoshow
      .grant(tabOrigin)
      .then(
        (on) => t(on ? 'autoshowOn' : 'autoshowDenied', new URL(tabOrigin).host),
        () => t('autoshowFailed'),
      )
      .then(async (text) => {
        autoshowStatus.textContent = text;
        await renderAutoshow();
      });
  });

  // ---------- Diagnostics behaviour ----------

  diagCopyBtn.addEventListener('click', async () => {
    diagLine = await deps.readDiag();
    const line = diagFull();
    if (!line) return;
    await deps.copyText(line);
    diagStatus.textContent = t('diagCopied');
  });
  benchBtn.addEventListener('click', () => deps.openBench());

  cropSaveBtn.addEventListener('click', async () => {
    const image = await deps.cropImage?.read().catch(() => undefined);
    if (!image) return void (diagStatus.textContent = t('diagCropNone'));
    deps.cropImage!.save(image);
    diagStatus.textContent = t('diagCropSaved', `${image.width}x${image.height}`);
  });

  async function renderControl(): Promise<void> {
    const scan = tabKey ? await deps.controlScans?.get(tabKey).catch(() => undefined) : undefined;
    controlStatus.textContent = scan
      ? t(
          'controlSaved',
          String(scan.cues.length),
          formatVideoTime(scan.videoStart),
          formatVideoTime(scan.videoEnd),
          new Date(scan.scannedAt).toLocaleString(),
        )
      : t('controlNone');
    controlCompareBtn.disabled = !scan;
  }

  controlStartBtn.addEventListener('click', () => {
    if (!tab) return void (controlStatus.textContent = t('controlNoTab'));
    // Sent straight from the click, like the main button: tabCapture needs the click's activeTab grant.
    const req: JobRequest = {
      to: 'bg',
      type: 'job-start',
      tabId: tab.id,
      url: tab.url,
      mode: 'control',
      controlSeconds: controlSeconds(controlSecondsInput.value),
    };
    void deps.sendJob(req).then(applyReply, () => applyReply(undefined));
  });

  controlCompareBtn.addEventListener('click', async () => {
    const [scan, episode] = tabKey
      ? await Promise.all([deps.controlScans?.get(tabKey), store.getEpisode(tabKey)])
      : [undefined, undefined];
    controlResult.hidden = false;
    controlCopyBtn.hidden = true;
    if (!scan) return void (controlResult.textContent = t('controlNone'));
    if (!episode?.cues.length) return void (controlResult.textContent = t('controlNoEpisode'));
    controlResult.textContent = formatControlReport(controlReport(scan, episode), t);
    controlCopyBtn.hidden = false;
  });

  controlCopyBtn.addEventListener('click', async () => {
    await deps.copyText(controlResult.textContent ?? '');
    controlStatus.textContent = t('diagCopied');
  });

  // ---------- First paint ----------

  deps.onJobState((state) => {
    render(state);
    // A run that just ended may have saved something new for this video.
    if (state.phase !== 'scanning' && state.phase !== 'translating') {
      void refreshSaved().then(() => lastState === state && render(state));
      if (deps.controlScans) void renderControl();
    }
  });
  await refreshSaved();
  render(undefined);
  renderModel();
  const [reply, storedDiag, keys, dubKeys, styleKeys] = await Promise.all([
    deps.sendJob({ to: 'bg', type: 'job-get' }).catch(() => undefined),
    deps.readDiag(),
    deps.shortcut('pick-region').catch(() => undefined),
    deps.shortcut('toggle-dub').catch(() => undefined),
    deps.captionStyle ? deps.shortcut('caption-style').catch(() => undefined) : undefined,
    renderKeyState(),
    renderRegionState(),
    renderShortcuts(),
    renderEpisodes(),
    renderAutoshow(),
    store.getBatchSize().then((n) => void (batchInput.value = n === undefined ? '' : String(n))),
    store.getCastEnabled().then((on) => void (castInput.checked = on)),
    loadGlossary(),
    renderOcrBackend(),
    store.getDubOptions().then((d) => {
      dubOpts = d;
      dubInput.checked = d.on;
      duckInput.value = String(d.duck);
      renderDubRate();
      renderVoices();
    }),
    deps.controlScans ? renderControl() : undefined,
  ]);
  diagLine = storedDiag;
  if (reply?.ok) render(reply.data);
  renderDiag();
  shortcutHint.textContent = keys ? t('regionShortcut', keys) : '';
  dubShortcut.textContent = dubKeys ? t('dubShortcut', dubKeys) : '';
  styleShortcut.textContent = styleKeys ? t('captionStyleShortcut', styleKeys) : '';
}
