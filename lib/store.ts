// Persistent storage for episodes, subtitle regions, settings and API keys (A-03).
//
// Everything lives in chrome.storage.local, reached through the small StorageArea interface so tests can use an
// in-memory fake. Layout, one storage item per record:
//
//   episode:<episodeKey>   Episode
//   region:<origin>        RegionFrac
//   captionStyle:<origin>  CaptionStyle (C-11; absent means DEFAULT_CAPTION_STYLE)
//   settings.v1            Settings
//   settings.modelChosen   true when the user picked the model in settings.v1 themselves (C-07); see getSettings
//   apiKey:<provider>      string
//   translate.batchSize    number (advanced; absent means DEFAULT_BATCH_SIZE in lib/translate.ts)
//   translate.cast         false when the character table (B-05) is turned off (advanced; absent means on)
//   dub.v1                 DubOptions: dubbing on or off, the duck factor and the base speed (B-11; absent means
//                          off, 0.25, 1.65; a missing field takes its default); since C-06 also the chosen voice, the
//                          base speed per voice and the missing voice the user was told about. No migration: the
//                          old single `rate` is kept as the speed of every voice without its own entry.
//
// One item per episode (rather than one big array) keeps each write small and lets the service worker and the
// popup write different episodes at the same time without one overwriting the other. There is no separate index:
// listing and eviction read the episode items directly, so there is no shared record that can drift out of sync.
// With MAX_EPISODES at 50 and a few tens of KB per episode this stays well under the 10 MB storage.local quota.
//
// API keys sit under their own items. Only getKey returns one, and no error thrown here contains one.

import { sanitizeCaptionStyle } from './caption-layout';
import { clampBaseRate, DEFAULT_BASE_RATE } from './dub';
import { clampDuck, DEFAULT_DUCK } from './dub-driver';
import { sanitizeRates } from './dub-voice';
import type { DubOptions } from './overlay-protocol';
import type { CaptionStyle, Episode, RegionFrac, Settings } from './types';

/** The subset of chrome.storage.StorageArea the store uses. `browser.storage.local` satisfies it. */
export interface StorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export type Provider = Settings['provider'];

/** Most episodes kept. Provisional: the owner has not settled the number. */
export const MAX_EPISODES = 50;

/**
 * Gemini Flash-Lite preset in lib/llm.ts that the M1 and M2 acceptance runs used. It has no shutdown date yet
 * (docs/SPEC.md, B-10). Keep it the first Gemini preset in PRESETS, since picking the Gemini provider takes the first.
 */
export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/**
 * Earlier values of DEFAULT_MODEL. Settings written before C-07 always stored the model, so a stored model in this
 * list cannot be told apart from the default the user never touched: without the settings.modelChosen flag it is
 * read as "never chose" and follows DEFAULT_MODEL. When DEFAULT_MODEL changes again, add the old value here.
 */
export const PAST_DEFAULT_MODELS: readonly string[] = ['gemini-3.1-flash-lite'];

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  provider: 'gemini',
  model: DEFAULT_MODEL,
  scanRate: 8,
  sourceLang: 'zh-Hans',
  targetLang: 'vi',
  cueLeadSeconds: 0.2,
});

export const PROVIDERS: readonly Provider[] = ['gemini', 'anthropic', 'openai-compatible'];

const EPISODE_PREFIX = 'episode:';
const REGION_PREFIX = 'region:';
const STYLE_PREFIX = 'captionStyle:';
const SETTINGS_ITEM = 'settings.v1';
const MODEL_CHOSEN_ITEM = 'settings.modelChosen';
const KEY_PREFIX = 'apiKey:';
// Kept outside Settings: lib/types.ts is the shared data contract and stays unchanged in M2.
const BATCH_SIZE_ITEM = 'translate.batchSize';
const CAST_ITEM = 'translate.cast';
const DUB_ITEM = 'dub.v1';

/** Dubbing defaults (B-11): off, video at a quarter of the user's volume while a line is read, base speed 1.65 (DEFAULT_BASE_RATE). */
export const DEFAULT_DUB: Readonly<DubOptions> = Object.freeze({
  on: false,
  duck: DEFAULT_DUCK,
  rate: DEFAULT_BASE_RATE,
});

/**
 * Caption style (C-11) for a site with none stored: the look from before C-11. White text on a 62% black box, a
 * font size of 4.5% of the frame height, lines up to 90% of the frame width, placed next to the subtitle region.
 */
