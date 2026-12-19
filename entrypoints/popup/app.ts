// The popup (A-08): one main button driven by JobState, settings and diagnostics in collapsible sections.
//
// Settings live in the popup rather than a separate options page: they share the popup's store and active tab, an
// error such as `no-key` can open them in place, and there is one entrypoint less to wire and test.
//
// Every browser API comes in through PopupDeps, so tests mount the popup in happy-dom with fakes. The API key is
// written to the store and never read back into the page: the key field is always emptied after a save, and the
// popup only ever learns whether a key exists.

import { autoshowOrigin, type Autoshow } from '../../lib/autoshow';
import { editedCount } from '../../lib/cue-edit';
import { clampBaseRate, DEFAULT_BASE_RATE, MAX_BASE_RATE, MIN_BASE_RATE } from '../../lib/dub';
import { defaultVoice, rateFor, resolveVoice, vietnameseVoices, type DubVoice } from '../../lib/dub-voice';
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
import { t, type MessageKey } from '../../lib/i18n';
import type { JobRequest, StartMode } from '../../lib/job-protocol';
import { keyTestMessageKey, type KeyTestOutcome } from '../../lib/key-test';
import { PRESETS } from '../../lib/llm';
import type { CropImage } from '../../lib/scan-diag';
import type { Reply } from '../../lib/messages';
import type { CaptionStyleModeReply, DubOptions, DubSetReply } from '../../lib/overlay-protocol';
import {
  jobErrorDiag,
  popupView,
  savedState,
  type ActiveTab,
  type ErrorAction,
  type PopupView,
  type RedoAction,
  type SavedState,
} from '../../lib/popup-view';
import type { RegionPickResult } from '../../lib/region-protocol';
import { BATCH_SIZE_MAX, BATCH_SIZE_MIN, episodeKey, PROVIDERS, type Provider, type Store } from '../../lib/store';
import { DEFAULT_BATCH_SIZE, toLlmProvider } from '../../lib/translate';
import type { JobState, Settings } from '../../lib/types';

export interface PopupDeps {
  store: Store;
  /** The tab the popup was opened on, or undefined when there is none. */
  activeTab(): Promise<ActiveTab | undefined>;
  sendJob(req: JobRequest): Promise<Reply<JobState>>;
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
  /** Reads `text` with `voice` (the browser's default when undefined) at `rate`, stopping anything read before. */
  speak(text: string, voice: DubVoice | undefined, rate: number): void;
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
  const progress = el('progress', { id: 'progress', max: '1', value: '0', hidden: '' });
  const message = el('p', { id: 'message', class: 'message' });
  const errorText = el('p', { id: 'error-text' });
  const errorBtn = el('button', { id: 'error-action' });
  const errorBox = el('div', { id: 'error', class: 'error', role: 'alert', hidden: '' }, errorText, errorBtn);
  const redoBtns: Record<RedoAction, HTMLButtonElement> = {
    retranslate: el('button', { id: 'retranslate', title: t('actionRetranslateHint') }, t('actionRetranslate')),
    rescan: el('button', { id: 'rescan', title: t('actionRescanHint') }, t('actionRescan')),
  };
  const redoRow = el('div', { id: 'redo', class: 'row', hidden: '' }, redoBtns.retranslate, redoBtns.rescan);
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
  styleBox.hidden = !deps.captionStyle;
  const autoshowStatus = el('p', { id: 'autoshow-status', class: 'status', 'aria-live': 'polite' });
  // Asked before a rescan drops lines the user edited on the overlay (B-06).
  const rescanWarnText = el('p', { id: 'rescan-warning' });
  const rescanConfirmBtn = el('button', { id: 'rescan-confirm' }, t('rescanConfirm'));
  const rescanCancelBtn = el('button', { id: 'rescan-cancel' }, t('rescanCancel'));
  const rescanAsk = el(
    'div',
    { id: 'rescan-ask', class: 'error', role: 'alert', hidden: '' },
    rescanWarnText,
    el('div', { class: 'row' }, rescanConfirmBtn, rescanCancelBtn),
  );

  // ---------- Settings ----------

