// Batch translation of a whole episode's cues (A-04). Runs in the service worker.
//
// Cues are numbered and sent in batches of `batchSize` (only their source text, never timestamps). Each batch after
// the first carries the last `contextSize` cues of the previous batch as context the model must not translate.
// Every reply is checked with parseBatch and badOutput. A reply that stops short (cut off by the provider, or many
// lines missing) has its missing lines sent again in smaller batches, at most SPLIT_DEPTH times. Lines still missing
// or unusable are then gathered and sent in a repair round with their neighbours as context, REPAIR_MAX_LINES per
// call. Lines still bad after that keep `text` undefined and are listed in `errors`.
//
// 5xx and network errors (a busy provider) are retried after 2, 6, 15 and 30 s; while waiting, `onWait` counts the
// seconds down for the UI. A batch still failing after that keeps the lines it got, and the run goes on with the next
// batches. Once every batch was tried, the lines of the failed batches still without text get one final round (with
// the same retries). Only if that fails too does the run end with `failure`; the repair round is then skipped, since
// the server is evidently down. Any other HTTP error (bad key, quota, unknown model) stops the run at once. A stopped
// run still returns the cues translated so far, so finishing it later sends only the lines without text.
//
// Character table (B-05, `useCast`): before the first batch, one call sends every source line of the episode and asks
// for the characters and their Vietnamese forms of address (lib/cast.ts). The table goes in front of every call of the
// run: batches, halves, the final round and the repair round. A table saved by an earlier run (`savedCast`) is reused
// without a call. The cast call is retried once only (CAST_RETRY_DELAYS_MS): the table is optional, and the full
// ladder would hold back every batch for close to a minute. A cast call that fails, or a reply that is not a usable
// table, is noted in the diagnostic line and the run translates without one; it never fails the run.
//
// Every HTTP call's outcome (the provider's finish reason, a broken stream, an HTTP status or a network error) goes
// into the diagnostic line.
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
  type BadOutputReason,
  buildRepairMessage,
  callLlm,
  parseBatch,
  type ContextLine,
  type ProviderId,
  type RepairLine,
} from './llm';
import { buildCastMessage, CAST_MAX_TOKENS, CAST_SYSTEM, parseCast, withCast } from './cast';
import type { Cast, Cue, Settings } from './types';

export type SettingsProvider = Settings['provider'];

/**
 * `server` is a 5xx that outlasted every retry and the final round (the provider is overloaded); `provider` is any
 * other HTTP error, such as an unknown model.
 */
export type TranslateErrorCode = 'no-key' | 'bad-key' | 'quota' | 'network' | 'server' | 'provider';

/** The run waits for a busy provider before retrying: `seconds` left, counted down once a second. */
export interface RetryWait {
  seconds: number;
}

/** Why a run stopped early. `message` is a developer diagnostic in English; show users text keyed on `code`. */
export interface TranslateFailure {
  code: TranslateErrorCode;
  message: string;
  /** HTTP status, when the provider answered. */
  status?: number;
}

/** Why a line has no translation: no line with its number came back, or what came back was unusable. */
export type LineErrorReason = 'missing' | BadOutputReason;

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
   * (unrepaired); lines never reached, or in batches that failed after every retry, are not: count the cues without
   * `text` for the lines left.
   */
  errors: LineError[];
  /** Set when the run stopped early. */
  failure?: TranslateFailure;
  /** HTTP calls made, retries included. */
  calls: number;
  /** The character table the run sent with its batches (generated or reused), if any (B-05). */
  cast?: Cast;
  /** One English line for the developer: calls, replies cut short and why, lines left without text (rule 6). */
  diag: string;
}

