import { describe, expect, it, vi } from 'vitest';
import {
  isOverlayShowSavedMsg,
  showSavedOverlay,
  type OverlayCuesMsg,
  type ShowSavedDeps,
} from '../../lib/overlay-protocol';

const URL_ = 'https://www.douyin.com/video/7412345678901234567';
const MSG: OverlayCuesMsg = {
  type: 'overlay-cues',
  cues: [{ start: 0, end: 1, source: '好', text: 'Được' }],
  region: { x: 0.1, y: 0.8, w: 0.8, h: 0.15 },
  cueLeadSeconds: 0,
  episodeKey: 'douyin:7412345678901234567',
};

function deps(over: Partial<ShowSavedDeps> = {}) {
  return {
    tabUrl: vi.fn(async () => URL_ as string | undefined),
    lookup: vi.fn(async () => MSG as OverlayCuesMsg | null),
    show: vi.fn(async () => ({})),
    ...over,
  } satisfies ShowSavedDeps;
}

describe('overlay-show-saved', () => {
  it('accepts only a well-formed message', () => {
    expect(isOverlayShowSavedMsg({ to: 'bg', type: 'overlay-show-saved', tabId: 7 })).toBe(true);
    expect(isOverlayShowSavedMsg({ to: 'bg', type: 'overlay-show-saved' })).toBe(false);
    expect(isOverlayShowSavedMsg({ type: 'overlay-show-saved', tabId: 7 })).toBe(false);
    expect(isOverlayShowSavedMsg(null)).toBe(false);
  });

  it('sends what the lookup gives, unchanged, through the job send, and says it was drawn', async () => {
    const d = deps();
    expect(await showSavedOverlay(7, d)).toEqual({ result: 'shown' });
    expect(d.tabUrl).toHaveBeenCalledWith(7);
    expect(d.lookup).toHaveBeenCalledWith(URL_);
    expect(d.show).toHaveBeenCalledWith(7, MSG);
  });

  it('says no video when the overlay keeps the cues waiting for one', async () => {
    expect(await showSavedOverlay(7, deps({ show: vi.fn(async () => ({ pending: true })) }))).toEqual({
      result: 'no-video',
    });
  });

  it('sends nothing when nothing translated is saved', async () => {
    const d = deps({ lookup: vi.fn(async () => null) });
    expect(await showSavedOverlay(7, d)).toEqual({ result: 'no-episode' });
    expect(d.show).not.toHaveBeenCalled();
  });

  it('says unavailable when the tab cannot be read or refuses the overlay, and never throws', async () => {
    const noUrl = deps({ tabUrl: vi.fn(async () => undefined) });
    expect(await showSavedOverlay(7, noUrl)).toEqual({ result: 'unavailable' });
    expect(noUrl.lookup).not.toHaveBeenCalled();
    const gone = deps({ tabUrl: vi.fn(async () => Promise.reject(new Error('No tab with id: 7'))) });
    expect(await showSavedOverlay(7, gone)).toEqual({ result: 'unavailable' });
    const refused = deps({ show: vi.fn(async () => Promise.reject(new Error('Cannot access contents of the page'))) });
    expect(await showSavedOverlay(7, refused)).toEqual({ result: 'unavailable' });
  });
});