  const providerSel = el('select', { id: 'provider' });
  for (const p of PROVIDERS) providerSel.add(option(t(PROVIDER_LABELS[p]), p));
  const modelSel = el('select', { id: 'model-select' });
  const modelInput = el('input', { id: 'model-input', type: 'text', placeholder: t('settingsModelPlaceholder') });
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
  dubVoiceBox.hidden = !deps.speech;
  const repickBtn = el('button', { id: 'repick' }, t('actionRepickRegion'));
  const shortcutHint = el('p', { id: 'shortcut', class: 'status' });
  const regionStatus = el('p', { id: 'region-status', class: 'status' });
  const episodesList = el('ul', { id: 'episodes', class: 'episodes' });
  const autoshowList = el('ul', { id: 'autoshow-sites', class: 'episodes' });

  const settings = el(
    'details',
    { id: 'settings' },
    el('summary', {}, t('settingsTitle')),
    el('label', {}, t('settingsProvider'), providerSel),
    el('label', {}, t('settingsModel'), modelSel, modelInput),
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
    el('label', {}, t('settingsDuck'), duckInput),
    el('p', { class: 'status' }, t('settingsDuckHint')),
    dubVoiceBox,
    el('label', {}, t('settingsDubRate'), dubRateInput),
    el('p', { class: 'status' }, t('settingsDubRateHint')),
    el('div', { class: 'field' }, el('span', {}, t('settingsRegion')), repickBtn, shortcutHint, regionStatus),
    el('h2', {}, t('episodesTitle')),
    episodesList,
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
    errorBox,
    redoRow,
    autoshowBtn,
    autoshowStatus,
    rescanAsk,
    dubBox,
    styleBox,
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
  /** Lines of the tab's episode the user edited by hand. */
  let edited = 0;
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
    edited = editedCount(episode?.cues);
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
    renderDiag();
    view = popupView(state, tab, saved);
    redoRow.hidden = !view.redo.length;
    for (const [kind, btn] of Object.entries(redoBtns)) btn.hidden = !view.redo.includes(kind as RedoAction);
    if (!view.redo.includes('rescan')) rescanAsk.hidden = true;
    mainBtn.textContent = t(view.button.label);
    mainBtn.disabled = !view.button.enabled;
    if (view.progress) {
      progress.hidden = false;
      progress.value = view.progress.value;
    } else progress.hidden = true;
    message.textContent = view.message ? t(view.message.key, ...view.message.subs) : '';
    if (state?.phase === 'scanning' || state?.phase === 'translating') message.textContent += ' ' + t('busyHint');
    // Offered once the tab's video has a translation to show, on a site where auto-show is not on yet.
    const ready = saved === 'translated' || (state?.phase === 'ready' && view.message?.key === 'phaseReady');
    autoshowBtn.hidden = !tabOrigin || !ready || autoshowOrigins.includes(tabOrigin);
    if (tabOrigin) autoshowBtn.title = t('autoshowOfferHint', new URL(tabOrigin).host);
    errorBox.hidden = !view.error;
    errorText.textContent = view.error ? t(view.error.key) : '';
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
    if (result.ok) regionStatus.textContent = t('regionSaved');
    else if (result.reason === 'busy') regionStatus.textContent = t('regionBusy');
    else if (result.reason === 'unavailable' || result.reason === 'bad-message')
      regionStatus.textContent = t('regionUnavailable');
    // cancelled, no-video, save-failed: the page itself told the user.
  }

  redoBtns.retranslate.addEventListener('click', () => start('retranslate'));
  redoBtns.rescan.addEventListener('click', () => {
    if (!edited) return start('rescan');
    rescanWarnText.textContent = t('rescanEditedWarning', String(edited));
    rescanAsk.hidden = false;
  });
  // The confirming click is itself a user gesture, so the scan still gets its tab capture grant.
  rescanConfirmBtn.addEventListener('click', () => {
    rescanAsk.hidden = true;
    start('rescan');
  });
  rescanCancelBtn.addEventListener('click', () => (rescanAsk.hidden = true));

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

  // ---------- Settings behaviour ----------

  let current: Settings = await store.getSettings();

  function presetsFor(provider: Provider) {
    const llm = toLlmProvider(provider);
    return PRESETS.filter((p) => p.provider === llm && p.model);
  }