export interface TranslateOptions {
  /** The key for `settings.provider`, e.g. from `store.getKey(settings.provider)`. Missing or blank gives `no-key`. */
  apiKey: string | undefined;
  /** Cues per call. Default DEFAULT_BATCH_SIZE. */
  batchSize?: number;
  /**
   * Keep the `text` the input cues already have and translate only the cues without one (to finish an earlier run).
   * Default false: every cue is translated again, except lines the user edited (see `keepsText`).
   */
  keepTranslated?: boolean;
  /** Cues of the previous batch sent as context with the next one. Default 5. */
  contextSize?: number;
  /** Called after each batch (and again after the repair round) with a copy of the cues so far, to save them. */
  onProgress?: (done: number, total: number, cues: Cue[]) => void;
  /** Aborting rejects the promise with the signal's reason. */
  signal?: AbortSignal;
  /** Waits before each retry of a 5xx or network error. Default DEFAULT_RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
  /**
   * Called once a second while waiting to retry, with the seconds left, and with null when the wait ends (the retry
   * starts, or the run is aborted).
   */
  onWait?: (wait: RetryWait | null) => void;
  /** Pause between calls. Default: the matching preset's `delayMs` (Gemini free tier rate limit), else 0. */
  callDelayMs?: number;
  /** Send a character table with every call (B-05). Default false: no table, no cast call. */
  useCast?: boolean;
  /** With `useCast`: a table saved by an earlier run of the episode, reused instead of generating one. */
  savedCast?: Cast;
  /** With `useCast`: called once, before the first batch, with the table the run will send. */
  onCast?: (cast: Cast) => void;
  /** Replaces the timer, for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Provisional: batches of 99 and 108 lines went through in one call in the M1 runs, batches of 150 were cut short
 * twice. Users can change it under advanced settings (lib/store.ts).
 */
export const DEFAULT_BATCH_SIZE = 80;
export const DEFAULT_CONTEXT_SIZE = 5;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2000, 6000, 15000, 30000];
/** How often `onWait` is told the seconds left. */
const WAIT_TICK_MS = 1000;
/** Waits before each retry of a failed cast call: one quick retry, since the table is optional (B-05). */
export const CAST_RETRY_DELAYS_MS: readonly number[] = [2000];
/** Neighbours on each side of a bad line sent as context in the repair round. */
const REPAIR_NEIGHBOURS = 2;
/** Bad lines per repair call. Small, so one reply cut short loses little. */
export const REPAIR_MAX_LINES = 40;
/** A reply missing this many lines of its batch is treated as cut short, even if the provider says it finished. */
export const SPLIT_MISSING = 5;
/** How many times a batch cut short is halved and sent again (80 -> 40 -> 20). */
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
  constructor(
    readonly failure: TranslateFailure,
    /** A 5xx or network error that outlasted the retries: later batches may still go through. */
    readonly transient: boolean,
  ) {
    super(failure.message);
  }
}

function isTransient(f: TranslateFailure): boolean {
  return f.code === 'network' || f.code === 'server';
}