export const DEFAULT_CAPTION_STYLE: Readonly<CaptionStyle> = Object.freeze({
  maxWidth: 0.9,
  fontSize: 0.045,
  font: 'system',
  bold: false,
  color: '#ffffff',
  outlineColor: '#000000',
  outline: 0,
  background: '#000000',
  backgroundOpacity: 0.62,
  align: 'center',
});

/** Bounds of the advanced batch size setting (lines per translation call). */
export const BATCH_SIZE_MIN = 10;
export const BATCH_SIZE_MAX = 300;

/**
 * Stable key for the video at `url`, so the same video maps to the same episode whatever tracking params it has.
 * Douyin: `douyin:<id>` from `modal_id` or `/video/<id>`. YouTube: `youtube:<id>` from `v`, `youtu.be/<id>`,
 * `/shorts/<id>`, `/embed/<id>` or `/live/<id>`. Anything else: origin + path, without query or hash.
 * Throws TypeError for a string that is not an absolute URL.
 */
export function episodeKey(url: string): string {
  const u = new URL(url);
  const host = u.hostname;

  if (isHost(host, 'douyin.com')) {
    // modal_id names the video open over another page (feed, user page), so it wins over the path.
    const id = u.searchParams.get('modal_id') ?? u.pathname.match(/^\/video\/(\d+)/)?.[1];
    if (id && /^\d+$/.test(id)) return `douyin:${id}`;
  }

  if (isHost(host, 'youtube.com') || isHost(host, 'youtube-nocookie.com')) {
    const id = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/)?.[1];
    if (id) return `youtube:${id}`;
  }
  if (host === 'youtu.be') {
    const id = u.pathname.match(/^\/([\w-]+)/)?.[1];
    if (id) return `youtube:${id}`;
  }

  return u.origin + u.pathname;
}

function isHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

export interface Store {
  getEpisode(key: string): Promise<Episode | undefined>;
  /** Saves the episode under `episode.key`, then evicts the oldest by `scannedAt` beyond MAX_EPISODES. */
  putEpisode(episode: Episode): Promise<void>;
  /** All saved episodes, newest `scannedAt` first. */
  listEpisodes(): Promise<Episode[]>;
  deleteEpisode(key: string): Promise<void>;

  /** Region for the origin of `urlOrOrigin` (a page URL or an origin). */
  getRegion(urlOrOrigin: string): Promise<RegionFrac | undefined>;
  putRegion(urlOrOrigin: string, region: RegionFrac): Promise<void>;

  /** Caption style (C-11) for the origin of `urlOrOrigin`, or DEFAULT_CAPTION_STYLE when none is stored. */
  getCaptionStyle(urlOrOrigin: string): Promise<CaptionStyle>;
  /** Stores the style for the origin (cleaned up, see sanitizeCaptionStyle) and returns it; null goes back to the default. */
  putCaptionStyle(urlOrOrigin: string, style: CaptionStyle | null): Promise<CaptionStyle>;

  /**
   * Stored settings over DEFAULT_SETTINGS. Unknown or invalid stored fields are ignored. A Gemini model the user never
   * picked that is a past default (PAST_DEFAULT_MODELS) reads as the current DEFAULT_MODEL.
   */
  getSettings(): Promise<Settings>;
  /**
   * Merges `patch` into the current settings and returns the result. Only Settings fields are stored. A patch that
   * sets `model` without `provider` is the user picking a model, which is then kept across default changes. A patch
   * that sets `provider` (the popup then also sets that provider's first preset) clears that choice.
   */
  putSettings(patch: Partial<Settings>): Promise<Settings>;

  /** Lines per translation call chosen by the user, or undefined for the default. */
  getBatchSize(): Promise<number | undefined>;
  /**
   * Stores `size` rounded and clamped to BATCH_SIZE_MIN..BATCH_SIZE_MAX and returns what was stored. Undefined or a
   * value that is not a finite number goes back to the default (returns undefined).
   */
  putBatchSize(size: number | undefined): Promise<number | undefined>;

  /**
   * Whether to generate and send a character table before translating (B-05). Default false: the author's check on
   * 19/12/2026 found it no clearly better (some forms of address improved, others got worse), so it is opt-in.
   */
  getCastEnabled(): Promise<boolean>;
  putCastEnabled(on: boolean): Promise<void>;

