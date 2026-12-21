// Glossary storage in lib/store.ts: per site origin, a shared one, merged for translation.

import { describe, expect, it } from 'vitest';
import { GLOSSARY_MAX_ENTRIES } from '../../lib/glossary';
import { createStore, GlossaryLimitError, MAX_GLOSSARY_SITES, MemoryStorage } from '../../lib/store';

const DOUYIN = 'https://www.douyin.com/video/123?modal_id=9';

describe('glossary storage', () => {
  it('saves per origin and shared, and reads back nothing when none is saved', async () => {
    const local = new MemoryStorage();
    const store = createStore(local);
    expect(await store.getGlossary(DOUYIN)).toEqual([]);
    expect(await store.getGlossary(null)).toEqual([]);

    await store.putGlossary(DOUYIN, [{ source: '云梦', target: 'Vân Mộng' }]);
    await store.putGlossary(null, [{ source: '师父', target: 'sư phụ', note: 'chung' }]);
    expect(await store.getGlossary('https://www.douyin.com')).toEqual([{ source: '云梦', target: 'Vân Mộng' }]);
    expect(await store.getGlossary('https://www.youtube.com/watch?v=x')).toEqual([]);
    expect(await store.getGlossary(null)).toEqual([{ source: '师父', target: 'sư phụ', note: 'chung' }]);
    expect([...local.data.keys()].sort()).toEqual(['glossary.shared', 'glossary:https://www.douyin.com']);
  });

  it('merges the shared glossary under the site one for translation', async () => {
    const store = createStore(new MemoryStorage());
    await store.putGlossary(null, [
      { source: '甲', target: 'Giáp chung' },
      { source: '乙', target: 'Ất' },
    ]);
    await store.putGlossary(DOUYIN, [{ source: '甲', target: 'Giáp riêng' }]);
    expect(await store.getGlossaryFor(DOUYIN)).toEqual([
      { source: '甲', target: 'Giáp riêng' },
      { source: '乙', target: 'Ất' },
    ]);
    expect(await store.getGlossaryFor('https://www.youtube.com/')).toEqual([
      { source: '甲', target: 'Giáp chung' },
      { source: '乙', target: 'Ất' },
    ]);
  });

  it('checks what it saves and what it reads, and removes an emptied glossary', async () => {
    const local = new MemoryStorage();
    const store = createStore(local);
    const many = Array.from({ length: GLOSSARY_MAX_ENTRIES + 5 }, (_, k) => ({ source: `词${k}`, target: `Từ ${k}` }));
    const saved = await store.putGlossary(null, [{ source: '', target: 'x' }, ...many]);
    expect(saved).toHaveLength(GLOSSARY_MAX_ENTRIES);
    await local.set({
      'glossary:https://a.example': [
        { source: '甲', target: '中' },
        { source: '乙', target: 'Ất' },
      ],
    });
    expect(await store.getGlossary('https://a.example/x')).toEqual([{ source: '乙', target: 'Ất' }]);
    expect(await store.putGlossary(null, [])).toEqual([]);
    expect(local.data.has('glossary.shared')).toBe(false);
  });

  it(`refuses a new site beyond MAX_GLOSSARY_SITES (${MAX_GLOSSARY_SITES}), never evicting one`, async () => {
    const local = new MemoryStorage();
    const store = createStore(local);
    const entry = [{ source: '甲', target: 'Giáp' }];
    for (let k = 0; k < MAX_GLOSSARY_SITES; k++) await store.putGlossary(`https://s${k}.example`, entry);
    await expect(store.putGlossary('https://new.example', entry)).rejects.toBeInstanceOf(GlossaryLimitError);
    // A site that has one can still change it, the shared one too, and emptying one makes room.
    await store.putGlossary('https://s3.example', [{ source: '乙', target: 'Ất' }]);
    await store.putGlossary(null, entry);
    await store.putGlossary('https://s4.example', []);
    await store.putGlossary('https://new.example', entry);
    expect(await store.getGlossary('https://new.example')).toEqual(entry);
    expect(await store.getGlossary('https://s0.example')).toEqual(entry);
  });
});
