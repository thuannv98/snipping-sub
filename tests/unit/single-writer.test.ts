// dub.v1 and the auto-show list have one writer, the service worker (lib/popup-write.ts, lib/autoshow.ts). Each case
// first shows the lost update the old way allowed (popup and worker each read, change and write the item through
// their own store or queue), then the same moves through the worker's single queue, where nothing is lost.

import { describe, expect, it } from 'vitest';
import {
  applyAutoshowWrite,
  createAutoshow,
  createAutoshowClient,
  originPattern,
  scriptId,
  type AutoshowWriteMsg,
} from '../../lib/autoshow';
import { applyDubWrite } from '../../lib/popup-write';
import { createStore, MemoryStorage } from '../../lib/store';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

describe('dub.v1', () => {
  it('before: the popup writing through its own store loses the worker write made at the same time', async () => {
    const storage = new MemoryStorage();
    const popup = createStore(storage);
    const worker = createStore(storage);
    // The user lowers the volume reduction while the worker turns dubbing on (the toggle shortcut, or `dub-set`).
    await Promise.all([popup.putDubOptions({ duck: 0.6 }), worker.putDubOptions({ on: true })]);
    const stored = await worker.getDubOptions();
    // Both read the old item before either wrote: the second write put back what the first one changed.
    expect(stored.duck === 0.6 && stored.on).toBe(false);
  });

  it('after: the popup asks the worker, whose dub queue applies every write in turn', async () => {
    const storage = new MemoryStorage();
    const worker = createStore(storage);
    await worker.putDubOptions({ voice: 'Old', voiceMissingTold: 'Old' });
    const replies = await Promise.all([
      applyDubWrite(worker, { to: 'bg', type: 'dub-options', duck: 0.6 }),
      worker.putDubOptions({ on: true }),
      applyDubWrite(worker, { to: 'bg', type: 'dub-rate', rate: 1.2, voice: 'Linh' }),
      worker.putDubOptions({ voiceMissingTold: 'Old' }),
      applyDubWrite(worker, { to: 'bg', type: 'dub-options', voice: 'Linh' }),
    ]);
    expect(replies.every((r) => !('ok' in r) || r.ok)).toBe(true);
    expect(await worker.getDubOptions()).toEqual({
      on: true,
      duck: 0.6,
      rate: expect.any(Number),
      voice: 'Linh',
      rates: { Linh: 1.2 },
    });
  });

  it('a voice choice clears the missing voice note, and null goes back to the default voice', async () => {
    const worker = createStore(new MemoryStorage());
    await worker.putDubOptions({ voice: 'Gone', voiceMissingTold: 'Gone' });
    const reply = await applyDubWrite(worker, { to: 'bg', type: 'dub-options', voice: null });
    expect(reply.ok && reply.dub.voice).toBe(undefined);
    expect(reply.ok && reply.dub.voiceMissingTold).toBe(undefined);
  });

  it('refuses a malformed write and writes nothing', async () => {
    const worker = createStore(new MemoryStorage());
    const before = await worker.getDubOptions();
    expect(await applyDubWrite(worker, { to: 'bg', type: 'dub-rate', rate: Number.NaN })).toEqual({ ok: false });
    expect(await applyDubWrite(worker, { to: 'bg', type: 'dub-options', duck: Number.NaN })).toEqual({ ok: false });
    const bad = { to: 'bg', type: 'dub-options', voice: 3 } as unknown as Parameters<typeof applyDubWrite>[1];
    expect(await applyDubWrite(worker, bad)).toEqual({ ok: false });
    expect(await worker.getDubOptions()).toEqual(before);
  });
});

const A = 'https://www.douyin.com';
const B = 'https://www.youtube.com';

