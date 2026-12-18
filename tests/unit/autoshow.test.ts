import { describe, expect, it } from 'vitest';
import {
  AUTOSHOW_ITEM,
  autoshowOrigin,
  createAutoshow,
  OVERLAY_SCRIPT,
  scriptId,
  type ScriptRegistration,
} from '../../lib/autoshow';
import { MemoryStorage } from '../../lib/store';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

const DOUYIN = 'https://www.douyin.com';
const OTHER = 'https://www.youtube.com';

function setup() {
  const permissions = new FakePermissions();
  const scripting = new FakeScripting();
  const storage = new MemoryStorage();
  const autoshow = createAutoshow({ permissions, scripting, storage });
  return { permissions, scripting, storage, autoshow };
}

const ours = (s: FakeScripting): ScriptRegistration[] => [...s.scripts.values()];

describe('autoshowOrigin', () => {
  it('offers https pages only, by origin', () => {
    expect(autoshowOrigin('https://www.douyin.com/video/7412345678901234567?x=1')).toBe(DOUYIN);
    expect(autoshowOrigin('http://www.douyin.com/video/1')).toBeUndefined();
    expect(autoshowOrigin('https://example.com:8443/a')).toBeUndefined();
    expect(autoshowOrigin('chrome://extensions')).toBeUndefined();
    expect(autoshowOrigin('not a url')).toBeUndefined();
    expect(autoshowOrigin('https://*/')).toBeUndefined();
    expect(autoshowOrigin('https://*.douyin.com/')).toBeUndefined();
    expect(autoshowOrigin(undefined)).toBeUndefined();
  });
});

describe('autoshow grant and revoke', () => {
  it('grant: asks for exactly that origin and registers the overlay once for it', async () => {
    const { permissions, scripting, storage, autoshow } = setup();
    expect(await autoshow.grant(DOUYIN)).toBe(true);
    expect(permissions.requests).toEqual([[`${DOUYIN}/*`]]);
    expect(ours(scripting)).toEqual([
      {
        id: scriptId(DOUYIN),
        matches: [`${DOUYIN}/*`],
        js: [OVERLAY_SCRIPT],
        runAt: 'document_idle',
        allFrames: false,
        persistAcrossSessions: true,
      },
    ]);
    expect(await autoshow.list()).toEqual([DOUYIN]);
    expect((await storage.get(AUTOSHOW_ITEM))[AUTOSHOW_ITEM]).toEqual([DOUYIN]);
  });

  it('asks for the permission before anything else, in the same tick (user gesture)', () => {
    const { permissions, autoshow } = setup();
    void autoshow.grant(DOUYIN);
    expect(permissions.requests).toEqual([[`${DOUYIN}/*`]]);
  });

  it('granting the same origin twice, even at once, gives one registration and no error', async () => {
    const { scripting, autoshow } = setup();
    expect(await Promise.all([autoshow.grant(DOUYIN), autoshow.grant(DOUYIN)])).toEqual([true, true]);
    expect(await autoshow.grant(DOUYIN)).toBe(true);
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(DOUYIN)]);
    expect(await autoshow.list()).toEqual([DOUYIN]);
  });

  it('a registration made meanwhile by another context is taken as done', async () => {
    const { permissions, scripting, autoshow } = setup();
    permissions.granted.add(`${DOUYIN}/*`);
    // Another context registers between our check and our call.
    const get = scripting.getRegisteredContentScripts.bind(scripting);
    let first = true;
    scripting.getRegisteredContentScripts = async (f) => {
      const r = await get(f);
      if (first) {
        first = false;
        await scripting.registerContentScripts([{ id: scriptId(DOUYIN), matches: [`${DOUYIN}/*`] }]);
      }
      return r;
    };
    expect(await autoshow.grant(DOUYIN)).toBe(true);
    expect(scripting.scripts.size).toBe(1);
  });

  it('denied: nothing registered, nothing stored, no error', async () => {
    const { permissions, scripting, storage, autoshow } = setup();
    permissions.answer = 'deny';
    expect(await autoshow.grant(DOUYIN)).toBe(false);
    expect(scripting.scripts.size).toBe(0);
    expect(storage.data.size).toBe(0);
    expect(await autoshow.list()).toEqual([]);
  });

  it('a request that throws (no gesture) reads as denied', async () => {
    const { permissions, scripting, autoshow } = setup();
    permissions.answer = 'throw';
    expect(await autoshow.grant(DOUYIN)).toBe(false);
    expect(scripting.scripts.size).toBe(0);
  });

  it('refuses anything but an https origin, without asking', async () => {
    const { permissions, scripting, autoshow } = setup();
    for (const bad of ['https://*', 'http://www.douyin.com', `${DOUYIN}/video/1`, '<all_urls>', 'https://*.douyin.com'])
      expect(await autoshow.grant(bad)).toBe(false);
    expect(permissions.requests).toEqual([]);
    expect(scripting.scripts.size).toBe(0);
  });

  it('revoke: no registration left, origin forgotten, permission given back; twice is harmless', async () => {
    const { permissions, scripting, autoshow } = setup();
    await autoshow.grant(DOUYIN);
    await autoshow.grant(OTHER);
    await autoshow.revoke(DOUYIN);
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(OTHER)]);
    expect(await autoshow.list()).toEqual([OTHER]);
    expect(permissions.granted.has(`${DOUYIN}/*`)).toBe(false);
    expect(permissions.granted.has(`${OTHER}/*`)).toBe(true);
    await autoshow.revoke(DOUYIN);
    await autoshow.revoke(OTHER);
    expect(scripting.scripts.size).toBe(0);
    expect(await autoshow.list()).toEqual([]);
  });
});

