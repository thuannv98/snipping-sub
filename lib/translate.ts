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
// seconds down for the UI, with the reason (`network` or `server`). A network error while the browser says it is
// offline is not retried. A batch still failing after that keeps the lines it got, and the run goes on with the next
// batches. Once every batch was tried, the lines of the failed batches still without text get one final round (with
// the same retries). Only if that fails too does the run end with `failure`; the repair round is then skipped, since
// the server is evidently down. Two batches in a row failing this way, with no call going through in between, end
// the run at once (GIVE_UP_AFTER_FAILED_BATCHES): offline or with the host blocked, every batch would fail the same
// way. A call that gets no reply in time (lib/llm.ts timeouts) counts as a network error; a stream that stalls after
// some text is kept like a broken one. The first 429 of a run is retried once after QUOTA_RETRY_DELAY_MS, unless the
// reply says a daily or billing quota is used up; any later 429 and any other HTTP error (bad key, unknown model)
// stop the run at once. A stopped run still returns the cues translated so far, so finishing it later sends only the
// lines without text.
//
// Character table (B-05, `useCast`): before the first batch, one call sends every source line of the episode and asks
// for the characters and their Vietnamese forms of address (lib/cast.ts). The table goes in front of every call of the
// run: batches, halves, the final round and the repair round. A table saved by an earlier run (`savedCast`) is reused
// without a call. The cast call is retried once only (CAST_RETRY_DELAYS_MS): the table is optional, and the full
// ladder would hold back every batch for close to a minute. A cast call that fails, or a reply that is not a usable
// table, is noted in the diagnostic line and the run translates without one; it never fails the run.
//
// Glossary (`glossary`, lib/glossary.ts): the user's fixed renderings. Each translation call (batch, half, final round,
// repair) carries the entries whose source term occurs in the lines it asks to translate, after the character table,
// with an instruction that they override it. After the run, the lines it translated are checked: those whose source
// holds a term but whose translation lacks its rendering are counted in the diagnostic line and listed in
// `glossaryMisses`. They are not sent again. The check matches plain substrings, so it has false alarms (a name said
// as a pronoun, a term inside a longer word the model rightly translated as a whole); resending would cost a call per
// run for those and could replace a good line with a worse one, and a line still missing after a resend would need a
// rule to stop. The user sees the count and can run "Dịch lại". A miss does not make the episode incomplete.
//
// Every HTTP call's outcome (the provider's finish reason, a broken or stalled stream, an HTTP status, a timeout or a
// network error) goes into the diagnostic line, and so does a run that gave up early.
//
// The API key is only ever put in the request to the provider. It is not stored, returned or logged here, and
// failure messages never include the provider's response body.

