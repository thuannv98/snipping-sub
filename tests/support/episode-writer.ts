// The service worker's side of `writeEpisode` for popup and import page tests: applies the message with the worker's
// store (lib/episode-write.ts), as entrypoints/background.ts does; the same for dubbing option writes.
import { applyEpisodeWrite, type EpisodeWriteMsg, type EpisodeWriteReply } from '../../lib/episode-write';
import type { JobStatus } from '../../lib/job-protocol';
import { applyDubWrite, type DubWriteMsg, type DubWriteReply } from '../../lib/popup-write';
import type { Store } from '../../lib/store';

export function workerWriter(
  store: Store,
  jobState: () => JobStatus = () => ({ phase: 'idle', progress: 0 }),
): (msg: EpisodeWriteMsg) => Promise<EpisodeWriteReply> {
  return (msg) => applyEpisodeWrite({ store, jobState: async () => jobState() }, msg);
}

/** The service worker's side of `writeDub` (lib/popup-write.ts), applied with the worker's store. */
export function dubWriter(store: Store): (msg: DubWriteMsg) => Promise<DubWriteReply> {
  return (msg) => applyDubWrite(store, msg);
}