/** Permissions whose `contains` for `held` waits until `release` is called: the worker's reconcile, caught mid-way. */
class GatedPermissions extends FakePermissions {
  release!: () => void;
  private gate = new Promise<void>((resolve) => (this.release = resolve));
  constructor(private held: string) {
    super();
  }
  override async contains(p: { origins: string[] }): Promise<boolean> {
    if (p.origins.includes(this.held)) await this.gate;
    return super.contains(p);
  }
}

async function setup() {
  const storage = new MemoryStorage();
  const permissions = new GatedPermissions(originPattern(B));
  const scripting = new FakeScripting();
  // B was turned on earlier.
  permissions.granted.add(originPattern(B));
  await storage.set({ 'autoshow.origins': [B] });
  const worker = createAutoshow({ permissions, scripting, storage });
  return { storage, permissions, scripting, worker };
}

const ticks = async (n = 20) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe('auto-show list', () => {
  it('before: a grant from the popup during the worker reconcile is undone by it', async () => {
    const { storage, permissions, scripting, worker } = await setup();
    // The popup had its own module, with its own queue.
    const popup = createAutoshow({ permissions, scripting, storage });
    const reconciling = worker.reconcile();
    expect(await popup.grant(A)).toBe(true);
    permissions.release();
    await reconciling;
    // The reconcile read the list before the grant and wrote it back after: A is gone, and so is its registration.
    expect(await worker.list()).toEqual([B]);
    expect(scripting.scripts.has(scriptId(A))).toBe(false);
  });

  it('after: the popup asks for the permission and the worker applies the grant after its reconcile', async () => {
    const { storage, permissions, scripting, worker } = await setup();
    const sent: AutoshowWriteMsg[] = [];
    const popup = createAutoshowClient({
      permissions,
      storage,
      send: (msg) => {
        sent.push(msg);
        return applyAutoshowWrite(worker, msg);
      },
    });
    const reconciling = worker.reconcile();
    const granting = popup.grant(A);
    await ticks();
    permissions.release();
    await reconciling;
    expect(await granting).toBe(true);
    expect(sent).toEqual([{ to: 'bg', type: 'autoshow-grant', origin: A }]);
    expect(await popup.list()).toEqual([A, B]);
    expect(scripting.scripts.has(scriptId(A))).toBe(true);

    await popup.revoke(B);
    expect(await popup.list()).toEqual([A]);
    expect(permissions.granted.has(originPattern(B))).toBe(false);
    expect(scripting.scripts.has(scriptId(B))).toBe(false);
  });

  it('the worker adds nothing for an origin whose permission is not held, or a bad origin', async () => {
    const { permissions, scripting, worker } = await setup();
    permissions.release();
    expect(await applyAutoshowWrite(worker, { to: 'bg', type: 'autoshow-grant', origin: A })).toEqual({
      ok: true,
      on: false,
    });
    expect(await applyAutoshowWrite(worker, { to: 'bg', type: 'autoshow-grant', origin: 'https://*' })).toEqual({
      ok: false,
    });
    expect(await applyAutoshowWrite(worker, { to: 'bg', type: 'autoshow-grant', origin: `${A}/x` })).toEqual({
      ok: false,
    });
    expect(await worker.list()).toEqual([B]);
    expect(scripting.scripts.has(scriptId(A))).toBe(false);
  });

  it('a refused permission sends nothing to the worker', async () => {
    const { storage, permissions } = await setup();
    permissions.answer = 'deny';
    const sent: AutoshowWriteMsg[] = [];
    const popup = createAutoshowClient({
      permissions,
      storage,
      send: async (msg) => {
        sent.push(msg);
        return { ok: true, on: true };
      },
    });
    expect(await popup.grant(A)).toBe(false);
    expect(sent).toEqual([]);
  });

  it('asks for the permission before anything is awaited, inside the click', () => {
    const permissions = new FakePermissions();
    const popup = createAutoshowClient({
      permissions,
      storage: new MemoryStorage(),
      send: async () => ({ ok: true, on: true }),
    });
    void popup.grant(A);
    expect(permissions.requests).toEqual([[originPattern(A)]]);
  });
});
