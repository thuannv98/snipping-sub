import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { isRegionMsg, type RegionPickedMsg } from '../../lib/region-protocol';
import { createRegionController } from '../../lib/region-ui';
import { createStore } from '../../lib/store';

/**
 * Subtitle region picker content script (A-07). Not listed in the manifest and no host permission is requested:
 * it is injected on demand with the `activeTab` grant, through `pickRegion(tabId)` in `lib/region-picker.ts`.
 *
 * Injecting twice is harmless (the second run does nothing). Message shapes: `lib/region-protocol.ts`.
 */
export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    const g = globalThis as { __hardsubRegion?: boolean };
    if (g.__hardsubRegion) return;
    g.__hardsubRegion = true;

    const store = createStore(browser.storage.local);
    const controller = createRegionController(
      {
        load: () => store.getRegion(location.href),
        save: (region) => store.putRegion(location.href, region),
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
