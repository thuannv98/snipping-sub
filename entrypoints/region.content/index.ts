import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  isRegionMsg,
  type RegionGetReply,
  type RegionPickedMsg,
  type RegionPutReply,
  type RegionStoreMsg,
} from '../../lib/region-protocol';
import { createRegionController } from '../../lib/region-ui';

/**
 * Subtitle region picker content script (A-07). Not listed in the manifest and no host permission is requested:
 * it is injected on demand with the `activeTab` grant, through `pickRegion(tabId)` in `lib/region-picker.ts`.
 *
 * Injecting twice is harmless (the second run does nothing). Message shapes: `lib/region-protocol.ts`.
 *
 * It never touches chrome.storage (rule 1: storage.local, which holds the API key, is locked to trusted contexts). The
 * saved region is read and written by the service worker (`region-get`, `region-put`), for the site the worker sees
 * this page on. Keep it that way: tests/e2e/extension.spec.ts fails a build whose content scripts contain the store.
 */
export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    const g = globalThis as { __hardsubRegion?: boolean };
    if (g.__hardsubRegion) return;
    g.__hardsubRegion = true;

    const ask = <R>(msg: RegionStoreMsg) => browser.runtime.sendMessage(msg) as Promise<R | undefined>;
    const controller = createRegionController(
      {
        load: async () => (await ask<RegionGetReply>({ to: 'bg', type: 'region-get' }))?.region ?? undefined,
        save: async (region) => {
          const reply = await ask<RegionPutReply>({ to: 'bg', type: 'region-put', region });
          if (!reply?.ok) throw new Error('The service worker did not save the region');
        },
      },
      location.href,
      (result) => {
        // Also tell the service worker: the caller may be gone (the popup closes when the user clicks the page).
        const msg: RegionPickedMsg = { type: 'region-picked', result };
        browser.runtime.sendMessage(msg).catch(() => {
          // Nobody is listening; the region is saved either way.
        });
      },
    );
    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (!isRegionMsg(msg)) return;
      void controller.handle(msg).then(sendResponse);
      return true; // the reply comes when the user finishes picking
    };
    browser.runtime.onMessage.addListener(onMessage);
    // The extension was reloaded or updated: this copy can no longer talk to it, so clean up fully.
    ctx.onInvalidated(() => {
      browser.runtime.onMessage.removeListener(onMessage);
      controller.dispose();
      g.__hardsubRegion = false;
    });
  },
});
