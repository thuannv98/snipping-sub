import { browser } from 'wxt/browser';
import type { RegionCancelMsg, RegionPickMsg, RegionPickResult } from './region-protocol';

/** Built path of `entrypoints/region.content/`. */
export const REGION_SCRIPT = '/content-scripts/region.js';

/**
 * Let the user pick the subtitle region on the page in `tabId`, from the popup (A-08) or the service worker (A-05).
 * Needs the `activeTab` grant for the tab (the user clicked the action or a command), like the overlay script.
 *
 * Resolves when the user accepts (the region is already saved for the page's origin) or cancels. It does not reject:
 * a page that cannot be scripted, a closed or navigated tab gives `{ ok: false, reason: 'unavailable' }`.
 *
 * The popup closes as soon as the user clicks the page, so a popup caller never sees this resolve: the content script
 * also sends a `region-picked` message (`lib/region-protocol.ts`) for the service worker to act on.
 */
export async function pickRegion(tabId: number): Promise<RegionPickResult> {
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: [REGION_SCRIPT] });
    const msg: RegionPickMsg = { type: 'region-pick' };
    const reply = (await browser.tabs.sendMessage(tabId, msg)) as RegionPickResult | undefined;
    return reply ?? { ok: false, reason: 'unavailable' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/** Stop a pick in progress in `tabId` (the pending `pickRegion` resolves with `cancelled`). */
export async function cancelRegionPick(tabId: number): Promise<void> {
  const msg: RegionCancelMsg = { type: 'region-cancel' };
  await browser.tabs.sendMessage(tabId, msg).catch(() => {});
}
