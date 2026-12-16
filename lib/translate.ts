// Batch translation of a whole episode's cues (A-04). Runs in the service worker.
//
// Cues are numbered and sent in batches of `batchSize` (only their source text, never timestamps). Each batch after
// the first carries the last `contextSize` cues of the previous batch as context the model must not translate.
// Every reply is checked with parseBatch and badOutput. A reply that stops short (cut off by the provider, or many
// lines missing) has its missing lines sent again in smaller batches, at most SPLIT_DEPTH times. Lines still missing
// or unusable are then gathered and sent in a repair round with their neighbours as context, REPAIR_MAX_LINES per
// call. Lines still bad after that keep `text` undefined and are listed in `errors`.
//
// 5xx and network errors are retried after 2 s and 6 s. Any other HTTP error stops the run at once. A stopped run
// still returns the cues translated so far, with `failure` set.
//
// The API key is only ever put in the request to the provider. It is not stored, returned or logged here, and
// failure messages never include the provider's response body.

import {
  BATCH_SYSTEM,
  isNormalFinish,
  LlmError,
  PRESETS,
  badOutput,
  buildBatchMessage,
  buildRepairMessage,
  callLlm,
  parseBatch,
  type ContextLine,
  type ProviderId,
  type RepairLine,
} from './llm';
import type { Cue, Settings } from './types';

export type SettingsProvider = Settings['provider'];

export type TranslateErrorCode = 'no-key' | 'bad-key' | 'quota' | 'network' | 'provider';

/** Why a run stopped early. `message` is a developer diagnostic in English; show users text keyed on `code`. */
export interface TranslateFailure {
  code: TranslateErrorCode;
  message: string;
  /** HTTP status, when the provider answered. */
  status?: number;
}

/** Why a line has no translation: no line with its number came back, or what came back was unusable. */
export type LineErrorReason = 'missing' | 'empty' | 'han-chars' | 'markup';

export interface LineError {
  /** Index into the input cues. */
  index: number;
  reason: LineErrorReason;
}

export interface TranslateResult {
  /**
   * The input cues in the same order, copied. `text` holds the translation; it is '' for a line the model marked
   * as not dialogue (watermark, channel name), and undefined for a line that failed or was never reached.
   */
  cues: Cue[];
  /**
   * Lines still missing or bad after the repair round. After a `failure`, lines found bad before the stop are listed
   * (unrepaired); lines never reached are not.
   */
  errors: LineError[];
  /** Set when the run stopped early. */
  failure?: TranslateFailure;
  /** HTTP calls made, retries included. */
  calls: number;
  /** One English line for the developer: calls, replies cut short and why, lines left without text (rule 6). */
  diag: string;
}

export interface TranslateOptions {
  /** The key for `settings.provider`, e.g. from `store.getKey(settings.provider)`. Missing or blank gives `no-key`. */
  apiKey: string | undefined;
  /** Cues per call. Default 150. */
  batchSize?: number;
  /**
   * Keep the `text` the input cues already have and translate only the cues without one (to finish an earlier run).
   * Default false: every cue is translated again.
   */
  keepTranslated?: boolean;
  /** Cues of the previous batch sent as context with the next one. Default 5. */
  contextSize?: number;
  /** Called after each batch (and again after the repair round) with a copy of the cues so far, to save them. */
  onProgress?: (done: number, total: number, cues: Cue[]) => void;
  /** Aborting rejects the promise with the signal's reason. */
  signal?: AbortSignal;
  /** Waits before each retry. Default [2000, 6000]. */
  retryDelaysMs?: number[];
  /** Pause between calls. Default: the matching preset's `delayMs` (Gemini free tier rate limit), else 0. */
  callDelayMs?: number;
  /** Replaces the timer, for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_BATCH_SIZE = 150;
export const DEFAULT_CONTEXT_SIZE = 5;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2000, 6000];
/** Neighbours on each side of a bad line sent as context in the repair round. */
const REPAIR_NEIGHBOURS = 2;
/** Bad lines per repair call. Small, so one reply cut short loses little. */
export const REPAIR_MAX_LINES = 40;
/** A reply missing this many lines of its batch is treated as cut short, even if the provider says it finished. */
export const SPLIT_MISSING = 5;
/** How many times a batch cut short is halved and sent again (150 -> 75 -> 38). */
export const SPLIT_DEPTH = 2;

/** Settings names the OpenAI-style API 'openai-compatible'; lib/llm.ts calls it 'openai'. */
export function toLlmProvider(provider: SettingsProvider): ProviderId {
  switch (provider) {
    case 'gemini':
      return 'gemini';
    case 'anthropic':
      return 'anthropic';
    case 'openai-compatible':
      return 'openai';
  }
  throw new Error(`Unknown provider: ${String(provider)}`);
}

export function fromLlmProvider(provider: ProviderId): SettingsProvider {
  return provider === 'openai' ? 'openai-compatible' : provider;
}

class Stop extends Error {
  constructor(readonly failure: TranslateFailure) {
    super(failure.message);
  }
}

export async function translateCues(
  input: readonly Cue[],
  settings: Settings,
  options: TranslateOptions,
): Promise<TranslateResult> {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const contextSize = Math.max(0, Math.floor(options.contextSize ?? DEFAULT_CONTEXT_SIZE));
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const { signal } = options;

  const cues: Cue[] = options.keepTranslated
    ? input.map((c) => ({ ...c }))
    : input.map(({ text: _old, ...rest }) => ({ ...rest }));
  const reasons = new Map<number, LineErrorReason>();
  const result: TranslateResult = { cues, errors: [], calls: 0, diag: '' };
  /** Replies that stopped short, for the diagnostic line. */
  const cuts: string[] = [];
  const snapshot = () => cues.map((c) => ({ ...c }));

  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    result.failure = { code: 'no-key', message: `No API key for ${settings.provider}` };
    return result;
  }
  if (!cues.length) return result;

