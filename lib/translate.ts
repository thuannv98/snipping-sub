// Batch translation of a whole episode's cues (A-04). Runs in the service worker.
//
// Cues are numbered and sent in batches of `batchSize` (only their source text, never timestamps). Each batch after
// the first carries the last `contextSize` cues of the previous batch as context the model must not translate.
// Every reply is checked with parseBatch and badOutput; lines that are missing or unusable are gathered and sent in
// one repair round with their neighbours as context. Lines still bad after that keep `text` undefined and are listed
// in `errors`.
//
// 5xx and network errors are retried after 2 s and 6 s. Any other HTTP error stops the run at once. A stopped run
// still returns the cues translated so far, with `failure` set.
//
// The API key is only ever put in the request to the provider. It is not stored, returned or logged here, and
// failure messages never include the provider's response body.

import {
  BATCH_SYSTEM,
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
}

export interface TranslateOptions {
  /** The key for `settings.provider`, e.g. from `store.getKey(settings.provider)`. Missing or blank gives `no-key`. */
  apiKey: string | undefined;
  /** Cues per call. Default 150. */
  batchSize?: number;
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

  const cues: Cue[] = input.map(({ text: _old, ...rest }) => ({ ...rest }));
  const reasons = new Map<number, LineErrorReason>();
  const result: TranslateResult = { cues, errors: [], calls: 0 };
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

  /** One logical call with retries; returns the reply parsed into number -> text. */
  async function call(user: string, lineCount: number): Promise<Map<number, string>> {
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
        return parseBatch(res.text);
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

  const total = Math.ceil(cues.length / batchSize);
  try {
    for (let b = 0; b < total; b++) {
      const start = b * batchSize;
      const end = Math.min(start + batchSize, cues.length);
      const previous: ContextLine[] = cues
        .slice(Math.max(0, start - contextSize), start)
        .map((c) => ({ zh: c.source, vi: c.text ?? '' }));
      const lines = cues.slice(start, end).map((c) => c.source);
      const map = await call(buildBatchMessage('', previous, lines, start + 1), lines.length);
      for (let i = start; i < end; i++) take(map, i);
      options.onProgress?.(b + 1, total, snapshot());
    }

    if (reasons.size) {
      for (const group of repairGroups(
        [...reasons.keys()].sort((a, z) => a - z),
        cues.length,
        batchSize,
      )) {
        const excerpts: RepairLine[][] = group.map(([from, to]) =>
          cues
            .slice(from, to + 1)
            .map((c, k) =>
              reasons.has(from + k) ? { number: from + k + 1, zh: c.source } : { zh: c.source, vi: c.text ?? '' },
            ),
        );
        const targets = group.flatMap(([from, to]) => range(from, to).filter((i) => reasons.has(i)));
        const map = await call(buildRepairMessage(excerpts), targets.length);
        for (const i of targets) take(map, i);
      }
      options.onProgress?.(total, total, snapshot());
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    result.failure = e.failure;
  }

  result.errors = [...reasons].sort(([a], [z]) => a - z).map(([index, reason]) => ({ index, reason }));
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
