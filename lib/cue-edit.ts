// A translated line edited by hand on the overlay (B-06). Pure helpers shared by the overlay, the episode follower,
// the service worker (which saves the edit) and the job (which must not overwrite it).
//
// A cue is named by its scanned `start` and `source`, never by its index: the overlay sorts and filters the list it
// shows, so its indices need not match the stored episode's.

import type { Store } from './store';
import type { Cue } from './types';

/** One line's new text. `start`, `end` and `source` name the cue and are never changed. */
export interface CueEdit {
  start: number;
  end: number;
  source: string;
  text: string;
}

/** Index of the cue `edit` names, or -1. Prefers an exact `end` match when two cues share start and source. */
export function findEditedCue(cues: readonly Cue[], edit: Pick<CueEdit, 'start' | 'end' | 'source'>): number {
  let found = -1;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i]!;
    if (c.start !== edit.start || c.source !== edit.source) continue;
    if (c.end === edit.end) return i;
    if (found < 0) found = i;
  }
  return found;
}

/** The cues with `edit` applied (a new array; other cue objects are shared), or null when no cue matches. */
export function applyCueEdit(cues: readonly Cue[], edit: CueEdit): Cue[] | null {
  const i = findEditedCue(cues, edit);
  if (i < 0) return null;
  const out = cues.slice();
  out[i] = { ...cues[i]!, text: edit.text, edited: true };
  return out;
}

/**
 * `next` with the hand-edited lines of `stored` put back. The job calls this before each save, so a translation that
 * runs while the user edits a line does not overwrite the edit. Same index is tried first (the usual case: both
 * lists come from the same scan), then a search.
 */
export function keepEdits(next: readonly Cue[], stored: readonly Cue[] | undefined): Cue[] {
  const out = next.slice();
  for (const [k, s] of (stored ?? []).entries()) {
    if (!s.edited || s.text === undefined) continue;
    const same = out[k];
    const i = same && same.start === s.start && same.source === s.source ? k : findEditedCue(out, s);
    if (i >= 0 && (out[i]!.text !== s.text || !out[i]!.edited)) out[i] = { ...out[i]!, text: s.text, edited: true };
  }
  return out;
}

/** How many lines of `cues` were edited by hand. */
export function editedCount(cues: readonly Cue[] | undefined): number {
  return cues?.filter((c) => c.edited).length ?? 0;
}

export type SaveEditResult = { ok: true } | { ok: false; reason: 'no-episode' | 'no-cue' };

/**
 * Saves edits into the stored episodes, one at a time so two quick edits cannot overwrite each other (each is a read,
 * a change and a write). Used by the service worker.
 */
export function createEditSaver(store: Pick<Store, 'getEpisode' | 'putEpisode'>) {
  let queue: Promise<unknown> = Promise.resolve();
  return function save(episodeKey: string, edit: CueEdit): Promise<SaveEditResult> {
    const run = queue.then(async (): Promise<SaveEditResult> => {
      const episode = await store.getEpisode(episodeKey);
      if (!episode) return { ok: false, reason: 'no-episode' };
      const cues = applyCueEdit(episode.cues, edit);
      if (!cues) return { ok: false, reason: 'no-cue' };
      await store.putEpisode({ ...episode, cues });
      return { ok: true };
    });
    queue = run.catch(() => {});
    return run;
  };
}
