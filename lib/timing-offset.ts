import type { Store } from './store';
import type { Episode } from './types';

/**
 * Per-episode timing offset (`Episode.offsetMs`). Imported subtitle files are often early or late by a constant amount,
 * and a scanned episode watched on a re-upload with a different intro is too. The stored cue times never change: the
 * offset is applied where a cue is looked up for the video clock (folded into the overlay's lead, which the dubbing
 * reads too) and where a file is exported (lib/subtitle-file.ts).
 *
 * Positive: every cue shows that much later on the video clock ("muộn hơn"). Negative: earlier ("sớm hơn").
 * Absent means 0, so episodes saved before the field existed need no migration.
 */

/** Largest offset either way: ten minutes, far beyond any intro, so a stuck button cannot run away. */
export const MAX_OFFSET_MS = 10 * 60 * 1000;

/** The popup's step buttons, in milliseconds. */
export const OFFSET_STEPS_MS = [100, 500] as const;

/** A stored or requested offset made safe: whole milliseconds within ±MAX_OFFSET_MS; anything unusable reads as 0. */
export function sanitizeOffsetMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const ms = Math.round(Math.min(MAX_OFFSET_MS, Math.max(-MAX_OFFSET_MS, value)));
  return ms === 0 ? 0 : ms; // never -0
}

/** The episode's offset in milliseconds; 0 when it has none. */
export function episodeOffsetMs(episode: Pick<Episode, 'offsetMs'> | undefined): number {
  return sanitizeOffsetMs(episode?.offsetMs);
}

/**
 * The lead the overlay and the dubbing use (`OverlayCuesMsg.cueLeadSeconds`): they look up the cue at
 * `video.currentTime + lead`. A cue shifted later by the offset is found by looking up earlier, hence the minus.
 */
export function leadWithOffset(cueLeadSeconds: number, episode: Pick<Episode, 'offsetMs'> | undefined): number {
  return cueLeadSeconds - episodeOffsetMs(episode) / 1000;
}

/** A change of offset: by a step (`deltaMs`), or back to 0 (`reset`). */
export type OffsetChange = { deltaMs: number } | { reset: true };

/** The offset after `change`, from `current`. Pure. */
export function nextOffsetMs(current: number, change: OffsetChange): number {
  if ('reset' in change) return 0;
  return sanitizeOffsetMs(sanitizeOffsetMs(current) + sanitizeOffsetMs(change.deltaMs));
}

/**
 * Applies `change` to the stored episode `key`, in the store's serialised queue (`updateEpisode`), so it merges with a
 * translation batch or a hand edit made at the same time. A zero offset removes the field. Resolves with the offset now
 * stored, or undefined when no episode is saved under `key`. The only place that writes `offsetMs`.
 */
export async function setEpisodeOffset(
  store: Pick<Store, 'updateEpisode'>,
  key: string,
  change: OffsetChange,
): Promise<number | undefined> {
  const stored = await store.updateEpisode(key, (episode) => {
    if (!episode) return undefined;
    const next = nextOffsetMs(episodeOffsetMs(episode), change);
    if (next === episode.offsetMs || (!next && episode.offsetMs === undefined)) return undefined; // nothing to write
    const { offsetMs: _old, ...rest } = episode;
    return next ? { ...rest, offsetMs: next } : rest;
  });
  return stored ? episodeOffsetMs(stored) : undefined;
}

// ---------- Popup -> service worker ----------

/**
 * Popup -> service worker: change the timing offset of the episode shown in tab `tabId`, then send the overlay there
 * (if it runs) its cues again with the new lead, so the change shows at once without a reload. Reply:
 * `EpisodeOffsetReply`.
 */
export interface EpisodeOffsetMsg {
  to: 'bg';
  type: 'episode-offset';
  tabId: number;
  deltaMs?: number;
  reset?: boolean;
}

export function isEpisodeOffsetMsg(m: unknown): m is EpisodeOffsetMsg {
  const o = m as { to?: unknown; type?: unknown; tabId?: unknown; deltaMs?: unknown; reset?: unknown } | null;
  return (
    o?.to === 'bg' &&
    o.type === 'episode-offset' &&
    typeof o.tabId === 'number' &&
    (o.reset === true || (typeof o.deltaMs === 'number' && Number.isFinite(o.deltaMs)))
  );
}

/** `ok`: stored, `offsetMs` is the new value. `no-episode`: nothing saved for the tab's video. `unavailable`: no tab. */
export interface EpisodeOffsetReply {
  result: 'ok' | 'no-episode' | 'unavailable';
  offsetMs?: number;
}

/** What `changeEpisodeOffset` needs from the service worker. */
export interface EpisodeOffsetDeps {
  store: Pick<Store, 'updateEpisode'>;
  /** The tab's URL, or undefined when it cannot be read. */
  tabUrl(tabId: number): Promise<string | undefined>;
  /** The episode key for a page URL (`episodeKey` in lib/store.ts); throws for a URL that has none. */
  keyOf(url: string): string;
  /** Sends the overlay in `tabId`, if it runs there, the saved cues for `url` again. Must not inject anything. */
  refresh(tabId: number, url: string): Promise<void>;
}

/** Handles `episode-offset`. Never throws. */
export async function changeEpisodeOffset(msg: EpisodeOffsetMsg, deps: EpisodeOffsetDeps): Promise<EpisodeOffsetReply> {
  const url = await deps.tabUrl(msg.tabId).catch(() => undefined);
  if (!url) return { result: 'unavailable' };
  let key: string;
  try {
    key = deps.keyOf(url);
  } catch {
    return { result: 'no-episode' };
  }
  const change: OffsetChange = msg.reset ? { reset: true } : { deltaMs: msg.deltaMs ?? 0 };
  const offsetMs = await setEpisodeOffset(deps.store, key, change).catch(() => undefined);
  if (offsetMs === undefined) return { result: 'no-episode' };
  await deps.refresh(msg.tabId, url).catch(() => {});
  return { result: 'ok', offsetMs };
}

/** The offset as the popup shows it, in seconds with a decimal comma and a sign: "+0,3 s", "-1,5 s", "0 s". */
export function formatOffset(ms: number): string {
  const v = sanitizeOffsetMs(ms);
  if (!v) return '0 s';
  const s = (Math.abs(v) / 1000).toFixed(Math.abs(v) % 100 ? 2 : 1).replace('.', ',');
  return `${v > 0 ? '+' : '-'}${s} s`;
}