/** Whether a cue keeps its current `text` instead of being sent: always for a line the user edited (B-06). Pure. */
export function keepsText(cue: Cue, keepTranslated = false): boolean {
  return cue.text !== undefined && (keepTranslated || !!cue.edited);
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

  const cues: Cue[] = input.map(({ text, ...rest }, i) =>
    keepsText(input[i]!, options.keepTranslated) ? { ...rest, text } : rest,
  );
  const reasons = new Map<number, LineErrorReason>();
  const result: TranslateResult = { cues, errors: [], calls: 0, diag: '' };
  /** Replies that stopped short, for the diagnostic line. */
  const cuts: string[] = [];
  /** How each HTTP call ended, in order, for the diagnostic line. */
  const outcomes: string[] = [];
  /** Batches that failed after every retry, and what became of them. */
  const failedNotes: string[] = [];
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

  /** The character table sent with every translation call, once known. */
  let cast: Cast | undefined;

  /**
   * One logical call with retries (waits from `delays`). Returns the reply and why it ended (`finish` null when the
   * provider gave no reason or the stream broke). `label` names the call in the diagnostic line.
   */
  async function send(
    system: string,
    user: string,
    maxTokens: number,
    label: string,
    delays: readonly number[],
    json = false,
  ): Promise<{ text: string; finish: string | null; broken: boolean }> {
    if (callsStarted++ && callDelay) await sleep(callDelay, signal);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      result.calls++;
      let failure: TranslateFailure;
      try {
        const res = await callLlm({
          provider,
          baseUrl,
          model: settings.model,
          apiKey: apiKey!,
          system,
          user,
          maxTokens,
          json,
          signal,
        });
        const broken = !!res.broken;
        outcomes.push(`${label} ${broken ? 'stream broke' : (res.finish ?? 'no reason')}`);
        return { text: res.text, finish: broken ? null : res.finish, broken };
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        failure = classifyLlmError(e);
      }
      outcomes.push(`${label} ${failure.status !== undefined ? `HTTP ${failure.status}` : 'network error'}`);
      const transient = isTransient(failure);
      if (!transient || attempt >= delays.length) throw new Stop(failure, transient);
      const wait = delays[attempt]!;
      console.warn(`translate: ${failure.message}, retrying in ${wait} ms`);
      await waitForServer(wait);
    }
  }

  /** A translation call: the cast (if any) in front of `user`, the reply parsed into number -> text. */
  async function call(
    user: string,
    lineCount: number,
    label: string,
  ): Promise<{ map: Map<number, string>; finish: string | null; broken: boolean }> {
    // Each translated line is about 15 to 25 tokens, plus headroom for models that reason first.
    const res = await send(BATCH_SYSTEM, withCast(cast, user), lineCount * 40 + 2000, label, retryDelays);
    return { map: parseBatch(res.text), finish: res.finish, broken: res.broken };
  }

  /** Sleeps `ms` in steps of WAIT_TICK_MS, telling `onWait` the seconds left before each step. */
  async function waitForServer(ms: number): Promise<void> {
    try {
      for (let left = ms; left > 0; left -= WAIT_TICK_MS) {
        options.onWait?.({ seconds: Math.ceil(left / 1000) });
        await sleep(Math.min(WAIT_TICK_MS, left), signal);
      }
    } finally {
      options.onWait?.(null);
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
    const label = `${start + 1}-${end}`;
    const { map, finish, broken } = await call(buildBatchMessage('', previous, lines, start + 1), lines.length, label);
    for (let i = start; i < end; i++) take(map, i);
    const missing = range(start, end - 1).filter((i) => reasons.get(i) === 'missing');
    const cut = !isNormalFinish(finish);
    if (cut || missing.length >= SPLIT_MISSING)
      cuts.push(`${label} ended ${endedHow(finish, broken)} with ${missing.length} missing`);
    if (!missing.length || depth <= 0 || (!cut && missing.length < SPLIT_MISSING)) return;
    const size = Math.ceil((end - start) / 2);
    for (const [from, to] of runs(missing))
      for (let s = from; s <= to; s += size) await batch(s, Math.min(to + 1, s + size), depth - 1);
  }

  // What to translate: the runs of cues left without text above (every cue, unless kept).
  const todo = runs(range(0, cues.length - 1).filter((i) => cues[i]!.text === undefined));
  const pieces: Array<[number, number]> = [];
  for (const [from, to] of todo)
    for (let s = from; s <= to; s += batchSize) pieces.push([s, Math.min(to + 1, s + batchSize)]);

  /** Runs one batch; a transient failure is noted and returns false, anything else propagates. */
  let lastFailure: TranslateFailure | undefined;
  async function tryBatch(start: number, end: number): Promise<boolean> {
    try {
      await batch(start, end, SPLIT_DEPTH);
      return true;
    } catch (e) {
      if (!(e instanceof Stop) || !e.transient) throw e;
      lastFailure = e.failure;
      return false;
    }
  }

  /** The cast part of the diagnostic line. */
  let castNote = 'off';
  /** Gets the character table for the run: reused, generated by one call, or none. Never throws but for an abort. */
  async function prepareCast(): Promise<void> {
    if (!options.useCast) return;
    if (options.savedCast?.members.length) {
      cast = options.savedCast;
      castNote = `reused (${countCast(cast)})`;
    } else {
      try {
        const res = await send(
          CAST_SYSTEM,
          buildCastMessage(cues.map((c) => c.source)),
          CAST_MAX_TOKENS,
          'cast',
          CAST_RETRY_DELAYS_MS,
          true,
        );
        const parsed = parseCast(res.text);
        if (typeof parsed === 'string') {
          castNote = `skipped, reply ${parsed} (ended ${endedHow(res.finish, res.broken)})`;
          return;
        }
        cast = parsed;
        castNote = `generated (${countCast(cast)})`;
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        castNote = `skipped, ${e instanceof Stop ? e.failure.message : 'unexpected error'}`;
        return;
      }
    }
    options.onCast?.(cast);
  }

  const total = pieces.length;
  try {
    if (total) await prepareCast();
    const failed: Array<[number, number]> = [];
    for (let b = 0; b < total; b++) {
      const [start, end] = pieces[b]!;
      if (!(await tryBatch(start, end))) failed.push([start, end]);
      options.onProgress?.(b + 1, total, snapshot());
    }

    // The final round: back to the batches that failed, sending only their lines still without text.
    if (failed.length) {
      lastFailure = undefined;
      for (const [start, end] of failed) {
        const left = range(start, end - 1).filter((i) => cues[i]!.text === undefined);
        let ok = true;
        for (const [from, to] of runs(left)) if (!(await tryBatch(from, to + 1))) ok = false;
        failedNotes.push(`${start + 1}-${end} failed, final round ${ok ? 'ok' : 'failed'}`);
      }
      options.onProgress?.(total, total, snapshot());
      if (lastFailure) throw new Stop(lastFailure, true);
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
        const { map, finish, broken } = await call(
          buildRepairMessage(excerpts),
          targets.length,
          `repair of ${targets.length}`,
        );
        if (!isNormalFinish(finish)) cuts.push(`repair of ${targets.length} ended ${endedHow(finish, broken)}`);
        for (const i of targets) take(map, i);
      }
      options.onProgress?.(total, total, snapshot());
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    result.failure = e.failure;
  }

  if (cast) result.cast = cast;
  result.errors = [...reasons].sort(([a], [z]) => a - z).map(([index, reason]) => ({ index, reason }));
  const left = cues.filter((c) => c.text === undefined).length;
  result.diag =
    `translated ${cues.length - left}/${cues.length} lines with ${settings.model} in ${result.calls} calls` +
    `; cast: ${castNote}` +
    `; replies cut short: ${cuts.length ? cuts.join('; ') : 'none'}` +
    (failedNotes.length ? `; batches failed after retries: ${failedNotes.join('; ')}` : '') +
    `; lines left without text: ${left}` +
    (result.errors.length ? ` (first at line ${result.errors[0]!.index + 1})` : '') +
    (result.failure ? `; stopped: ${result.failure.message}` : '') +
    `; call outcomes: ${outcomes.length ? outcomes.join(', ') : 'none'}`;
  return result;
}

function countCast(cast: Cast): string {
  return `${cast.members.length} characters, ${cast.address.length} pairs`;
}

function endedHow(finish: string | null, broken: boolean): string {
  return broken ? 'with a broken stream' : (finish ?? 'without a reason');
}

/**
 * Maps an error from callLlm to a failure whose message carries no response body (it could echo the key).
 * 401/403 and Gemini's 400 API_KEY_INVALID are `bad-key`, 429 is `quota`, 5xx is `server`, any other is `provider`,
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
  if (status >= 500) return { code: 'server', status, message: `Server error (HTTP ${status})` };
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
