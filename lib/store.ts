// Persistent storage for episodes, subtitle regions, settings and API keys (A-03).
//
// Everything lives in chrome.storage.local, reached through the small StorageArea interface so tests can use an
// in-memory fake. Layout, one storage item per record:
//
//   episode:<episodeKey>   Episode
//   region:<origin>        RegionFrac
//   captionStyle:<origin>  CaptionStyle (C-11; absent means DEFAULT_CAPTION_STYLE)
//   glossary:<origin>      GlossaryEntry[] (lib/glossary.ts): the user's glossary for one site (absent means empty)
//   glossary.shared        GlossaryEntry[]: the glossary every site uses under its own (absent means empty)
//   settings.v1            Settings
//   settings.modelChosen   true when the user picked the model in settings.v1 themselves (C-07); see getSettings
//   settings.byProvider    { [provider]: { model, modelChosen?, baseUrl? } }: what each provider last had while it was
//                          not the active one, restored when the user switches back (absent means the defaults)
//   apiKey:<provider>      string
//   apiKeyOrigin:<provider> origin (`https://host[:port]`) of the server the key was saved for. getKey only returns a
//                          key when the server a call would go to has this origin (rule 1). A key stored before this
//                          item existed is bound on first access, see bindLegacyKeys.
//   translate.batchSize    number (advanced; absent means DEFAULT_BATCH_SIZE in lib/translate.ts)
//   translate.cast         false when the character table (B-05) is turned off (advanced; absent means on)
//   ocr.backend            'wasm' when the user chose CPU only for OCR (advanced; absent means 'auto', see
//                          lib/ocr-backend.ts). Read by lib/scan-driver.ts when a scan starts OCR.
//   ocr.gpuFailure         GpuFailure: WebGPU failed on this machine (start-up check or mid-scan) and is skipped until
//                          the extension version changes; written by lib/scan-driver.ts, cleared by putOcrBackend('auto')
//   dub.v1                 DubOptions: dubbing on or off, the duck factor and the base speed (B-11; absent means
//                          off, 0.25, 1.65; a missing field takes its default); since C-06 also the chosen voice, the
//                          base speed per voice and the missing voice the user was told about. No migration: the
//                          old single `rate` is kept as the speed of every voice without its own entry.
//                          Written by the service worker only, one write at a time (lib/popup-write.ts).
//
// One item per episode (rather than one big array) keeps each write small. Writes to one episode go through
// `updateEpisode`, a read-change-write serialised within the store, so the job's batch saves and a hand edit made
// meanwhile cannot drop each other. The queue is per store, so per JavaScript context: the service worker is the only
// context that writes episodes. The popup and the import page send their writes to it (lib/episode-write.ts). There is no separate index: listing and eviction read the episode items directly,
// so there is no shared record that can drift out of sync; eviction runs only when a write creates an episode item.
// MAX_EPISODES counts every episode item: scanned, imported, and with or without a retranslation draft (the draft
// sits inside its episode's item and roughly doubles it until the retranslation ends).
//
// Size: the manifest has no `unlimitedStorage`, so storage.local holds 10 MB (Chrome counts each item as its key plus
// its JSON value). A cue is about 150 to 250 bytes of JSON with its translation (Chinese source text is 3 bytes a
// character in UTF-8), so a 20-minute episode with ~400 lines is ~60 to 100 KB, and a 45-minute one ~150 to 250 KB;
// a retranslation draft roughly doubles that. Fifty long episodes can therefore pass 10 MB. When a write of an
// episode hits the quota, `updateEpisode` evicts the least recently written other episodes (never the one written,
// never one `inUse` names) until it fits, a bounded number of times, then throws StorageFullError.
//
// API keys sit under their own items. Only getKey returns one, and no error thrown here contains one. A key is bound
// to the origin it was saved for, so a later change of base URL (or provider memory) can never send it elsewhere.

