// Importing a subtitle file as the translation of a video: the steps shared by every place that imports (today the
// "Nhập phụ đề" page, entrypoints/import/). Reading and parsing the file, the question asked before a saved episode is
// replaced, and saving. No `chrome` here, so it is unit-tested with fakes.
//
// Why a page of its own: on some platforms Chrome closes the extension popup as soon as the file dialog opens, and the
// popup's code dies with it, so an import started in the popup could vanish without a word (docs/HANDOFF.md). An
// extension page in a tab survives the dialog. The popup only opens it, passing the target tab in the query string.

import { editedCount } from './cue-edit';
import type { EpisodeWriteMsg, EpisodeWriteReply } from './episode-write';
import type { MessageKey } from './i18n';
import { episodeKey } from './store';
import { MAX_IMPORT_BYTES, parseSubtitles, type ParsedSubtitles } from './subtitle-file';
import type { Episode } from './types';

/** Served path of entrypoints/import/index.html. */
export const IMPORT_PATH = '/import.html' as const;

/** The video a file is imported for: the tab the popup was opened on. */
export interface ImportTarget {
  /** The tab showing the video, to go back to it. */
  tabId?: number;
  /** Page URL of the video; the episode key comes from it. */
  url: string;
  /** Page title, shown so the user sees which video the file goes to. */
  title?: string;
}

/** The import page's query string (with its `?`) for `target`. Everything stays inside the extension. */
export function importQuery(target: ImportTarget): string {
  const q = new URLSearchParams();
  if (target.tabId !== undefined) q.set('tab', String(target.tabId));
  q.set('url', target.url);
  if (target.title) q.set('title', target.title);
  return `?${q.toString()}`;
}

/** The import page's path with `target` in its query string. */
export function importPageUrl(target: ImportTarget): string {
  return IMPORT_PATH + importQuery(target);
}

/** Reads the target back from the page's `location.search`. Undefined when the URL gives no video an episode key. */
export function parseImportTarget(search: string): (ImportTarget & { key: string }) | undefined {
  const q = new URLSearchParams(search);
  const url = q.get('url') ?? '';
  let key: string;
  try {
    key = episodeKey(url);
  } catch {
    return undefined;
  }
  const tab = Number(q.get('tab'));
  const title = q.get('title') ?? '';
  return {
    key,
    url,
    ...(q.has('tab') && Number.isInteger(tab) && tab >= 0 ? { tabId: tab } : {}),
    ...(title ? { title } : {}),
  };
}

/** What reading a picked file gave: its lines, or why it cannot be imported (the message to show). */
export type ReadOutcome = { ok: true; parsed: ParsedSubtitles } | { ok: false; reason: MessageKey };

/** Reads and parses a picked file. Too big, unreadable, or without any line: the reason is the message to show. */
export async function readSubtitleFile(file: Pick<File, 'size' | 'text'>): Promise<ReadOutcome> {
  if (file.size > MAX_IMPORT_BYTES) return { ok: false, reason: 'subtitleImportTooBig' };
  let parsed: ParsedSubtitles;
  try {
    parsed = parseSubtitles(await file.text());
  } catch {
    return { ok: false, reason: 'subtitleImportFailed' };
  }
  if (!parsed.cues.length) return { ok: false, reason: 'subtitleImportEmpty' };
  return { ok: true, parsed };
}

/** What an import would replace, to ask the user first. */
export interface ImportReplace {
  key: MessageKey;
  subs: string[];
}

/** The question asked before an import replaces `episode` with `fileLines` lines, or undefined if nothing is lost. */
export function importReplaceQuestion(episode: Episode | undefined, fileLines: number): ImportReplace | undefined {
  const lines = episode?.cues.length ?? 0;
  if (!lines) return undefined;
  const edited = editedCount(episode?.cues);
  return edited
    ? { key: 'subtitleImportReplaceEdited', subs: [String(lines), String(edited), String(fileLines)] }
    : { key: 'subtitleImportReplaceSaved', subs: [String(lines), String(fileLines)] };
}

/** Sends an episode write to the service worker, the only writer of episodes (lib/episode-write.ts). */
export type EpisodeWriter = (msg: EpisodeWriteMsg) => Promise<EpisodeWriteReply | undefined>;

/**
 * Saves `parsed` as the translation of the video at `url`, replacing whatever was saved. The service worker builds and
 * writes the episode in its queue, with the page's `title` for the saved list. `busy` when a run is active there (nothing written), `failed` on any other failure.
 */
export async function saveImported(
  write: EpisodeWriter,
  url: string,
  parsed: ParsedSubtitles,
  now: number,
  title?: string,
): Promise<'ok' | 'busy' | 'full' | 'failed'> {
  try {
    const msg: EpisodeWriteMsg = { to: 'bg', type: 'episode-import', url, parsed, at: now };
    if (title) msg.title = title;
    const reply = await write(msg);
    if (reply?.ok) return 'ok';
    return reply?.reason === 'busy' || reply?.reason === 'full' ? reply.reason : 'failed';
  } catch {
    return 'failed';
  }
}