  const provider = toLlmProvider(settings.provider);
  const preset = PRESETS.find((p) => p.provider === provider && p.model === settings.model);
  const baseUrl = settings.baseUrl || preset?.baseUrl || PRESETS.find((p) => p.provider === provider)!.baseUrl;
  const callDelay = options.callDelayMs ?? preset?.delayMs ?? 0;
  let callsStarted = 0;

  /** One logical call with retries; returns the reply parsed into number -> text, and why the reply ended. */
  async function call(user: string, lineCount: number): Promise<{ map: Map<number, string>; finish: string | null }> {
    if (callsStarted++ && callDelay) await sleep(callDelay, signal);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      result.calls++;
      try {
        const res = await callLlm({
          provider,
          baseUrl,
          model: settings.model,
          apiKey: apiKey!,
          system: BATCH_SYSTEM,
          user,
          // Each translated line is about 15 to 25 tokens, plus headroom for models that reason first.
          maxTokens: lineCount * 40 + 2000,
          signal,
        });
        return { map: parseBatch(res.text), finish: res.finish };
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        const failure = classifyLlmError(e);
        const transient = failure.code === 'network' || (failure.status !== undefined && failure.status >= 500);
        if (!transient || attempt >= retryDelays.length) throw new Stop(failure);
        const wait = retryDelays[attempt]!;
        console.warn(`translate: ${failure.message}, retrying in ${wait} ms`);
        await sleep(wait, signal);
      }
    }
  }

  /** Stores the reply for cue `i`, or records why it is unusable. */
  function take(map: Map<number, string>, i: number): void {
    const vi = map.get(i + 1);
    if (vi === undefined) return void reasons.set(i, 'missing');
    if (vi === '-') {
      cues[i]!.text = '';
      return void reasons.delete(i);
    }
    const bad = badOutput(vi);
    if (bad) return void reasons.set(i, bad);
    cues[i]!.text = vi;
    reasons.delete(i);
  }

  /**
   * Translates cues [start, end). When the reply stops short, the missing lines go again in halves, `depth` more times.
   */
  async function batch(start: number, end: number, depth: number): Promise<void> {
    const previous: ContextLine[] = cues
      .slice(Math.max(0, start - contextSize), start)
      .map((c) => ({ zh: c.source, vi: c.text ?? '' }));
    const lines = cues.slice(start, end).map((c) => c.source);
    const { map, finish } = await call(buildBatchMessage('', previous, lines, start + 1), lines.length);
    for (let i = start; i < end; i++) take(map, i);
    const missing = range(start, end - 1).filter((i) => reasons.get(i) === 'missing');
    const cut = !isNormalFinish(finish);
    if (cut || missing.length >= SPLIT_MISSING)
      cuts.push(`${start + 1}-${end} ended ${finish ?? 'without a reason'} with ${missing.length} missing`);
    if (!missing.length || depth <= 0 || (!cut && missing.length < SPLIT_MISSING)) return;
    const size = Math.ceil((end - start) / 2);
    for (const [from, to] of runs(missing))
      for (let s = from; s <= to; s += size) await batch(s, Math.min(to + 1, s + size), depth - 1);
  }

  // What to translate: every cue, or with keepTranslated only the runs of cues that have no text yet.
  const todo = options.keepTranslated
    ? runs(range(0, cues.length - 1).filter((i) => cues[i]!.text === undefined))
    : [[0, cues.length - 1] as [number, number]];
  const pieces: Array<[number, number]> = [];
  for (const [from, to] of todo)
    for (let s = from; s <= to; s += batchSize) pieces.push([s, Math.min(to + 1, s + batchSize)]);

  const total = pieces.length;
  try {
    for (let b = 0; b < total; b++) {
      const [start, end] = pieces[b]!;
      await batch(start, end, SPLIT_DEPTH);
      options.onProgress?.(b + 1, total, snapshot());
    }

    if (reasons.size) {
      for (const group of repairGroups(
        [...reasons.keys()].sort((a, z) => a - z),
        cues.length,
        REPAIR_MAX_LINES,
      )) {
        const excerpts: RepairLine[][] = group.map(([from, to]) =>
          cues
            .slice(from, to + 1)
            .map((c, k) =>
              reasons.has(from + k) ? { number: from + k + 1, zh: c.source } : { zh: c.source, vi: c.text ?? '' },
            ),
        );
        const targets = group.flatMap(([from, to]) => range(from, to).filter((i) => reasons.has(i)));
        const { map, finish } = await call(buildRepairMessage(excerpts), targets.length);
        if (!isNormalFinish(finish)) cuts.push(`repair of ${targets.length} ended ${finish ?? 'without a reason'}`);
        for (const i of targets) take(map, i);
      }
      options.onProgress?.(total, total, snapshot());
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    result.failure = e.failure;
  }

  result.errors = [...reasons].sort(([a], [z]) => a - z).map(([index, reason]) => ({ index, reason }));
  const left = cues.filter((c) => c.text === undefined).length;
  result.diag =
    `translated ${cues.length - left}/${cues.length} lines with ${settings.model} in ${result.calls} calls` +
    `; replies cut short: ${cuts.length ? cuts.join('; ') : 'none'}` +
    `; lines left without text: ${left}` +
    (result.errors.length ? ` (first at line ${result.errors[0]!.index + 1})` : '') +
    (result.failure ? `; stopped: ${result.failure.message}` : '');
  return result;
}