import { sanitizeCaptionStyle } from './caption-layout';
import { clampBaseRate, DEFAULT_BASE_RATE } from './dub';
import { PRESETS } from './llm';
import { clampDuck, DEFAULT_DUCK } from './dub-driver';
import { sanitizeRates } from './dub-voice';
import {
  GPU_FAILURE_ITEM,
  OCR_BACKEND_ITEM,
  sanitizeGpuFailure,
  sanitizeOcrBackend,
  type GpuFailure,
  type OcrBackendChoice,
} from './ocr-backend';
import type { DubOptions } from './overlay-protocol';
import { GLOSSARY_MAX_ENTRIES, mergeGlossaries, sanitizeGlossary, type GlossaryEntry } from './glossary';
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
const KEY_ORIGIN_PREFIX = 'apiKeyOrigin:';
const BY_PROVIDER_ITEM = 'settings.byProvider';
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
 * Query parameters that never name the video, dropped from the key of the origin + path rule (see episodeKey):
 * campaign and click ids added by ad and analytics tools, share and referral markers that sites (Douyin, Bilibili,
 * YouTube, Instagram, Facebook) add to copied links, session ids, and start-time parameters (`t`, `start`), which name a
 * moment in a video rather than the video. Matched without regard to case. Keep this list conservative: a parameter
 * wrongly listed here merges two videos into one episode again, which is the bug this rule exists to avoid; a
 * parameter missing from it only costs a second scan of the same video.
 */
const NOISE_PARAMS: ReadonlySet<string> = new Set([
  // Click and campaign ids.
  'fbclid',
  'gclid',
  'gclsrc',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'twclid',
  'ttclid',
  'igshid',
  'igsh',
  'mc_cid',
  'mc_eid',
  '_ga',
  '_gl',
  // Share and referral markers.
  'si',
  'feature',
  'spm',
  'spm_id_from',
  'vd_source',
  'from',
  'ref',
  'ref_src',
  'ref_url',
  'referrer',
  'previous_page',
  'enter_from',
  'enter_method',
  'is_from_webapp',
  'sender_device',
  'unique_k',
  'bbid',
  // Session ids.
  'sessionid',
  'session_id',
  // Start time.
  't',
  'start',
  'time_continue',
]);
/** Prefixes of noise parameters: `utm_source`, `share_source`, `share_session_id` and the like. */
const NOISE_PREFIXES: readonly string[] = ['utm_', 'share_'];

function isNoiseParam(name: string): boolean {
  const n = name.toLowerCase();
  return NOISE_PARAMS.has(n) || NOISE_PREFIXES.some((p) => n.startsWith(p));
}

/** `?` + the parameters that may name the video, sorted by name then value; '' when none is left. */
function videoQuery(params: URLSearchParams): string {
  const kept = [...params].filter(([name]) => !isNoiseParam(name));
  if (!kept.length) return '';
  kept.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  return '?' + new URLSearchParams(kept).toString();
}

/**
 * Stable key for the video at `url`, so the same video maps to the same episode whatever tracking params it has.
 * Douyin: `douyin:<id>` from `modal_id` or `/video/<id>`. YouTube: `youtube:<id>` from `v`, `youtu.be/<id>`,
 * `/shorts/<id>`, `/embed/<id>` or `/live/<id>`. Anything else: origin + path + the query without noise parameters
 * (NOISE_PARAMS), sorted, so `/play?vid=1` and `/play?vid=2` are two episodes and parameter order does not matter. The
 * hash is dropped. Until December 2026 this rule dropped the whole query; see legacyEpisodeKey for those episodes.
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

  return u.origin + u.pathname + videoQuery(u.searchParams);
}

/**
 * The key the old origin + path rule gave the video whose key is `key` (the key without its query), or undefined when
 * the old rule gave the same key or another rule (Douyin, YouTube id) made it. An episode saved under that key may
 * belong to this video, or to another video on the same page path: see `getEpisode`.
 */
export function legacyEpisodeKey(key: string): string | undefined {
  if (/^(douyin|youtube):/.test(key)) return undefined;
  const q = key.indexOf('?');
  return q > 0 ? key.slice(0, q) : undefined;
}

