// Welcome page on first install (C-08): opened once on install, never on an update.

import { describe, expect, it, vi } from 'vitest';
import { MemoryStorage } from '../../lib/store';
import { WELCOME_SHOWN_KEY, welcomeOnInstalled } from '../../lib/welcome';

function setup() {
  const storage = new MemoryStorage();
  const open = vi.fn(async () => {});
  // Same shape as the background listener: every onInstalled event goes through welcomeOnInstalled.
  const fire = (reason: string) => welcomeOnInstalled({ reason }, { storage, open });
  return { storage, open, fire };
}

describe('welcome page on install', () => {
  it('opens exactly once on first install', async () => {
    const { storage, open, fire } = setup();
    expect(await fire('install')).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await storage.get(WELCOME_SHOWN_KEY)).toEqual({ [WELCOME_SHOWN_KEY]: true });
    // An install event delivered again (worker restart, a duplicate) does not open a second tab.
    expect(await fire('install')).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not open again on an extension update, a browser update or a shared module update', async () => {
    const { open, fire } = setup();
    await fire('install');
    for (const reason of ['update', 'chrome_update', 'shared_module_update']) expect(await fire(reason)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not open for users updating from a build that had no welcome page', async () => {
    // They installed before C-08, so the flag was never set: only the install reason may open it.
    const { open, fire } = setup();
    expect(await fire('update')).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
