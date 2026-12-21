// A translated line edited by hand on the overlay (B-06). Pure helpers shared by the overlay, the episode follower,
// the service worker (which saves the edit) and the job (which must not overwrite it).
//
// A cue is named by its `index` in the episode's stored cue list (the list the overlay was sent, in that order), with
// its `start`, `end` and `source` as a check. The overlay sorts and filters the list it shows, so it keeps each cue's
// stored index itself. An edit without `index` (a content script from before it existed), or whose index no longer
// names a cue with those times and source (the episode was scanned again or replaced meanwhile), falls back to the
// search by start and source. That search cannot tell apart two cues with the same start, end and source (an
// imported file has source '' everywhere): it takes the first one.

import type { Store } from './store';
import type { Cue } from './types';

/** One line's new text. `start`, `end` and `source` name the cue and are never changed. */
export interface CueEdit {
  start: number;
  end: number;
  source: string;
  text: string;
  /**
   * Index of the cue in the stored episode's `cues` (the order of `OverlayCuesMsg.cues`). Optional, for messages from
   * before it existed; when present and its cue matches start, end and source, it decides.
   */
  index?: number;
}

/**
 * Index of the cue `edit` names, or -1. `edit.index` first, if that cue has the same start, end and source; else the
 * search, which prefers an exact `end` match when two cues share start and source.
 */
export function findEditedCue(
  cues: readonly Cue[],
  edit: Pick<CueEdit, 'start' | 'end' | 'source'> & { index?: number },
): number {
  const k = edit.index;
  if (typeof k === 'number' && Number.isInteger(k) && k >= 0 && k < cues.length) {
    const c = cues[k]!;
    if (c.start === edit.start && c.end === edit.end && c.source === edit.source) return k;
  }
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
 * Saves edits into the stored episodes. Each edit is one `updateEpisode` of the store, the queue the job's saves go
 * through too, so neither two quick edits nor an edit and a translation batch can overwrite each other. Used by the
 * service worker.
 */
export function createEditSaver(store: Pick<Store, 'updateEpisode'>) {
  return async function save(episodeKey: string, edit: CueEdit): Promise<SaveEditResult> {
    let result: SaveEditResult = { ok: true };
    await store.updateEpisode(episodeKey, (episode) => {
      if (!episode) return void (result = { ok: false, reason: 'no-episode' });
      const cues = applyCueEdit(episode.cues, edit);
      if (!cues) return void (result = { ok: false, reason: 'no-cue' });
      return { ...episode, cues };
    });
    return result;
  };
}
