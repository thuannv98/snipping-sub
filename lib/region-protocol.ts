import type { Store } from './store';
import type { JobState, RegionFrac } from './types';

/**
 * Messages for the subtitle region picker content script (`entrypoints/region.content/`). Callers normally use
 * `pickRegion(tabId)` from `lib/region-picker.ts`, which injects the script and sends `region-pick`.
 */

/**
 * Start picking on the page: dim it, let the user drag a rectangle, Enter accepts, Esc cancels. The reply arrives
 * when the user finishes, so it can take minutes. If the site already has a saved region it is drawn as the
 * starting selection: Enter keeps it, a new drag replaces it (this is the re-pick path).
 */
export interface RegionPickMsg {
  type: 'region-pick';
}

/**
 * Stop a pick in progress, as if the user pressed Esc (the pending `region-pick` gets `cancelled`). Replies
 * `{ ok: true }`. Harmless when nothing is in progress.
 */
export interface RegionCancelMsg {
  type: 'region-cancel';
}

export type RegionMsg = RegionPickMsg | RegionCancelMsg;

export type RegionPickFailure =
  /** The user pressed Esc, or `region-cancel` arrived. */
  | 'cancelled'
  /** A pick was already in progress on this page; that one carries on. */
  | 'busy'
  /** No visible video on the page, so there is nothing to pick on. A message was shown to the user. */
  | 'no-video'
  /** Writing to storage failed. A message was shown to the user. */
  | 'save-failed'
  /** The script could not be injected or the tab went away (navigation, closed tab, restricted page). */
  | 'unavailable'
  | 'bad-message';

/** Reply to `region-pick`. On success the region is already saved for `origin` (`store.getRegion(origin)`). */
export type RegionPickResult =
  { ok: true; region: RegionFrac; origin: string } | { ok: false; reason: RegionPickFailure };

/** Reply to `region-cancel`. */
export interface RegionCancelReply {
  ok: true;
}

/**
 * Sent by the content script with `runtime.sendMessage` when a pick ends, whatever the outcome, so the service worker
 * learns the result even when the caller is gone (the popup closes as soon as the user clicks the page).
 */
export interface RegionPickedMsg {
  type: 'region-picked';
  result: RegionPickResult;
}

export function isRegionMsg(m: unknown): m is RegionMsg {
  const t = (m as { type?: unknown } | null)?.type;
  return t === 'region-pick' || t === 'region-cancel';
}

export function isRegionPickedMsg(m: unknown): m is RegionPickedMsg {
  return (m as { type?: unknown } | null)?.type === 'region-picked';
}

/**
 * Should a `region-picked` from `tabId` put the job back to idle? Only when the pick succeeded and the job's last
 * state is the `no-region` error for that same tab: the popup then offers "Scan and translate" again.
 */
export function shouldResetAfterRegionPick(
  state: JobState,
  tabId: number | undefined,
  result: RegionPickResult,
): boolean {
  return (
    result.ok &&
    tabId !== undefined &&
    state.phase === 'error' &&
    state.error?.code === 'no-region' &&
    state.tabId === tabId
  );
}

/**
 * Region reads and writes of the picker content script, applied by the service worker. Content scripts never touch
 * chrome.storage (rule 1: storage.local holds the API key and is locked to trusted contexts at start-up), so the picker
 * asks the worker for the one thing it needs, the region of its own page's site.
 *
 *   content script -> SW   chrome.runtime.sendMessage(RegionStoreMsg)   reply: RegionGetReply | RegionPutReply
 *
 * The messages carry no URL: the worker takes the page from `sender` (`MessageSender.url` of the top frame, else
 * `sender.tab.url`), so a page cannot read or write another site's region through them.
 */
export type RegionStoreMsg = { to: 'bg' } & ({ type: 'region-get' } | { type: 'region-put'; region: RegionFrac });

/** Reply to `region-get`: the saved region for the sender's site, null when none (or the page is unknown). */
export interface RegionGetReply {
  region: RegionFrac | null;
}

/** Reply to `region-put`. `ok: false` when the region is invalid, the page unknown, or the write failed. */
export interface RegionPutReply {
  ok: boolean;
}

export function isRegionStoreMsg(m: unknown): m is RegionStoreMsg {
  const o = m as { to?: unknown; type?: unknown } | null;
  return o?.to === 'bg' && (o.type === 'region-get' || o.type === 'region-put');
}

/** Applies a RegionStoreMsg for the page at `pageUrl` (from the sender, never the message). Never throws. */
export async function applyRegionStoreMsg(
  store: Pick<Store, 'getRegion' | 'putRegion'>,
  pageUrl: string | undefined,
  msg: RegionStoreMsg,
): Promise<RegionGetReply | RegionPutReply> {
  if (msg.type === 'region-get') {
    if (!pageUrl) return { region: null };
    return { region: (await store.getRegion(pageUrl).catch(() => undefined)) ?? null };
  }
  if (!pageUrl) return { ok: false };
  try {
    await store.putRegion(pageUrl, msg.region);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
