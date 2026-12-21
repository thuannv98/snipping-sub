import { describe, expect, it } from 'vitest';
import { applyCueEdit, createEditSaver, editedCount, findEditedCue, keepEdits, type CueEdit } from '../../lib/cue-edit';
import { isOverlayEditMsg } from '../../lib/overlay-protocol';
import { createStore, MemoryStorage } from '../../lib/store';
import type { Cue, Episode } from '../../lib/types';

const CUES: Cue[] = [
  { start: 1, end: 2, source: '你好', text: 'Xin chào' },
  { start: 3, end: 4, source: '再见', text: 'Tạm biệt' },
  { start: 5, end: 6, source: '拦住她', text: 'Chặn cô ấy lại' },
];

const edit = (i: number, text: string): CueEdit => ({ ...CUES[i]!, text });

function episode(cues: Cue[] = CUES): Episode {
  return {
    key: 'douyin:1',
    url: 'https://www.douyin.com/video/1',
    site: 'https://www.douyin.com',
    scannedAt: 1,
    videoSeconds: 10,
    scanRate: 8,
    holes: [],
    cues,
    translation: { provider: 'gemini', model: 'm', at: 1, complete: true },
  };
}

describe('cue edits', () => {
  it('finds a cue by start and source, preferring the exact end', () => {
    expect(findEditedCue(CUES, edit(1, 'x'))).toBe(1);
    expect(findEditedCue(CUES, { start: 3, end: 9, source: '再见' })).toBe(1);
    expect(findEditedCue(CUES, { start: 3, end: 4, source: '别的' })).toBe(-1);
    const twins: Cue[] = [
      { start: 1, end: 2, source: 'a' },
      { start: 1, end: 3, source: 'a' },
    ];
    expect(findEditedCue(twins, { start: 1, end: 3, source: 'a' })).toBe(1);
  });

  it('applies an edit to a copy and marks it', () => {
    const out = applyCueEdit(CUES, edit(1, 'Hẹn gặp lại'))!;
    expect(out[1]).toEqual({ start: 3, end: 4, source: '再见', text: 'Hẹn gặp lại', edited: true });
    expect(out[0]).toBe(CUES[0]);
    expect(CUES[1]!.text).toBe('Tạm biệt');
    expect(applyCueEdit(CUES, { start: 99, end: 100, source: '?', text: 'x' })).toBeNull();
  });

  it('puts stored edits back over a newer translation', () => {
    const stored = applyCueEdit(CUES, edit(2, 'Giữ cô ta lại'))!;
    const next = CUES.map((c, i) => ({ ...c, text: `V${i + 1}` }));
    expect(keepEdits(next, stored).map((c) => c.text)).toEqual(['V1', 'V2', 'Giữ cô ta lại']);
    expect(keepEdits(next, stored)[2]!.edited).toBe(true);
    // Different order (not the same index): found by start and source.
    expect(keepEdits([next[2]!, next[0]!], stored).map((c) => c.text)).toEqual(['Giữ cô ta lại', 'V1']);
    expect(keepEdits(next, undefined)).toEqual(next);
  });

  it('counts edited lines', () => {
    expect(editedCount(undefined)).toBe(0);
    expect(editedCount(CUES)).toBe(0);
    expect(editedCount(applyCueEdit(CUES, edit(0, 'Chào'))!)).toBe(1);
  });

  it('finds a cue by its stored index first, checked against start, end and source', () => {
    // An imported file: no source, and two cues with the same times and different text.
    const twins: Cue[] = [
      { start: 1, end: 2, source: '', text: 'A' },
      { start: 1, end: 2, source: '', text: 'B' },
    ];
    const at = { start: 1, end: 2, source: '' };
    expect(findEditedCue(twins, at)).toBe(0); // without an index, the first
    expect(findEditedCue(twins, { ...at, index: 1 })).toBe(1);
    expect(applyCueEdit(twins, { ...at, text: 'B mới', index: 1 })!.map((c) => c.text)).toEqual(['A', 'B mới']);
    // An index that no longer names that cue (the episode changed) falls back to the search.
    expect(findEditedCue(CUES, { ...edit(1, 'x'), index: 0 })).toBe(1);
    expect(findEditedCue(CUES, { ...edit(1, 'x'), index: 7 })).toBe(1);
    expect(findEditedCue(CUES, { ...edit(1, 'x'), index: -1 })).toBe(1);
    expect(findEditedCue(CUES, { ...edit(1, 'x'), index: 0.5 })).toBe(1);
  });

  it('saves the second of two identical cues, through the store, by index', async () => {
    const twins: Cue[] = [
      { start: 1, end: 2, source: '', text: 'A' },
      { start: 1, end: 2, source: '', text: 'B' },
    ];
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode(twins));
    const save = createEditSaver(store);
    expect(await save('douyin:1', { start: 1, end: 2, source: '', text: 'B mới', index: 1 })).toEqual({ ok: true });
    expect((await store.getEpisode('douyin:1'))!.cues.map((c) => [c.text, !!c.edited])).toEqual([
      ['A', false],
      ['B mới', true],
    ]);
  });

  it('checks the overlay-edit message', () => {
    const ok = { to: 'bg', type: 'overlay-edit', url: 'https://x/', edit: edit(0, 'a') };
    expect(isOverlayEditMsg(ok)).toBe(true);
    // The index is optional; when present it must be a whole, non-negative number.
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, index: 0 } })).toBe(true);
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, index: 3 } })).toBe(true);
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, index: -1 } })).toBe(false);
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, index: 1.5 } })).toBe(false);
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, index: '1' } })).toBe(false);
    expect(isOverlayEditMsg({ ...ok, edit: { ...ok.edit, start: NaN } })).toBe(false);
    expect(isOverlayEditMsg({ ...ok, edit: undefined })).toBe(false);
    expect(isOverlayEditMsg({ ...ok, to: 'ui' })).toBe(false);
  });
});

