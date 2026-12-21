// "Nhập phụ đề" page: import a .srt or .vtt file as the translation of the video in the tab the popup was opened on.
//
// The popup opens this page in a tab rather than importing itself: on some platforms Chrome closes the popup as soon
// as the file dialog opens, and the import died with it, silently. A tab survives the dialog. The target video comes
// in the query string (lib/subtitle-import.ts `importQuery`); the steps (read, ask before replacing, save) are the
// shared ones of lib/subtitle-import.ts. The page loads nothing from outside the extension and sends nothing anywhere.

import { t } from '../../lib/i18n';
import type { Store } from '../../lib/store';
import type { ParsedSubtitles } from '../../lib/subtitle-file';
import {
  importReplaceQuestion,
  parseImportTarget,
  readSubtitleFile,
  saveImported,
  type EpisodeWriter,
} from '../../lib/subtitle-import';

export interface ImportPageDeps {
  /** Read only: the service worker writes episodes (`writeEpisode`), in the queue its own writes go through. */
  store: Pick<Store, 'getEpisode'>;
  writeEpisode: EpisodeWriter;
  /** The page's `location.search`, holding the target video. */
  search: string;
  /** Whether a scan or translation is running now (one run at a time): a run saving the episode would race the import. */
  busy(): Promise<boolean>;
  /** Brings the video's tab to the front. Without it there is no "back to the video" button. */
  focusTab?(tabId: number): void;
  now?(): number;
}

type Attrs = Record<string, string>;

/** Builds the import page inside `root`. */
export function mountImport(root: HTMLElement, deps: ImportPageDeps): void {
  const doc = root.ownerDocument;
  const now = deps.now ?? Date.now;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...c: Array<Node | string>) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...c);
    return e;
  };

  const target = parseImportTarget(deps.search);
  const title = el('h1', {}, t('importPageTitle'));
  if (!target) {
    root.replaceChildren(title, el('p', { id: 'import-no-target', class: 'status' }, t('importPageNoTarget')));
    return;
  }

  const fileInput = el('input', { id: 'import-file', type: 'file', accept: '.srt,.vtt,text/vtt', hidden: '' });
  const pickBtn = el('button', { id: 'import-pick' }, t('importPagePick'));
  const askText = el('p', { id: 'import-warning' });
  const confirmBtn = el('button', { id: 'import-confirm' }, t('subtitleImportConfirm'));
  const cancelBtn = el('button', { id: 'import-cancel' }, t('subtitleImportCancel'));
  const ask = el(
    'div',
    { id: 'import-ask', class: 'ask', role: 'alert', hidden: '' },
    askText,
    el('div', { class: 'row' }, confirmBtn, cancelBtn),
  );
  const status = el('p', { id: 'import-status', class: 'status', 'aria-live': 'polite' });
  const backBtn = el('button', { id: 'import-back', hidden: '' }, t('importPageBack'));

  root.replaceChildren(
    title,
    el('p', { id: 'import-target' }, t('importPageTarget', target.title || target.url)),
    el('p', { class: 'note' }, t('subtitleImportHint')),
    el('div', { class: 'row' }, pickBtn),
    fileInput,
    ask,
    status,
    el('div', { class: 'row' }, backBtn),
  );

  /** A file read and parsed, waiting for the user to confirm it may replace what is saved. */
  let pending: ParsedSubtitles | undefined;

  const isBusy = () => deps.busy().catch(() => false);

  async function save(parsed: ParsedSubtitles): Promise<void> {
    pending = undefined;
    ask.hidden = true;
    // A run may have started while the question was open: the service worker checks again when it writes.
    const saved = await saveImported(deps.writeEpisode, target!.url, parsed, now(), target!.title);
    if (saved === 'busy') return void (status.textContent = t('importPageBusy'));
    if (saved === 'full') return void (status.textContent = t('importStorageFull'));
    if (saved === 'failed') return void (status.textContent = t('subtitleImportFailed'));
    status.textContent = t('importPageDone', String(parsed.cues.length));
    backBtn.hidden = target!.tabId === undefined || !deps.focusTab;
  }

  pickBtn.addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    status.textContent = '';
    backBtn.hidden = true;
    pending = undefined;
    ask.hidden = true;
    if (await isBusy()) return void (status.textContent = t('importPageBusy'));
    const read = await readSubtitleFile(file);
    if (!read.ok) return void (status.textContent = t(read.reason));
    // Read now, not when the page opened: a run may have saved something since.
    const episode = await deps.store.getEpisode(target.key).catch(() => undefined);
    const question = importReplaceQuestion(episode, read.parsed.cues.length);
    if (!question) return save(read.parsed);
    pending = read.parsed;
    askText.textContent = t(question.key, ...question.subs);
    ask.hidden = false;
  });

  confirmBtn.addEventListener('click', () => {
    if (pending) void save(pending);
  });
  cancelBtn.addEventListener('click', () => {
    pending = undefined;
    ask.hidden = true;
  });
  backBtn.addEventListener('click', () => {
    if (target.tabId !== undefined) deps.focusTab?.(target.tabId);
  });
}