/**
 * Has an episode saved under a legacy key (`legacyEpisodeKey`) been scanned on the video named `key`? Only when its
 * own `url`, the page it was scanned or imported on, gives `key` under the current rule. An episode scanned on
 * `/play?vid=1` is thus found again at `/play?vid=1`, and never shown at `/play?vid=2`. One scanned on a URL with no
 * meaningful query (`/play`) is ambiguous: nothing says which `?vid=` it was, so it is not shown on any of them.
 */
function legacyMatches(episode: Episode, key: string): boolean {
  try {
    return typeof episode.url === 'string' && episodeKey(episode.url) === key;
  } catch {
    return false;
  }
}

/**
 * When the episode was last written by a scan, an import or a translation batch: what eviction counts, so the episode
 * a run is translating (or retranslating) is never the "oldest" one, whatever its scan date. Hand edits do not count.
 */
function lastWritten(e: Episode): number {
  return Math.max(e.scannedAt || 0, e.translation?.at ?? 0, e.retranslation?.translation?.at ?? 0);
}

/**
 * Change for `Store.updateEpisode`: gets what is stored now (undefined when nothing is), returns the episode to store,
 * `null` to delete it, or `undefined` to leave storage as it is. Synchronous, so nothing else can run in between.
 */
export type EpisodeUpdate = (current: Episode | undefined) => Episode | null | undefined;

function isHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

export interface Store {
  /**
   * The episode saved under `key`. With none, an episode saved under the old rule's key (`legacyEpisodeKey`) whose own
   * URL names this same video, returned with `key` as its key (it moves there on its next write).
   */
  getEpisode(key: string): Promise<Episode | undefined>;
  /**
   * Read, change and write one episode, serialised with every other episode write made through this store (one queue
   * per store, so per JS context). `change` sees what is stored at that moment, read again inside the queue, never a
   * copy the caller held. Only the service worker calls this: a store in another context would have its own queue, and
   * its write could land between this read and write (pages send lib/episode-write.ts messages instead). Resolves with
   * what is stored for `key` afterwards. A new episode can evict others beyond MAX_EPISODES, least recently written
   * first, inside the same queue; an episode moved from its legacy key is written under `key` and its old item removed.
   * A write storage.local refuses for its quota evicts other episodes until it fits (see setWithRoom), else rejects
   * with StorageFullError and leaves what was stored for `key` as it was.
   */
  updateEpisode(key: string, change: EpisodeUpdate): Promise<Episode | undefined>;
  /** Saves the episode under `episode.key` (through `updateEpisode`, replacing what is there). */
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
  /**
   * Makes `provider` the active one. The model (and whether the user chose it) and base URL of the provider left are
   * remembered, and those last remembered for `provider` come back; with none remembered, its first preset model and
   * no base URL. Returns the new settings.
   */
  switchProvider(provider: Provider): Promise<Settings>;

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

  /** "Đọc chữ bằng" (advanced): `auto` (WebGPU when it works, the default) or `wasm` (CPU only). */
  getOcrBackend(): Promise<OcrBackendChoice>;
  /**
   * Stores the choice; it applies when the next scan starts OCR. Choosing `auto` also forgets a remembered WebGPU
   * failure (`getGpuFailure`), so the next scan tries WebGPU again.
   */
  putOcrBackend(choice: OcrBackendChoice): Promise<void>;
  /** WebGPU failed on this machine and later scans skip it (lib/ocr-backend.ts `planBackend`), or undefined. */
  getGpuFailure(): Promise<GpuFailure | undefined>;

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

  /**
   * The key for `provider`, only if it was saved for the origin of `baseUrl`. Without `baseUrl`: the server the
   * stored settings send that provider's calls to (`resolveBaseUrl`). A key saved for another server, or a base URL
   * that does not parse, gives undefined: the key is never handed out for a server it was not entered for.
   */
  getKey(provider: Provider, baseUrl?: string): Promise<string | undefined>;
  /** Like getKey, but says only whether a key is usable, and for which origin one was saved. Never the key. */
  keyState(provider: Provider, baseUrl?: string): Promise<KeyState>;
  /**
   * Stores the trimmed key, bound to the origin of `baseUrl` (default: where the stored settings send that provider's
   * calls); an empty key removes it.
   */
  putKey(provider: Provider, key: string, baseUrl?: string): Promise<void>;