/**
 * Maps an error from callLlm to a failure whose message carries no response body (it could echo the key).
 * 401/403 and Gemini's 400 API_KEY_INVALID are `bad-key`, 429 is `quota`, any other HTTP status is `provider`,
 * anything that is not an HTTP answer is `network`. Also used by the popup's key test (lib/key-test.ts).
 */
export function classifyLlmError(e: unknown): TranslateFailure {
  if (!(e instanceof LlmError)) return { code: 'network', message: 'Network error' };
  const status = e.status;
  if (status === 401 || status === 403) return { code: 'bad-key', status, message: `Key rejected (HTTP ${status})` };
  // Gemini answers a bad key with 400 and reason API_KEY_INVALID.
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(e.message))
    return { code: 'bad-key', status, message: 'Key rejected (HTTP 400, API_KEY_INVALID)' };
  if (status === 429) return { code: 'quota', status, message: 'Rate limit or quota exceeded (HTTP 429)' };
  return { code: 'provider', status, message: `Provider error (HTTP ${status})` };
}

/**
 * Groups the bad lines into excerpts of [from, to] (inclusive) that include REPAIR_NEIGHBOURS lines on each side,
 * merging excerpts that touch, then packs excerpts into calls of at most `maxLines` bad lines each.
 */
function repairGroups(bad: number[], count: number, maxLines: number): Array<Array<[number, number]>> {
  const spans: Array<{ from: number; to: number; n: number }> = [];
  for (const i of bad) {
    const from = Math.max(0, i - REPAIR_NEIGHBOURS);
    const to = Math.min(count - 1, i + REPAIR_NEIGHBOURS);
    const last = spans[spans.length - 1];
    if (last && from <= last.to + 1 && last.n < maxLines) {
      last.to = to;
      last.n++;
    } else {
      // A full excerpt must not reach over this line, or it would be sent twice.
      if (last) last.to = Math.min(last.to, i - 1);
      spans.push({ from: last ? Math.max(from, last.to + 1) : from, to, n: 1 });
    }
  }
  const groups: Array<Array<[number, number]>> = [];
  let lines = Infinity;
  for (const s of spans) {
    if (lines + s.n > maxLines) {
      groups.push([]);
      lines = 0;
    }
    groups[groups.length - 1]!.push([s.from, s.to]);
    lines += s.n;
  }
  return groups;
}

/** Sorted indices as runs of consecutive ones, [from, to] inclusive. */
function runs(indices: number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const i of indices) {
    const last = out[out.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else out.push([i, i]);
  }
  return out;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, k) => from + k);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      clearTimeout(t);
      reject(signal!.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
