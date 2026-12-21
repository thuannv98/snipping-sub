// Episode writes asked by extension pages (the popup, the import page), applied by the service worker.
//
// The service worker is the only writer of episode items. `store.updateEpisode` serialises read-change-write within
// one JavaScript context, and the worker's writers (the job's batch saves, hand edits from the overlay, Quét lại)
// share its queue. A page writing through a store of its own would have a queue of its own: its write could land
// between a worker write's read and its write, and one of the two would be lost (a deleted episode written back by
// the next batch, or an import overwritten). So the pages send one of these messages and the worker applies it in
// its queue. Eviction (MAX_EPISODES) runs inside the same queue, as part of the write that creates an episode item.
//
//   page -> SW   chrome.runtime.sendMessage(EpisodeWriteMsg)   reply: EpisodeWriteReply
//
// Deleting (or dropping the retranslation draft of) the episode a scan or translation is working on is refused with
// `busy`: the user stops the run first. Stopping it here instead would put the video back and end a run the user did
// not ask to end, from a button that only says "Xoá". An import is refused while any run is active, as the import
// page always did. No `chrome` here, so it is unit-tested with fakes.

import { cleanTitle } from './episode-title';
import type { JobStatus } from './job-protocol';
import { withoutDraft } from './popup-view';
import { legacyEpisodeKey, StorageFullError, type Store } from './store';
import { importedEpisode, type ParsedSubtitles } from './subtitle-file';

export type EpisodeWriteMsg = { to: 'bg' } & (
  | {
      type: 'episode-import';
      /** Page URL of the video; the episode key comes from it. */
      url: string;
      parsed: ParsedSubtitles;
      /** When the file was imported (ms since the epoch): the episode's `scannedAt`. */
      at: number;
      /** The tab's title as the popup read it with `url`; cleaned here (lib/episode-title.ts). */
      title?: string;
    }
  | { type: 'episode-delete'; key: string }
  /** Drops the unfinished retranslation (`Episode.retranslation`) and keeps the live translation. */
  | { type: 'episode-discard-draft'; key: string }
);

/**
 * - `busy`: a run is active (on this episode, for a delete or a discard; any run, for an import). Nothing was written.
 * - `full`: storage.local had no room for the episode even after evicting older ones (StorageFullError).
 * - `failed`: the message was malformed or the write failed.
 */
export type EpisodeWriteReply = { ok: true } | { ok: false; reason: 'busy' | 'full' | 'failed' };

const TYPES: ReadonlySet<unknown> = new Set(['episode-import', 'episode-delete', 'episode-discard-draft']);

/** Shape check only; `applyEpisodeWrite` checks the contents. */
export function isEpisodeWriteMsg(m: unknown): m is EpisodeWriteMsg {
  const o = m as { to?: unknown; type?: unknown } | null;
  return o?.to === 'bg' && TYPES.has(o.type);
}

export interface EpisodeWriterDeps {
  store: Pick<Store, 'updateEpisode' | 'deleteEpisode'>;
  /** The job's current state (`job.get()`). */
  jobState(): Promise<JobStatus>;
}

function isRunning(s: JobStatus): boolean {
  return s.phase === 'scanning' || s.phase === 'translating';
}

/** Whether the run in `s` writes the episode stored under `key` (its own key, or the legacy key it moves from). */
function runWrites(s: JobStatus, key: string): boolean {
  if (!isRunning(s) || !s.episodeKey) return false;
  return s.episodeKey === key || legacyEpisodeKey(s.episodeKey) === key;
}

function validParsed(p: unknown): p is ParsedSubtitles {
  const o = p as { format?: unknown; cues?: unknown } | null;
  return (
    (o?.format === 'srt' || o?.format === 'vtt') &&
    Array.isArray(o.cues) &&
    o.cues.length > 0 &&
    o.cues.every(
      (c: { start?: unknown; end?: unknown; text?: unknown } | null) =>
        Number.isFinite(c?.start) && Number.isFinite(c?.end) && typeof c?.text === 'string',
    )
  );
}

/** Applies one page write in the service worker's episode queue. Never throws. */
export async function applyEpisodeWrite(deps: EpisodeWriterDeps, msg: EpisodeWriteMsg): Promise<EpisodeWriteReply> {
  try {
    const state = await deps.jobState();
    switch (msg.type) {
      case 'episode-import': {
        if (typeof msg.url !== 'string' || !Number.isFinite(msg.at) || !validParsed(msg.parsed)) {
          return { ok: false, reason: 'failed' };
        }
        if (isRunning(state)) return { ok: false, reason: 'busy' };
        const episode = importedEpisode(msg.url, msg.parsed, msg.at, cleanTitle(msg.title, msg.url));
        await deps.store.updateEpisode(episode.key, () => episode);
        return { ok: true };
      }
      case 'episode-delete':
        if (typeof msg.key !== 'string' || !msg.key) return { ok: false, reason: 'failed' };
        if (runWrites(state, msg.key)) return { ok: false, reason: 'busy' };
        await deps.store.deleteEpisode(msg.key);
        return { ok: true };
      case 'episode-discard-draft':
        if (typeof msg.key !== 'string' || !msg.key) return { ok: false, reason: 'failed' };
        if (runWrites(state, msg.key)) return { ok: false, reason: 'busy' };
        // On what is stored when the queue gets to it: a line edited on the overlay meanwhile is kept.
        await deps.store.updateEpisode(msg.key, (s) => (s?.retranslation ? withoutDraft(s) : undefined));
        return { ok: true };
    }
    return { ok: false, reason: 'failed' };
  } catch (e) {
    return { ok: false, reason: e instanceof StorageFullError ? 'full' : 'failed' };
  }
}