  // ---------- Glossary (lib/glossary.ts) ----------

  /** The glossary saved for the origin of `urlOrOrigin`, or the shared one when it is null. Empty when none is saved. */
  getGlossary(urlOrOrigin: string | null): Promise<GlossaryEntry[]>;
  /**
   * Saves `entries` (checked again, see sanitizeGlossary) for the origin of `urlOrOrigin`, or as the shared glossary
   * when it is null, and returns what was saved. An empty list removes the item. Throws GlossaryLimitError for a site
   * with no glossary yet when MAX_GLOSSARY_SITES sites already have one: user data is never evicted to make room.
   */
  putGlossary(urlOrOrigin: string | null, entries: readonly GlossaryEntry[]): Promise<GlossaryEntry[]>;
  /** What a translation on the page `urlOrOrigin` uses: the shared glossary with the site's on top (site wins). */
  getGlossaryFor(urlOrOrigin: string): Promise<GlossaryEntry[]>;
}

/**
 * Most sites with their own glossary. With GLOSSARY_MAX_ENTRIES short entries each (lib/glossary.ts caps the text form
 * at 20,000 characters) this bounds all glossaries to about 1 MB of the 10 MB storage.local quota.
 */
export const MAX_GLOSSARY_SITES = 50;

/**
 * Thrown by `updateEpisode` (and so `putEpisode`) when the episode does not fit in storage.local even after evicting
 * every other episode it may evict. Nothing was written for that episode.
 */
export class StorageFullError extends Error {
  constructor(
    /** Episodes evicted while trying (they stay deleted). */
    readonly evicted: number,
  ) {
    super(`Storage is full: the episode does not fit even after evicting ${evicted} other episode(s)`);
    this.name = 'StorageFullError';
  }
}

/** Is `e` chrome.storage refusing a write for its byte quota (`QUOTA_BYTES`, `QUOTA_BYTES_PER_ITEM`)? */
export function isQuotaError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /QUOTA_BYTES|quota/i.test(msg);
}

/** Attempts at writing one episode after a quota error, each after a round of eviction. */
export const QUOTA_RETRIES = 5;

/** Bytes Chrome counts for one item: its key plus its JSON value, in UTF-8. */
export function itemBytes(key: string, value: unknown): number {
  return new TextEncoder().encode(key + JSON.stringify(value)).length;
}

export interface StoreOptions {
  /** Most episodes kept (MAX_EPISODES). */
  maxEpisodes?: number;
  /**
   * Episode keys a running job is writing: never evicted, neither for MAX_EPISODES nor for the byte quota. Read inside
   * the episode queue, before each eviction.
   */
  inUse?: () => Promise<readonly string[]> | readonly string[];
  /** Told the keys evicted to make room after a quota error (not those evicted for MAX_EPISODES). Must not throw. */
  onQuotaEvict?: (keys: string[]) => void;
}

/** Thrown by `putGlossary` when a new site would go past MAX_GLOSSARY_SITES. */
export class GlossaryLimitError extends Error {
  constructor() {
    super(`At most ${MAX_GLOSSARY_SITES} sites can have their own glossary`);
    this.name = 'GlossaryLimitError';
  }
}

/**
 * Whether a key can be used for a server: `none` (no key saved), `ok`, or `other-server` (a key is saved, for
 * `savedFor`, but the calls would go to `target`). Origins only; never the key.
 */
export interface KeyState {
  status: 'none' | 'ok' | 'other-server';
  savedFor?: string;
  target?: string;
}

/** What a provider had when the user switched away from it. */
interface ProviderMemory {
  model?: string;
  modelChosen?: boolean;
  baseUrl?: string;
}

type ByProvider = Partial<Record<Provider, ProviderMemory>>;

/** The lib/llm.ts provider id of a Settings provider (same as toLlmProvider in lib/translate.ts). */
function llmProviderOf(provider: Provider): 'gemini' | 'anthropic' | 'openai' {
  return provider === 'openai-compatible' ? 'openai' : provider;
}

/**
 * The base URL calls for `settings` go to: the user's base URL, else the preset of the model, else the provider's
 * first preset (`https://api.openai.com/v1` for OpenAI or compatible). Used by translation, the key test and the key
 * binding alike, so all three agree on the server.
 */