  /** Dubbing options (B-11). */
  getDubOptions(): Promise<DubOptions>;
  /**
   * Merges `patch` (duck clamped to 0..1) and returns the result. `voice: undefined` (or '') clears the choice, and
   * `voiceMissingTold: undefined` the note that the user was told; `rates` replaces the whole map (see `putDubRate`).
   */
  putDubOptions(patch: Partial<DubOptions>): Promise<DubOptions>;
  /**
   * Stores the base speed of the voice named `voice` (C-06), clamped, and returns the options. Without a voice name
   * (no Vietnamese voice known) it sets the fallback `rate`.
   */
  putDubRate(rate: number, voice?: string): Promise<DubOptions>;

  getKey(provider: Provider): Promise<string | undefined>;
  /** Stores the trimmed key; an empty key removes it. */
  putKey(provider: Provider, key: string): Promise<void>;
}

/** In the extension: `createStore(browser.storage.local)`. In tests: `createStore(new MemoryStorage())`. */
export function createStore(area: StorageArea, maxEpisodes = MAX_EPISODES): Store {
  async function allEpisodes(): Promise<Episode[]> {
    const all = await area.get(null);
    return Object.entries(all)
      .filter(([k]) => k.startsWith(EPISODE_PREFIX))
      .map(([, v]) => v as Episode);
  }

  async function readSettings(): Promise<{ settings: Settings; modelChosen: boolean }> {
    const got = await area.get([SETTINGS_ITEM, MODEL_CHOSEN_ITEM]);
    const stored = got[SETTINGS_ITEM];
    const modelChosen = got[MODEL_CHOSEN_ITEM] === true;
    const settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(isObject(stored) ? stored : {}) });
    if (!modelChosen && settings.provider === 'gemini' && PAST_DEFAULT_MODELS.includes(settings.model)) {
      settings.model = DEFAULT_MODEL;
    }
    return { settings, modelChosen };
  }

  async function getSettings(): Promise<Settings> {
    return (await readSettings()).settings;
  }

  return {
    getSettings,

    async getEpisode(key) {
      const item = EPISODE_PREFIX + key;
      return (await area.get(item))[item] as Episode | undefined;
    },

    async putEpisode(episode) {
      if (!episode.key) throw new Error('Episode has no key');
      await area.set({ [EPISODE_PREFIX + episode.key]: episode });
      const others = (await allEpisodes()).filter((e) => e.key !== episode.key);
      const excess = others.length + 1 - maxEpisodes;
      if (excess <= 0) return;
      // Never evict the episode just written, even if its scannedAt is the oldest.
      const doomed = others.sort(byOldest).slice(0, excess);
      await area.remove(doomed.map((e) => EPISODE_PREFIX + e.key));
    },

    async listEpisodes() {
      return (await allEpisodes()).sort(byOldest).reverse();
    },

    async deleteEpisode(key) {
      await area.remove(EPISODE_PREFIX + key);
    },

    async getRegion(urlOrOrigin) {
      const item = REGION_PREFIX + new URL(urlOrOrigin).origin;
      return (await area.get(item))[item] as RegionFrac | undefined;
    },

    async putRegion(urlOrOrigin, region) {
      const { x, y, w, h } = region;
      const ok = [x, y, w, h].every(Number.isFinite) && x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1;
      if (!ok) throw new RangeError('Region must lie within 0..1 of the video box');
      await area.set({ [REGION_PREFIX + new URL(urlOrOrigin).origin]: { x, y, w, h } });
    },

    async getCaptionStyle(urlOrOrigin) {
      const item = STYLE_PREFIX + new URL(urlOrOrigin).origin;
      const stored = (await area.get(item))[item];
      return stored === undefined ? { ...DEFAULT_CAPTION_STYLE } : sanitizeCaptionStyle(stored, DEFAULT_CAPTION_STYLE);
    },

    async putCaptionStyle(urlOrOrigin, style) {
      const item = STYLE_PREFIX + new URL(urlOrOrigin).origin;
      if (style === null) {
        await area.remove(item);
        return { ...DEFAULT_CAPTION_STYLE };
      }
      const clean = sanitizeCaptionStyle(style, DEFAULT_CAPTION_STYLE);
      await area.set({ [item]: clean });
      return clean;
    },

    async putSettings(patch) {
      const { settings, modelChosen } = await readSettings();
      const next = sanitizeSettings({ ...settings, ...patch });
      const chosen = patch.provider !== undefined ? false : patch.model !== undefined ? true : modelChosen;
      // One write, so the flag never disagrees with the model it describes.
      await area.set({ [SETTINGS_ITEM]: next, [MODEL_CHOSEN_ITEM]: chosen });
      return next;
    },

    async getBatchSize() {
      const n = (await area.get(BATCH_SIZE_ITEM))[BATCH_SIZE_ITEM];
      return typeof n === 'number' && Number.isFinite(n) ? clampBatchSize(n) : undefined;
    },

    async putBatchSize(size) {
      if (typeof size !== 'number' || !Number.isFinite(size)) {
        await area.remove(BATCH_SIZE_ITEM);
        return undefined;
      }
      const n = clampBatchSize(size);
      await area.set({ [BATCH_SIZE_ITEM]: n });
      return n;
    },

    async getCastEnabled() {
      return (await area.get(CAST_ITEM))[CAST_ITEM] === true;
    },

    async putCastEnabled(on) {
      if (on) await area.set({ [CAST_ITEM]: true });
      else await area.remove(CAST_ITEM);
    },

    async getDubOptions() {
      return sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
    },

    async putDubOptions(patch) {
      const current = sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
      const next = sanitizeDub({ ...current, ...patch });
      await area.set({ [DUB_ITEM]: next });
      return next;
    },

    async putDubRate(rate, voice) {
      const current = sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
      const r = clampBaseRate(rate);
      const next = sanitizeDub(
        voice ? { ...current, rates: { ...current.rates, [voice]: r } } : { ...current, rate: r },
      );
      await area.set({ [DUB_ITEM]: next });
      return next;
    },

    async getKey(provider) {
      const item = KEY_PREFIX + checkProvider(provider);
      const key = (await area.get(item))[item];
      return typeof key === 'string' && key ? key : undefined;
    },

    async putKey(provider, key) {
      const item = KEY_PREFIX + checkProvider(provider);
      const trimmed = typeof key === 'string' ? key.trim() : '';
      try {
        if (trimmed) await area.set({ [item]: trimmed });
        else await area.remove(item);
      } catch {
        // Drop the original error: a storage backend could echo the value back in its message.
        throw new Error(`Could not save the API key for ${provider}`);
      }
    },
  };
}