import {
  BATCH_SYSTEM,
  isCutFinish,
  isNormalFinish,
  LlmError,
  LlmTimeoutError,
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
import { AD_CUE_TEXT, isAdReply } from './ad-cue';
import { checkGlossary, selectGlossary, withGlossary, type GlossaryEntry } from './glossary';
import { resolveBaseUrl } from './store';
import type { Cast, Cue, Settings } from './types';

export type SettingsProvider = Settings['provider'];

/**
 * `server` is a 5xx that outlasted every retry and the final round (the provider is overloaded); `provider` is any
 * other HTTP error, such as an unknown model.
 */
export type TranslateErrorCode = 'no-key' | 'bad-key' | 'quota' | 'network' | 'server' | 'provider';

/**
 * Why the run waits: `network` (no answer: connection lost or host unreachable), `server` (5xx, or no reply in time),
 * `quota` (a 429, retried once).
 */
export type WaitReason = 'network' | 'server' | 'quota';

/** The run waits for a busy provider before retrying: `seconds` left, counted down once a second. */
export interface RetryWait {
  seconds: number;
  /** Absent in states saved by older versions: read as `server`. */
  reason?: WaitReason;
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
  /**
   * With a glossary: indices of the lines this run translated whose source holds a glossary term but whose translation
   * lacks its rendering (lib/glossary.ts `checkGlossary`). Reported only, never resent.
   */
  glossaryMisses?: number[];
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
  /**
   * The user's glossary (lib/glossary.ts). Each call carries the entries whose term occurs in its lines. Default none.
   */
  glossary?: readonly GlossaryEntry[];
  /** Replaces the timer, for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Wait before retrying the first 429 of the run. Default QUOTA_RETRY_DELAY_MS. */
  quotaRetryDelayMs?: number;
  /** Timeouts of each call (lib/llm.ts). Default FIRST_BYTE_TIMEOUT_MS and IDLE_TIMEOUT_MS there. */
  llmTimeouts?: { firstByteMs?: number; idleMs?: number };
  /** Whether the browser is online. Default `navigator.onLine` (true where there is no navigator). For tests. */
  isOnline?: () => boolean;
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
/** Wait before retrying the first 429 of a run (most per-minute limits have reset by then). */
export const QUOTA_RETRY_DELAY_MS = 30_000;
/** Batches in a row that fail after every retry, with no call going through in between, before the run gives up. */
export const GIVE_UP_AFTER_FAILED_BATCHES = 2;
/** A 429 whose body says this is a quota no short wait will refill (Gemini's per-day limits, OpenAI's billing quota). */
const LASTING_QUOTA = /per ?day|daily|insufficient_quota|exceeded your current quota/i;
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
  const isOnline = options.isOnline ?? defaultIsOnline;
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
  // The same resolution the store binds keys with (lib/store.ts), so the key goes where it was saved for.
  const baseUrl = resolveBaseUrl(settings);
  const callDelay = options.callDelayMs ?? preset?.delayMs ?? 0;
  let callsStarted = 0;
  /** Whether the run already used its one retry of a 429. */
  let quotaRetried = false;
  /** Batches that failed after every retry since the last call that went through. */
  let failStreak = 0;
  /** Set when the run stopped early because of failStreak, for the diagnostic line. */
  let gaveUpNote = '';

  /** The character table sent with every translation call, once known. */
  let cast: Cast | undefined;
  /** Calls that carried glossary entries, for the diagnostic line. */
  let glossaryCalls = 0;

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
    /** Whether a 429 may use the run's one quota retry. Not for the optional cast call. */
    quotaRetry = true,
  ): Promise<{ text: string; finish: string | null; broken: boolean; stalled: boolean }> {
    if (callsStarted++ && callDelay) await sleep(callDelay, signal);
    for (let attempt = 0; ;) {
      signal?.throwIfAborted();
      result.calls++;
      let failure: TranslateFailure;
      let timedOut: boolean;
      let lastingQuota: boolean;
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
          firstByteTimeoutMs: options.llmTimeouts?.firstByteMs,
          idleTimeoutMs: options.llmTimeouts?.idleMs,
        });
        const broken = !!res.broken;
        const stalled = broken && !!res.stalled;
        outcomes.push(`${label} ${stalled ? 'stream stalled' : broken ? 'stream broke' : (res.finish ?? 'no reason')}`);
        failStreak = 0;
        return { text: res.text, finish: broken ? null : res.finish, broken, stalled };
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        failure = classifyLlmError(e);
        timedOut = e instanceof LlmTimeoutError;
        lastingQuota = failure.code === 'quota' && e instanceof LlmError && LASTING_QUOTA.test(e.message);
      }
      // A timeout means the request went out; only an unanswered request while offline is put down to the browser.
      const offline = failure.code === 'network' && !timedOut && !isOnline();
      outcomes.push(`${label} ${outcomeOf(failure, timedOut, offline, lastingQuota)}`);
      if (failure.code === 'quota' && quotaRetry && !quotaRetried && !lastingQuota) {
        quotaRetried = true;
        const wait = options.quotaRetryDelayMs ?? QUOTA_RETRY_DELAY_MS;
        console.warn(`translate: ${failure.message}, retrying once in ${wait} ms`);
        await waitForServer(wait, 'quota');
        continue;
      }
      const transient = isTransient(failure);
      if (!transient || offline || attempt >= delays.length) throw new Stop(failure, transient);
      const wait = delays[attempt++]!;
      console.warn(`translate: ${failure.message}, retrying in ${wait} ms`);
      await waitForServer(wait, failure.code === 'network' && !timedOut ? 'network' : 'server');
    }
  }

  /**
   * A translation call: the cast (if any), then the glossary entries found in `sources` (the source of the lines to
   * translate), in front of `user`; the reply parsed into number -> text.
   */
  async function call(
    user: string,
    sources: readonly string[],
    /** The numbers the reply should answer, one per source. */
    numbers: readonly number[],
    label: string,
  ): Promise<{ map: Map<number, string>; finish: string | null; broken: boolean; stalled: boolean }> {
    const terms = selectGlossary(options.glossary, sources);
    if (terms.length) glossaryCalls++;
    // Each translated line is about 15 to 25 tokens, plus headroom for models that reason first.
    const res = await send(
      BATCH_SYSTEM,
      withCast(cast, withGlossary(terms, user)),
      sources.length * 40 + 2000,
      label,
      retryDelays,
    );
    const map = parseBatch(res.text, numbers);
    // A reply cut by a token limit, a filter or a broken stream may end mid-sentence: its last line cannot be trusted,
    // so it counts as missing and goes again. The last line is the one written last (parseBatch keeps that order), not
    // the highest number, since a reply may come in any order. A clean stream with no reason at all keeps it (some
    // OpenAI-compatible servers never send one, and dropping a line every call would leave it untranslated for good).
    // Only known cut-off reasons count: an unknown one is a server's own name for a normal end. A one-line request
    // whose reply ends on a cut-off reason keeps its line (the output checks in `take` still apply): sent alone it
    // can be split no further, and resending it would only end the same way.
    if (res.broken || (isCutFinish(res.finish) && numbers.length > 1)) {
      const last = [...map.keys()].at(-1);
      if (last !== undefined) map.delete(last);
    }
    return { map, finish: res.finish, broken: res.broken, stalled: res.stalled };
  }

  /** Sleeps `ms` in steps of WAIT_TICK_MS, telling `onWait` the seconds left before each step. */
  async function waitForServer(ms: number, reason: WaitReason): Promise<void> {
    try {
      for (let left = ms; left > 0; left -= WAIT_TICK_MS) {
        options.onWait?.({ seconds: Math.ceil(left / 1000), reason });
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
    // An ad line (lib/ad-cue.ts): shown as a note so viewers know why nothing is translated there.
    if (isAdReply(vi)) {
      cues[i]!.text = AD_CUE_TEXT;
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
    const { map, finish, broken, stalled } = await call(
      buildBatchMessage('', previous, lines, start + 1),
      lines,
      range(start + 1, end),
      label,
    );
    for (let i = start; i < end; i++) take(map, i);
    const missing = range(start, end - 1).filter((i) => reasons.get(i) === 'missing');
    const cut = !isNormalFinish(finish);
    if (cut || missing.length >= SPLIT_MISSING)
      cuts.push(`${label} ended ${endedHow(finish, broken, stalled)} with ${missing.length} missing`);
    if (!missing.length || depth <= 0 || (!cut && missing.length < SPLIT_MISSING)) return;
    const size = Math.ceil((end - start) / 2);
    for (const [from, to] of runs(missing))
      for (let s = from; s <= to; s += size) await batch(s, Math.min(to + 1, s + size), depth - 1);
  }

  // What to translate: the runs of cues left without text above (every cue, unless kept).
  const todo = runs(range(0, cues.length - 1).filter((i) => cues[i]!.text === undefined));
  /** Lines this run translates. */
  const sent = new Set(todo.flatMap(([from, to]) => range(from, to)));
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
      failStreak++;
      return false;
    }
  }

  /** Whether enough batches failed in a row, with nothing going through, that the rest would fail too. */
  const givingUp = () => failStreak >= GIVE_UP_AFTER_FAILED_BATCHES;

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
          false,
        );
        const parsed = parseCast(res.text);
        if (typeof parsed === 'string') {
          castNote = `skipped, reply ${parsed} (ended ${endedHow(res.finish, res.broken, res.stalled)})`;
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
      if (givingUp()) {
        for (const [s, e] of failed) failedNotes.push(`${s + 1}-${e} failed`);
        gaveUpNote = `${failStreak} batches in a row failed, ${total - b - 1} batches and the final round skipped`;
        throw new Stop(lastFailure!, true);
      }
    }

    // The final round: back to the batches that failed, sending only their lines still without text.
    if (failed.length) {
      lastFailure = undefined;
      for (let f = 0; f < failed.length; f++) {
        const [start, end] = failed[f]!;
        const left = range(start, end - 1).filter((i) => cues[i]!.text === undefined);
        let ok = true;
        for (const [from, to] of runs(left)) {
          if (!(await tryBatch(from, to + 1))) ok = false;
          if (givingUp()) break;
        }
        failedNotes.push(`${start + 1}-${end} failed, final round ${ok ? 'ok' : 'failed'}`);
        if (givingUp()) {
          const skipped = failed.length - f - 1;
          if (skipped)
            gaveUpNote = `${failStreak} batches in a row failed, ${skipped} batches of the final round skipped`;
          break;
        }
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
        const { map, finish, broken, stalled } = await call(
          buildRepairMessage(excerpts),
          targets.map((i) => cues[i]!.source),
          targets.map((i) => i + 1),
          `repair of ${targets.length}`,
        );
        if (!isNormalFinish(finish))
          cuts.push(`repair of ${targets.length} ended ${endedHow(finish, broken, stalled)}`);
        for (const i of targets) take(map, i);
      }
      options.onProgress?.(total, total, snapshot());
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    result.failure = e.failure;
  }

  if (cast) result.cast = cast;
  // Only lines this run was asked to translate (`sent`): kept and hand-edited lines are not its doing.
  let glossaryNote = '';
  if (options.glossary?.length) {
    const check = checkGlossary(cues, options.glossary, (i) => sent.has(i));
    result.glossaryMisses = check.misses.map((m) => m.index);
    glossaryNote =
      `; glossary: ${options.glossary.length} entries, sent with ${glossaryCalls} calls, ` +
      `${check.withTerms} translated lines with a term, ${check.misses.length} missing a rendering` +
      (check.misses.length ? ` (first at line ${check.misses[0]!.index + 1})` : '');
  }
  result.errors = [...reasons].sort(([a], [z]) => a - z).map(([index, reason]) => ({ index, reason }));
  const left = cues.filter((c) => c.text === undefined).length;
  result.diag =
    `translated ${cues.length - left}/${cues.length} lines with ${settings.model} in ${result.calls} calls` +
    `; cast: ${castNote}` +
    glossaryNote +
    `; replies cut short: ${cuts.length ? cuts.join('; ') : 'none'}` +
    (failedNotes.length ? `; batches failed after retries: ${failedNotes.join('; ')}` : '') +
    (gaveUpNote ? `; gave up early: ${gaveUpNote}` : '') +
    `; lines left without text: ${left}` +
    (result.errors.length ? ` (first at line ${result.errors[0]!.index + 1})` : '') +
    (result.failure ? `; stopped: ${result.failure.message}` : '') +
    `; call outcomes: ${outcomes.length ? outcomes.join(', ') : 'none'}`;
  return result;
}