export function resolveBaseUrl(settings: Pick<Settings, 'provider' | 'model' | 'baseUrl'>): string {
  const provider = llmProviderOf(settings.provider);
  const preset = PRESETS.find((p) => p.provider === provider && p.model === settings.model);
  return settings.baseUrl || preset?.baseUrl || PRESETS.find((p) => p.provider === provider)!.baseUrl;
}

/** The origin of `url`, or undefined when it does not parse. */
export function originOf(url: string): string | undefined {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== 'null' ? origin : undefined;
  } catch {
    return undefined;
  }
}

/** First preset model of `provider`, or undefined (OpenAI or compatible has none: the user types the model). */
function firstPresetModel(provider: Provider): string | undefined {
  const llm = llmProviderOf(provider);
  return PRESETS.find((p) => p.provider === llm && p.model)?.model;
}

/** In the extension: `createStore(browser.storage.local)`. In tests: `createStore(new MemoryStorage())`. */
export function createStore(area: StorageArea, options: number | StoreOptions = {}): Store {
  const opts: StoreOptions = typeof options === 'number' ? { maxEpisodes: options } : options;
  const maxEpisodes = opts.maxEpisodes ?? MAX_EPISODES;

  /** Item keys that eviction must leave alone: `keep` (and its legacy key) and every episode a running job writes. */
  async function protectedItems(keep: string): Promise<Set<string>> {
    const busy = (await Promise.resolve(opts.inUse?.()).catch(() => undefined)) ?? [];
    const keys = [keep, ...busy].flatMap((k) => {
      const legacy = legacyEpisodeKey(k);
      return legacy ? [k, legacy] : [k];
    });
    return new Set(keys.map((k) => EPISODE_PREFIX + k));
  }

  async function allEpisodes(): Promise<Episode[]> {
    const all = await area.get(null);
    return Object.entries(all)
      .filter(([k]) => k.startsWith(EPISODE_PREFIX))
      .map(([, v]) => v as Episode);
  }

  /** Tail of the queue every episode write of this store goes through, in order. */
  let episodeWrites: Promise<unknown> = Promise.resolve();

  function serialised<T>(task: () => Promise<T>): Promise<T> {
    const run = episodeWrites.then(task);
    episodeWrites = run.catch(() => {});
    return run;
  }

  /**
   * Tail of the queue dub.v1 writes go through. The service worker is their only writer (lib/popup-write.ts), and its
   * own writers (turning dubbing on or off, the missing voice note, the popup's changes) must not interleave either.
   */
  let dubWrites: Promise<unknown> = Promise.resolve();

  function dubSerialised<T>(task: () => Promise<T>): Promise<T> {
    const run = dubWrites.then(task);
    dubWrites = run.catch(() => {});
    return run;
  }

  /** The episode for `key` (see getEpisode), and the legacy key it was found under, if any. One storage read. */
  async function readEpisode(key: string): Promise<{ episode?: Episode; legacy?: string }> {
    const item = EPISODE_PREFIX + key;
    const legacy = legacyEpisodeKey(key);
    const got = await area.get(legacy ? [item, EPISODE_PREFIX + legacy] : item);
    const own = got[item] as Episode | undefined;
    if (own) return { episode: own };
    const old = legacy ? (got[EPISODE_PREFIX + legacy] as Episode | undefined) : undefined;
    if (old && legacyMatches(old, key)) return { episode: { ...old, key }, legacy };
    return {};
  }

  /**
   * Evicts the least recently written episodes beyond maxEpisodes, never `keep`. Reads every stored item, so it runs
   * only when an episode item was created: a rewrite of an existing one cannot change the count.
   */
  async function prune(keep: string): Promise<void> {
    const all = (await allEpisodes()).filter((e) => e.key !== keep);
    const excess = all.length + 1 - maxEpisodes;
    if (excess <= 0) return;
    const spare = await protectedItems(keep);
    const doomed = all
      .filter((e) => !spare.has(EPISODE_PREFIX + e.key))
      .sort(byLeastRecent)
      .slice(0, excess);
    if (doomed.length) await area.remove(doomed.map((e) => EPISODE_PREFIX + e.key));
  }

  /**
   * Writes `value` under `item`. When storage.local refuses it for its quota, evicts the least recently written
   * episodes other than `keep` and those in use, at least as many bytes as the item needs per round (Chrome counts
   * key + JSON), and tries again, at most QUOTA_RETRIES times. Throws StorageFullError when it still does not fit or
   * nothing is left to evict; any other error as it came.
   */
  async function setWithRoom(item: string, value: Episode, keep: string): Promise<void> {
    const need = itemBytes(item, value);
    const evicted: string[] = [];
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await area.set({ [item]: value });
          return;
        } catch (e) {
          if (!isQuotaError(e)) throw e;
          if (attempt >= QUOTA_RETRIES) throw new StorageFullError(evicted.length);
        }
        const spare = await protectedItems(keep);
        const candidates = (await allEpisodes()).filter((e) => !spare.has(EPISODE_PREFIX + e.key)).sort(byLeastRecent);
        if (!candidates.length) throw new StorageFullError(evicted.length);
        const doomed: string[] = [];
        let freed = 0;
        for (const e of candidates) {
          doomed.push(e.key);
          freed += itemBytes(EPISODE_PREFIX + e.key, e);
          if (freed >= need) break;
        }
        await area.remove(doomed.map((k) => EPISODE_PREFIX + k));
        evicted.push(...doomed);
      }
    } finally {
      if (evicted.length) {
        try {
          opts.onQuotaEvict?.(evicted);
        } catch {
          // Only a notice.
        }
      }
    }
  }

  function updateEpisode(key: string, change: EpisodeUpdate): Promise<Episode | undefined> {
    if (!key) return Promise.reject(new Error('Episode has no key'));
    return serialised(async () => {
      const item = EPISODE_PREFIX + key;
      const { episode: current, legacy } = await readEpisode(key);
      const next = change(current);
      if (next === undefined) return current;
      if (next === null) {
        if (current) await area.remove(legacy ? [item, EPISODE_PREFIX + legacy] : item);
        return undefined;
      }
      const stored: Episode = { ...next, key };
      // Pruning below runs only after a successful write, so a full storage is handled here, not left to it.
      await setWithRoom(item, stored, key);
      // Moved from the old rule's key: the count is unchanged, the old item goes.
      if (legacy) await area.remove(EPISODE_PREFIX + legacy);
      else if (!current) await prune(key);
      return stored;
    });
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

  async function readByProvider(): Promise<ByProvider> {
    return sanitizeByProvider((await area.get(BY_PROVIDER_ITEM))[BY_PROVIDER_ITEM]);
  }

  /** Where the stored settings send `provider`'s calls: the active settings, else what was remembered for it. */
  async function effectiveBaseUrl(provider: Provider): Promise<string> {
    const { settings } = await readSettings();
    if (settings.provider === provider) return resolveBaseUrl(settings);
    const mem = (await readByProvider())[provider];
    return resolveBaseUrl({ provider, model: mem?.model ?? '', baseUrl: mem?.baseUrl });
  }

  /**
   * Binds keys saved before apiKeyOrigin existed: an OpenAI-compatible key to the stored base URL's origin, or
   * api.openai.com without one; a Gemini or Anthropic key to its provider's own server. Runs before anything reads a
   * key or changes settings, so the binding always reflects the settings the key was used with. Idempotent.
   */
  async function bindLegacyKeys(): Promise<void> {
    const items = PROVIDERS.flatMap((p) => [KEY_PREFIX + p, KEY_ORIGIN_PREFIX + p]);
    const got = await area.get([...items, SETTINGS_ITEM]);
    const stored = isObject(got[SETTINGS_ITEM]) ? got[SETTINGS_ITEM] : {};
    const legacyBaseUrl = typeof stored.baseUrl === 'string' ? stored.baseUrl.trim() : '';
    const patch: Record<string, string> = {};
    for (const p of PROVIDERS) {
      const key = got[KEY_PREFIX + p];
      if (typeof key !== 'string' || !key || typeof got[KEY_ORIGIN_PREFIX + p] === 'string') continue;
      const url =
        p === 'openai-compatible' && legacyBaseUrl ? legacyBaseUrl : resolveBaseUrl({ provider: p, model: '' });
      // A stored base URL that does not parse binds to nothing usable: the key is refused until saved again.
      patch[KEY_ORIGIN_PREFIX + p] = originOf(url) ?? 'invalid:';
    }
    if (Object.keys(patch).length) await area.set(patch);
  }

  async function keyState(provider: Provider, baseUrl?: string): Promise<KeyState & { key?: string }> {
    checkProvider(provider);
    await bindLegacyKeys();
    const target = originOf(baseUrl ?? (await effectiveBaseUrl(provider)));
    const got = await area.get([KEY_PREFIX + provider, KEY_ORIGIN_PREFIX + provider]);
    const key = got[KEY_PREFIX + provider];
    if (typeof key !== 'string' || !key) return { status: 'none', ...(target ? { target } : {}) };
    const savedFor = got[KEY_ORIGIN_PREFIX + provider];
    const bound = typeof savedFor === 'string' ? savedFor : undefined;
    if (target && bound === target) return { status: 'ok', savedFor: bound, target, key };
    return { status: 'other-server', ...(bound ? { savedFor: bound } : {}), ...(target ? { target } : {}) };
  }

  return {
    getSettings,

    async getEpisode(key) {
      return (await readEpisode(key)).episode;
    },

    updateEpisode,

    async putEpisode(episode) {
      if (!episode.key) throw new Error('Episode has no key');
      await updateEpisode(episode.key, () => episode);
    },

    async listEpisodes() {
      return (await allEpisodes()).sort(byOldest).reverse();
    },

    async deleteEpisode(key) {
      await serialised(() => area.remove(EPISODE_PREFIX + key));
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
      await bindLegacyKeys();
      const { settings, modelChosen } = await readSettings();
      const next = sanitizeSettings({ ...settings, ...patch });
      const chosen = patch.provider !== undefined ? false : patch.model !== undefined ? true : modelChosen;
      // One write, so the flag never disagrees with the model it describes.
      await area.set({ [SETTINGS_ITEM]: next, [MODEL_CHOSEN_ITEM]: chosen });
      return next;
    },

    async switchProvider(provider) {
      checkProvider(provider);
      await bindLegacyKeys();
      const { settings, modelChosen } = await readSettings();
      if (settings.provider === provider) return settings;
      const byProvider = await readByProvider();
      byProvider[settings.provider] = {
        model: settings.model,
        modelChosen,
        ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
      };
      const mem = byProvider[provider];
      const next = sanitizeSettings({
        ...settings,
        provider,
        // OpenAI or compatible has no preset model: with nothing remembered the old model stays, and the popup shows
        // an empty model field (another provider's preset) for the user to type one.
        model: mem?.model ?? firstPresetModel(provider) ?? settings.model,
        baseUrl: mem?.baseUrl,
      });
      await area.set({
        [SETTINGS_ITEM]: next,
        [MODEL_CHOSEN_ITEM]: mem?.modelChosen === true,
        [BY_PROVIDER_ITEM]: byProvider,
      });
      return (await readSettings()).settings;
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

    async getOcrBackend() {
      return sanitizeOcrBackend((await area.get(OCR_BACKEND_ITEM))[OCR_BACKEND_ITEM]);
    },

    async putOcrBackend(choice) {
      if (sanitizeOcrBackend(choice) === 'wasm') return area.set({ [OCR_BACKEND_ITEM]: 'wasm' });
      await area.remove([OCR_BACKEND_ITEM, GPU_FAILURE_ITEM]);
    },

    async getGpuFailure() {
      return sanitizeGpuFailure((await area.get(GPU_FAILURE_ITEM))[GPU_FAILURE_ITEM]);
    },

    async getDubOptions() {
      return sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
    },

    putDubOptions(patch) {
      return dubSerialised(async () => {
        const current = sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
        const next = sanitizeDub({ ...current, ...patch });
        await area.set({ [DUB_ITEM]: next });
        return next;
      });
    },

    putDubRate(rate, voice) {
      return dubSerialised(async () => {
        const current = sanitizeDub((await area.get(DUB_ITEM))[DUB_ITEM]);
        const r = clampBaseRate(rate);
        const next = sanitizeDub(
          voice ? { ...current, rates: { ...current.rates, [voice]: r } } : { ...current, rate: r },
        );
        await area.set({ [DUB_ITEM]: next });
        return next;
      });
    },

    async getKey(provider, baseUrl) {
      return (await keyState(provider, baseUrl)).key;
    },

    async keyState(provider, baseUrl) {
      const { key: _key, ...state } = await keyState(provider, baseUrl);
      return state;
    },

    async putKey(provider, key, baseUrl) {
      const item = KEY_PREFIX + checkProvider(provider);
      const originItem = KEY_ORIGIN_PREFIX + provider;
      const trimmed = typeof key === 'string' ? key.trim() : '';
      try {
        if (trimmed) {
          await bindLegacyKeys();
          const origin = originOf(baseUrl ?? (await effectiveBaseUrl(provider)));
          if (!origin) throw new Error('no origin');
          // One write, so a key never sits under the origin of the key it replaced.
          await area.set({ [item]: trimmed, [originItem]: origin });
        } else await area.remove([item, originItem]);
      } catch {
        // Drop the original error: a storage backend could echo the value back in its message.
        throw new Error(`Could not save the API key for ${provider}`);
      }
    },

    // ---------- Glossary ----------

    async getGlossary(urlOrOrigin) {
      const item = glossaryItem(urlOrOrigin);
      return sanitizeGlossary((await area.get(item))[item]);
    },

    async putGlossary(urlOrOrigin, entries) {
      const item = glossaryItem(urlOrOrigin);
      const clean = sanitizeGlossary(entries).slice(0, GLOSSARY_MAX_ENTRIES);
      if (!clean.length) {
        await area.remove(item);
        return [];
      }
      if (urlOrOrigin !== null) {
        const all = await area.get(null);
        const sites = Object.keys(all).filter((k) => k.startsWith(GLOSSARY_PREFIX));
        if (!sites.includes(item) && sites.length >= MAX_GLOSSARY_SITES) throw new GlossaryLimitError();
      }
      await area.set({ [item]: clean });
      return clean;
    },

    async getGlossaryFor(urlOrOrigin) {
      const site = glossaryItem(urlOrOrigin);
      const got = await area.get([GLOSSARY_SHARED_ITEM, site]);
      return mergeGlossaries(sanitizeGlossary(got[GLOSSARY_SHARED_ITEM]), sanitizeGlossary(got[site]));
    },
  };
}

const GLOSSARY_PREFIX = 'glossary:';
const GLOSSARY_SHARED_ITEM = 'glossary.shared';

/** The item of a site's glossary (by origin), or of the shared one for null. Throws TypeError for a bad URL. */
function glossaryItem(urlOrOrigin: string | null): string {
  return urlOrOrigin === null ? GLOSSARY_SHARED_ITEM : GLOSSARY_PREFIX + new URL(urlOrOrigin).origin;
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

function sanitizeByProvider(v: unknown): ByProvider {
  const out: ByProvider = {};
  if (!isObject(v)) return out;
  for (const p of PROVIDERS) {
    const m = v[p];
    if (!isObject(m)) continue;
    const mem: ProviderMemory = {};
    if (typeof m.model === 'string' && m.model.trim()) mem.model = m.model.trim();
    if (m.modelChosen === true) mem.modelChosen = true;
    if (typeof m.baseUrl === 'string' && m.baseUrl.trim()) mem.baseUrl = m.baseUrl.trim();
    out[p] = mem;
  }
  return out;
}

function clampBatchSize(n: number): number {
  return Math.min(BATCH_SIZE_MAX, Math.max(BATCH_SIZE_MIN, Math.round(n)));
}

function byOldest(a: Episode, b: Episode): number {
  return a.scannedAt - b.scannedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function byLeastRecent(a: Episode, b: Episode): number {
  return lastWritten(a) - lastWritten(b) || byOldest(a, b);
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