function sanitizeDub(v: unknown): DubOptions {
  const o = isObject(v) ? v : {};
  const out: DubOptions = {
    on: o.on === true,
    duck: typeof o.duck === 'number' ? clampDuck(o.duck) : DEFAULT_DUCK,
    rate: clampBaseRate(o.rate),
  };
  if (typeof o.voice === 'string' && o.voice) out.voice = o.voice;
  const rates = sanitizeRates(o.rates);
  if (rates) out.rates = rates;
  if (typeof o.voiceMissingTold === 'string' && o.voiceMissingTold) out.voiceMissingTold = o.voiceMissingTold;
  return out;
}

function clampBatchSize(n: number): number {
  return Math.min(BATCH_SIZE_MAX, Math.max(BATCH_SIZE_MIN, Math.round(n)));
}

function byOldest(a: Episode, b: Episode): number {
  return a.scannedAt - b.scannedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function checkProvider(provider: Provider): Provider {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${String(provider)}`);
  return provider;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keeps only valid Settings fields, falling back to DEFAULT_SETTINGS. Anything else (an apiKey, say) is dropped. */
function sanitizeSettings(s: Record<string, unknown>): Settings {
  const d = DEFAULT_SETTINGS;
  const out: Settings = {
    provider: PROVIDERS.includes(s.provider as Provider) ? (s.provider as Provider) : d.provider,
    model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : d.model,
    scanRate: s.scanRate === 4 || s.scanRate === 8 ? s.scanRate : d.scanRate,
    sourceLang: s.sourceLang === 'zh-Hans' || s.sourceLang === 'en' ? s.sourceLang : d.sourceLang,
    targetLang: 'vi',
    cueLeadSeconds:
      typeof s.cueLeadSeconds === 'number' && Number.isFinite(s.cueLeadSeconds) ? s.cueLeadSeconds : d.cueLeadSeconds,
  };
  if (typeof s.baseUrl === 'string' && s.baseUrl.trim()) out.baseUrl = s.baseUrl.trim();
  return out;
}

/**
 * In-memory StorageArea for tests and tools. Values are JSON round-tripped like chrome.storage does, so callers
 * cannot mutate stored data through a reference and `undefined` fields disappear.
 */
export class MemoryStorage implements StorageArea {
  readonly data = new Map<string, string>();

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    const wanted = keys === null ? [...this.data.keys()] : typeof keys === 'string' ? [keys] : keys;
    const out: Record<string, unknown> = {};
    for (const k of wanted) {
      const v = this.data.get(k);
      if (v !== undefined) out[k] = JSON.parse(v);
    }
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) this.data.set(k, JSON.stringify(v));
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const k of typeof keys === 'string' ? [keys] : keys) this.data.delete(k);
  }
}
