import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { createOverlayController } from '../../lib/overlay';
import { createEpisodeFollower } from '../../lib/overlay-follow';
import { isOverlayMsg, type OverlayCuesMsg, type OverlayLookupMsg } from '../../lib/overlay-protocol';

/** How often the page URL is checked for a change of video (sites that change video without a reload). */
const FOLLOW_MS = 500;

/**
 * Translation overlay content script (A-06). Not listed in the manifest and no host permission is requested:
 * after the user clicks the extension action, the service worker injects it with the `activeTab` grant:
 *
 *   await chrome.scripting.executeScript({ target: { tabId }, files: ['content-scripts/overlay.js'] });
 *   await chrome.tabs.sendMessage(tabId, { type: 'overlay-cues', cues, region, cueLeadSeconds });
 *
 * Injecting twice is harmless (the second run does nothing). Message shapes: `lib/overlay-protocol.ts`.
 *
 * Once it has shown cues, it follows the page URL (lib/overlay-follow.ts): another video hides them and shows that
 * video's saved translation, if any. A full page reload ends the script; clicking the action shows them again.
 */
export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    const g = globalThis as { __hardsubOverlay?: boolean };
    if (g.__hardsubOverlay) return;
    g.__hardsubOverlay = true;

    const controller = createOverlayController();
    const follower = createEpisodeFollower({
      currentUrl: () => location.href,
      lookup: async (url) => {
        const msg: OverlayLookupMsg = { to: 'bg', type: 'overlay-lookup', url };
        return ((await browser.runtime.sendMessage(msg)) as OverlayCuesMsg | null | undefined) ?? null;
      },
      handle: (msg) => controller.handle(msg),
      overlayLost: () => !!controller.overlay && !controller.overlay.video.isConnected,
    });
    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (!isOverlayMsg(msg)) return;
      if (msg.type === 'overlay-cues') return void sendResponse(follower.show(msg));
      follower.removed();
      sendResponse(controller.handle(msg));
    };
    browser.runtime.onMessage.addListener(onMessage);
    // ctx.setInterval stops by itself when the extension is reloaded.
    ctx.setInterval(() => void follower.tick(), FOLLOW_MS);
    // The extension was reloaded or updated: this copy can no longer talk to it, so clean up fully.
    ctx.onInvalidated(() => {
      browser.runtime.onMessage.removeListener(onMessage);
      controller.dispose();
      g.__hardsubOverlay = false;
    });
  },
});