describe('autoshow follows permissions changed elsewhere', () => {
  it('permission removed in chrome://extensions: registration dropped', async () => {
    const { permissions, scripting, autoshow } = setup();
    await autoshow.grant(DOUYIN);
    await autoshow.grant(OTHER);
    await permissions.remove({ origins: [`${DOUYIN}/*`] });
    await autoshow.permissionsRemoved([`${DOUYIN}/*`]);
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(OTHER)]);
    expect(await autoshow.list()).toEqual([OTHER]);
    // The event that follows our own revoke finds nothing left to do.
    await autoshow.revoke(OTHER);
    await autoshow.permissionsRemoved([`${OTHER}/*`, 'https://*/*']);
    expect(scripting.scripts.size).toBe(0);
  });

  it('a removed permission for a site auto-show was never on for changes nothing', async () => {
    const { scripting, autoshow } = setup();
    await autoshow.grant(DOUYIN);
    await autoshow.permissionsRemoved(['https://api.example.com/*']);
    expect(scripting.scripts.size).toBe(1);
    expect(await autoshow.list()).toEqual([DOUYIN]);
  });

  it('reconcile after an update that cleared registrations: registered again, once', async () => {
    const { scripting, autoshow } = setup();
    await autoshow.grant(DOUYIN);
    scripting.scripts.clear();
    await autoshow.reconcile();
    await autoshow.reconcile();
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(DOUYIN)]);
  });

  it('reconcile drops an origin whose permission went while the worker was not listening', async () => {
    const { permissions, scripting, autoshow } = setup();
    await autoshow.grant(DOUYIN);
    await autoshow.grant(OTHER);
    permissions.granted.delete(`${OTHER}/*`);
    await autoshow.reconcile();
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(DOUYIN)]);
    expect(await autoshow.list()).toEqual([DOUYIN]);
  });

  it('reconcile removes stray registrations of ours and leaves others alone', async () => {
    const { permissions, scripting, autoshow } = setup();
    permissions.granted.add('https://api.example.com/*'); // a custom API base URL: never gets the overlay
    await scripting.registerContentScripts([
      { id: scriptId('https://stale.example.com') },
      { id: 'someone-else', matches: ['https://x.example.com/*'] },
    ]);
    await autoshow.reconcile();
    expect(ours(scripting).map((s) => s.id)).toEqual(['someone-else']);
    expect(await autoshow.list()).toEqual([]);
  });

  it('ignores junk in the stored list', async () => {
    const { storage, scripting, permissions, autoshow } = setup();
    permissions.granted.add(`${DOUYIN}/*`);
    await storage.set({ [AUTOSHOW_ITEM]: [DOUYIN, 42, 'http://x.com', null] });
    expect(await autoshow.list()).toEqual([DOUYIN]);
    await autoshow.reconcile();
    expect(ours(scripting).map((s) => s.id)).toEqual([scriptId(DOUYIN)]);
    expect((await storage.get(AUTOSHOW_ITEM))[AUTOSHOW_ITEM]).toEqual([DOUYIN]);
  });
});