function countCast(cast: Cast): string {
  return `${cast.members.length} characters, ${cast.address.length} pairs`;
}

function endedHow(finish: string | null, broken: boolean, stalled = false): string {
  if (stalled) return 'with a stalled stream';
  return broken ? 'with a broken stream' : (finish ?? 'without a reason');
}

/** A failed call for the diagnostic line. */
function outcomeOf(failure: TranslateFailure, timedOut: boolean, offline: boolean, lastingQuota: boolean): string {
  if (failure.status !== undefined) return `HTTP ${failure.status}${lastingQuota ? ' (quota used up)' : ''}`;
  if (timedOut) return 'timeout';
  return offline ? 'network error (offline)' : 'network error';
}

/** `navigator.onLine`, read as online where there is no navigator or it does not say (Node). */
function defaultIsOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * Maps an error from callLlm to a failure whose message carries no response body (it could echo the key).
 * 401/403 and Gemini's 400 API_KEY_INVALID are `bad-key`, 429 is `quota`, 5xx is `server`, any other is `provider`,
 * anything that is not an HTTP answer (a timeout included) is `network`. Also used by the popup's key test (lib/key-test.ts).
 */
export function classifyLlmError(e: unknown): TranslateFailure {
  // The timeout's message is ours (seconds waited), never the provider's.
  if (e instanceof LlmTimeoutError) return { code: 'network', message: e.message };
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
