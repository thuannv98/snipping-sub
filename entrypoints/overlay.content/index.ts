import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { createOverlayController } from '../../lib/overlay';
import { isOverlayMsg } from '../../lib/overlay-protocol';

/**
 * Translation overlay content script (A-06). Not listed in the manifest and no host permission is requested:
 * after the user clicks the extension action, the service worker injects it with the `activeTab` grant:
 *
 *   await chrome.scripting.executeScript({ target: { tabId }, files: ['content-scripts/overlay.js'] });
 *   await chrome.tabs.sendMessage(tabId, { type: 'overlay-cues', cues, region, cueLeadSeconds });
 *
 * Injecting twice is harmless (the second run does nothing). Message shapes: `lib/overlay-protocol.ts`.
 */
export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    const g = globalThis as { __hardsubOverlay?: boolean };
    if (g.__hardsubOverlay) return;
    g.__hardsubOverlay = true;

    const controller = createOverlayController();
    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (!isOverlayMsg(msg)) return;
      sendResponse(controller.handle(msg));
    };
    browser.runtime.onMessage.addListener(onMessage);
    // The extension was reloaded or updated: this copy can no longer talk to it, so clean up fully.
    ctx.onInvalidated(() => {
      browser.runtime.onMessage.removeListener(onMessage);
      controller.dispose();
      g.__hardsubOverlay = false;
    });
  },
});