describe('saving edits into the store', () => {
  it('saves with edited: true, and the field survives a reload of the store', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    await store.putEpisode(episode());
    const save = createEditSaver(store);
    expect(await save('douyin:1', edit(1, 'Hẹn gặp lại'))).toEqual({ ok: true });
    // A fresh store over the same storage: what the service worker sees after a restart.
    const ep = (await createStore(storage).getEpisode('douyin:1'))!;
    expect(ep.cues[1]).toEqual({ start: 3, end: 4, source: '再见', text: 'Hẹn gặp lại', edited: true });
    expect(ep.cues[0]).toEqual(CUES[0]);
    expect(ep.translation).toEqual(episode().translation);
    expect((await store.listEpisodes())[0]!.cues[1]!.edited).toBe(true);
  });

  it('keeps both of two edits sent at once', async () => {
    const store = createStore(new MemoryStorage());
    await store.putEpisode(episode());
    const save = createEditSaver(store);
    await Promise.all([save('douyin:1', edit(0, 'A')), save('douyin:1', edit(2, 'C'))]);
    const ep = (await store.getEpisode('douyin:1'))!;
    expect(ep.cues.map((c) => c.text)).toEqual(['A', 'Tạm biệt', 'C']);
  });

  it('reports a missing episode or cue and writes nothing', async () => {
    const storage = new MemoryStorage();
    const store = createStore(storage);
    const save = createEditSaver(store);
    expect(await save('douyin:1', edit(0, 'A'))).toEqual({ ok: false, reason: 'no-episode' });
    await store.putEpisode(episode());
    const before = [...storage.data.entries()];
    expect(await save('douyin:1', { start: 42, end: 43, source: '?', text: 'A' })).toEqual({
      ok: false,
      reason: 'no-cue',
    });
    expect([...storage.data.entries()]).toEqual(before);
  });
});
