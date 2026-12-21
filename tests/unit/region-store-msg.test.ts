// The region picker content script reads and writes its site's region through the service worker, for the page the
// worker sees it on (lib/region-protocol.ts), never through chrome.storage.

import { describe, expect, it } from 'vitest';
import { applyRegionStoreMsg, isRegionStoreMsg } from '../../lib/region-protocol';
import { createStore, MemoryStorage } from '../../lib/store';

const REGION = { x: 0.1, y: 0.8, w: 0.8, h: 0.1 };

describe('region store messages', () => {
  it('recognises only its own shapes', () => {
    expect(isRegionStoreMsg({ to: 'bg', type: 'region-get' })).toBe(true);
    expect(isRegionStoreMsg({ to: 'bg', type: 'region-put', region: REGION })).toBe(true);
    expect(isRegionStoreMsg({ type: 'region-get' })).toBe(false);
    expect(isRegionStoreMsg({ to: 'bg', type: 'region-pick' })).toBe(false);
  });

  it("reads and writes the region of the sender's site, and nothing for an unknown page", async () => {
    const mem = new MemoryStorage();
    const store = createStore(mem);
    await store.putKey('gemini', 'sk-SECRET');
    const page = 'https://a.example/watch?v=1';
    expect(await applyRegionStoreMsg(store, page, { to: 'bg', type: 'region-get' })).toEqual({ region: null });
    expect(await applyRegionStoreMsg(store, page, { to: 'bg', type: 'region-put', region: REGION })).toEqual({
      ok: true,
    });
    expect(await applyRegionStoreMsg(store, 'https://a.example/other', { to: 'bg', type: 'region-get' })).toEqual({
      region: REGION,
    });
    expect(await applyRegionStoreMsg(store, 'https://b.example/', { to: 'bg', type: 'region-get' })).toEqual({
      region: null,
    });
    expect(await applyRegionStoreMsg(store, undefined, { to: 'bg', type: 'region-get' })).toEqual({ region: null });
    expect(await applyRegionStoreMsg(store, undefined, { to: 'bg', type: 'region-put', region: REGION })).toEqual({
      ok: false,
    });
    // An invalid region is refused, and no reply ever carries the key.
    const bad = await applyRegionStoreMsg(store, page, { to: 'bg', type: 'region-put', region: { ...REGION, w: 5 } });
    expect(bad).toEqual({ ok: false });
    expect(JSON.stringify(bad)).not.toContain('SECRET');
  });
});