  async function renderKeyState(): Promise<void> {
    // Only whether a key exists reaches the page, never the key.
    const has = (await store.getKey(current.provider)) !== undefined;
    keyInput.placeholder = t(has ? 'keyPlaceholderSaved' : 'keyPlaceholderEmpty');
    keyClearBtn.hidden = !has;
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
    const provider = providerSel.value as Provider;
    const first = presetsFor(provider)[0];
    // A base URL belongs to the OpenAI-compatible provider only: keep it from redirecting another provider's calls.
    const patch: Partial<Settings> = { provider, baseUrl: undefined };
    if (provider !== 'openai-compatible' && first) patch.model = first.model;
    current = await store.putSettings(patch);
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
      return;
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return void (baseUrlStatus.textContent = t('baseUrlInvalid'));
    }
    if (url.protocol !== 'https:') return void (baseUrlStatus.textContent = t('baseUrlInvalid'));
    // Ask first, inside the click: the request needs the user gesture. Already granted hosts answer at once.
    const granted = await deps.requestOrigin(`${url.origin}/*`).catch(() => false);
    current = await store.putSettings({ baseUrl: raw.replace(/\/+$/, '') });
    baseUrlStatus.textContent = granted ? t('baseUrlSaved') : t('baseUrlDenied', url.host);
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
      await store.putKey(current.provider, typed);
    } catch {
      keyStatus.textContent = t('keySaveFailed');
      return false;
    }
    keyStatus.textContent = t('keySaved');
    await renderKeyState();
    return true;
  }

  welcomeBtn.addEventListener('click', () => deps.openWelcome?.());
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
      const outcome = await deps.testKey(current, await store.getKey(current.provider));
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
    const kept = duck === undefined ? await store.getDubOptions() : await store.putDubOptions({ duck });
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
    dubVoiceSel.replaceChildren(
      option(fallback ? t('settingsDubVoiceDefault', fallback.name) : t('settingsDubVoiceDefaultNone'), ''),
      ...vi.map((v) => option(`${v.name} (${v.lang})`, v.name)),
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
    dubOpts = await store.putDubOptions({ voice: dubVoiceSel.value || undefined, voiceMissingTold: undefined });
    renderVoices();
    // Stored above; an empty patch has the worker send the stored options to the tab where dubbing runs.
    if (dubOpts.on && tab) sendDub({});
  });

  dubVoiceTestBtn.addEventListener('click', () => {
    const v = voiceInUse().voice;
    if (!deps.speech || !v || !dubOpts) return;
    deps.speech.speak(t('dubVoiceSample'), v, rateFor(dubOpts, v.name));
  });

  deps.speech?.onVoicesChanged(() => renderVoices());

  dubRateInput.addEventListener('change', async () => {
    const raw = dubRateInput.value.trim();
    const name = voiceInUse().voice?.name;
    dubOpts =
      raw === '' || !Number.isFinite(Number(raw))
        ? await store.getDubOptions()
        : await store.putDubRate(clampBaseRate(Number(raw)), name);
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
        const del = el('button', { class: 'delete', 'data-key': ep.key }, t('episodeDelete'));
        del.addEventListener('click', async () => {
          await store.deleteEpisode(ep.key);
          await renderEpisodes();
          if (ep.key === tabKey) {
            await refreshSaved();
            render(lastState);
          }
        });
        return el(
          'li',
          {},
          el('div', { class: 'ep' }, el('span', { class: 'ep-key', title: ep.url }, ep.key), el('small', {}, meta)),
          del,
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
          const del = el('button', { class: 'delete', 'data-origin': origin }, t('autoshowRemove'));
          del.addEventListener('click', async () => {
            await deps.autoshow.revoke(origin).catch(() => {});
            if (origin === tabOrigin) autoshowStatus.textContent = '';
            await renderAutoshow();
          });
          return el('li', {}, el('span', { class: 'ep-key', title: origin }, new URL(origin).host), del);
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
    renderEpisodes(),
    renderAutoshow(),
    store.getBatchSize().then((n) => void (batchInput.value = n === undefined ? '' : String(n))),
    store.getCastEnabled().then((on) => void (castInput.checked = on)),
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
