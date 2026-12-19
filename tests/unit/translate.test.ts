// Batch translation against a fake provider on a local HTTP server, ported from spike-tests/mock.mjs. A real server
// (rather than a fetch stub) exercises callLlm's request building and SSE parsing for all three API styles.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BATCH_SIZE,
  fromLlmProvider,
  keepsText,
  REPAIR_MAX_LINES,
  toLlmProvider,
  translateCues,
  type TranslateOptions,
} from '../../lib/translate';
import type { Cast, Cue, Settings } from '../../lib/types';

const KEY = 'sk-test-SECRET-1234567890';

type Seen = { url: string; headers: http.IncomingHttpHeaders; body: any; user: string };
/**
 * `finish: null` ends the stream cleanly with no finish reason; `broken` sends the text, then drops the connection
 * before any finish reason, like a stream cut by the provider.
 */
type Reply = { status: number; body: string } | { lines: string; finish?: string | null; broken?: boolean };
/** Decides the reply to the n-th request (0-based). Default: translate every numbered line. */
let reply: (req: Seen, n: number) => Reply;
let seen: Seen[];
let server: http.Server;
let baseUrl: string;

/** The fake translation of line n: "V<n>". */
function translateAll(user: string, skip: (n: number) => boolean = () => false): { lines: string } {
  const out: string[] = [];
  for (const line of user.split('\n')) {
    const m = /^(\d+)\. /.exec(line);
    if (m && !skip(Number(m[1]))) out.push(`${m[1]}. V${m[1]}`);
  }
  return { lines: out.join('\n') };
}

const d = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

function sse(url: string, text: string, finish?: string | null): string[] {
  if (finish === null) return [d({ choices: [{ delta: { content: text } }] })];
  // Split the text so each style streams it in two pieces.
  const [a, b] = [text.slice(0, 5), text.slice(5)];
  if (url.includes('streamGenerateContent'))
    return [
      d({ candidates: [{ content: { parts: [{ text: a }] } }] }),
      d({ candidates: [{ content: { parts: [{ text: b }] }, finishReason: finish ?? 'STOP' }], usageMetadata: {} }),
    ];
  if (url.endsWith('/messages'))
    return [
      `event: message_start\n` + d({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
      d({ type: 'content_block_delta', delta: { type: 'text_delta', text: a } }),
      d({ type: 'content_block_delta', delta: { type: 'text_delta', text: b } }),
      d({ type: 'message_delta', delta: { stop_reason: finish ?? 'end_turn' }, usage: { output_tokens: 1 } }),
    ];
  return [
    d({ choices: [{ delta: { content: a } }] }),
    d({ choices: [{ delta: { content: b }, finish_reason: finish ?? 'stop' }] }),
    'data: [DONE]\n\n',
  ];
}

function userText(url: string, body: any): string {
  if (url.includes('streamGenerateContent')) return body.contents[0].parts[0].text;
  if (url.endsWith('/messages')) return body.messages[0].content;
  return body.messages[1].content;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const s: Seen = { url: req.url!, headers: req.headers, body, user: userText(req.url!, body) };
      const r = reply(s, seen.length);
      seen.push(s);
      if ('status' in r) {
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        return res.end(r.body);
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (r.broken) {
        // The text arrives, then the connection is reset with no finish reason.
        res.write(d({ choices: [{ delta: { content: r.lines } }] }), () => res.destroy());
        return;
      }
      for (const e of sse(req.url!, r.lines, r.finish)) res.write(e);
      res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

let sleeps: number[];
let progress: Array<[number, number]>;
/** Every onWait call: the seconds left, or null when a wait ends. */
let waitTicks: Array<number | null>;
/** The length of each wait for the server, in seconds (the first tick of each). */
const waits = () => waitTicks.filter((w, k) => w !== null && (k === 0 || waitTicks[k - 1] === null));

beforeEach(() => {
  seen = [];
  sleeps = [];
  progress = [];
  waitTicks = [];
  reply = (s) => translateAll(s.user);
});

function settings(patch: Partial<Settings> = {}): Settings {
  return {
    provider: 'openai-compatible',
    model: 'fake-model',
    baseUrl,
    scanRate: 8,
    sourceLang: 'zh-Hans',
    targetLang: 'vi',
    cueLeadSeconds: 0.2,
    ...patch,
  };
}

function options(patch: Partial<TranslateOptions> = {}): TranslateOptions {
  return {
    apiKey: KEY,
    // A fake clock: nothing really sleeps.
    sleep: async (ms) => void sleeps.push(ms),
    onProgress: (done, total) => void progress.push([done, total]),
    onWait: (w) => void waitTicks.push(w ? w.seconds : null),
    ...patch,
  };
}

/** Numbers of the lines a request asks to translate. */
const asked = (user: string) => [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));

/** n cues with distinctive times (start 61.234 s and on) and source text 句子<k>. */
function makeCues(n: number): Cue[] {
  return Array.from({ length: n }, (_, k) => ({ start: 61.234 + k * 2, end: 62.5 + k * 2, source: `句子${k + 1}` }));
}

describe('translateCues', () => {
  it('translates 55 cues in a single call', async () => {
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(1);
    expect(r.calls).toBe(1);
    expect(r.failure).toBeUndefined();
    expect(r.errors).toEqual([]);
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 55 }, (_, k) => `V${k + 1}`));
    expect(r.cues[0]).toMatchObject({ start: 61.234, end: 62.5, source: '句子1' });
    expect(progress).toEqual([[1, 1]]);
  });

  it('sends 80 cues per call by default', async () => {
    expect(DEFAULT_BATCH_SIZE).toBe(80);
    const r = await translateCues(makeCues(200), settings(), options());
    expect(seen.map((s) => asked(s.user).length)).toEqual([80, 80, 40]);
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
  });

  it('translates 200 cues in batches of 150 in exactly two calls, the second with 5 cues of context', async () => {
    const r = await translateCues(makeCues(200), settings(), options({ batchSize: 150 }));
    expect(seen).toHaveLength(2);
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);

    const second = seen[1]!.user;
    expect(second).not.toMatch(/^145\. /m);
    for (let n = 146; n <= 150; n++) {
      expect(second).toContain(`> 句子${n} => V${n}`);
      expect(second).not.toMatch(new RegExp(`^${n}\\. `, 'm'));
    }
    expect(second).toMatch(/^151\. 句子151$/m);
    expect(second).toMatch(/do not translate them again/);
    expect(seen[0]!.user).not.toContain('CONTEXT');
  });

  it('honours a custom batch size', async () => {
    await translateCues(makeCues(10), settings(), options({ batchSize: 4 }));
    expect(seen).toHaveLength(3);
    expect(progress.map(([d]) => d)).toEqual([1, 2, 3]);
  });

  it('makes exactly one repair call for a dropped line, with neighbours as context', async () => {
    reply = (s, n) => translateAll(s.user, (line) => n === 0 && line === 3);
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(2);
    expect(r.cues[2]!.text).toBe('V3');
    expect(r.errors).toEqual([]);

    const repair = seen[1]!.user;
    expect(repair.match(/^\d+\. /gm)).toEqual(['3. ']);
    expect(repair).toContain('> 句子1 => V1');
    expect(repair).toContain('> 句子5 => V5');
    expect(repair).not.toContain('句子6');
  });

  it('repairs bad lines too, all in one call', async () => {
    reply = (s, n) => {
      if (n > 0) return translateAll(s.user);
      const out = translateAll(s.user).lines.replace('2. V2', '2. ').replace('30. V30', '30. 还是中文');
      return { lines: out.replace('50. V50', '50. <tool_call>') };
    };
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(2);
    expect(seen[1]!.user.match(/^\d+\. /gm)).toEqual(['2. ', '30. ', '50. ']);
    expect(seen[1]!.user.split('\n---\n')).toHaveLength(3);
    expect([r.cues[1]!.text, r.cues[29]!.text, r.cues[49]!.text]).toEqual(['V2', 'V30', 'V50']);
  });

  it('sends an English line back through the repair round (B-04)', async () => {
    reply = (s, n) =>
      n === 0 ? { lines: translateAll(s.user).lines.replace('7. V7', '7. Two days later') } : translateAll(s.user);
    const r = await translateCues(makeCues(10), settings(), options());
    expect(seen).toHaveLength(2);
    expect(asked(seen[1]!.user)).toEqual([7]);
    expect(r.cues[6]!.text).toBe('V7');
    expect(r.errors).toEqual([]);
  });

  it('lists a line still English after the repair round with reason english', async () => {
    reply = (s) => ({ lines: translateAll(s.user).lines.replace('7. V7', '7. What are you doing') });
    const r = await translateCues(makeCues(10), settings(), options());
    expect(r.cues[6]!.text).toBeUndefined();
    expect(r.errors).toEqual([{ index: 6, reason: 'english' }]);
  });

  it('leaves text empty and reports lines still bad after the repair round', async () => {
    reply = (s) => translateAll(s.user, (line) => line === 3);
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(2);
    expect(r.cues[2]!.text).toBeUndefined();
    expect(r.errors).toEqual([{ index: 2, reason: 'missing' }]);
    expect(r.failure).toBeUndefined();
  });

  it('keeps "-" (not dialogue) as an empty translation, not an error', async () => {
    reply = (s) => ({ lines: translateAll(s.user).lines.replace('4. V4', '4. -') });
    const r = await translateCues(makeCues(5), settings(), options());
    expect(seen).toHaveLength(1);
    expect(r.cues[3]!.text).toBe('');
    expect(r.errors).toEqual([]);
  });

  it('stops at once with bad-key on 401', async () => {
    reply = () => ({ status: 401, body: '{"error":"invalid key"}' });
    const r = await translateCues(makeCues(200), settings(), options());
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(r.failure).toMatchObject({ code: 'bad-key', status: 401 });
  });

  it('maps 403 to bad-key and Gemini 400 API_KEY_INVALID to bad-key', async () => {
    reply = () => ({ status: 403, body: 'forbidden' });
    expect((await translateCues(makeCues(3), settings(), options())).failure?.code).toBe('bad-key');
    reply = () => ({
      status: 400,
      body: '{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    });
    const r = await translateCues(makeCues(3), settings({ provider: 'gemini' }), options({ callDelayMs: 0 }));
    expect(r.failure?.code).toBe('bad-key');
  });

  it('stops at once with quota on 429', async () => {
    reply = () => ({ status: 429, body: '{"error":"rate"}' });
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(1);
    expect(r.failure).toMatchObject({ code: 'quota', status: 429 });
  });

  it('stops at once with provider on another 4xx', async () => {
    reply = () => ({ status: 404, body: 'no such model' });
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(1);
    expect(r.failure).toMatchObject({ code: 'provider', status: 404 });
  });

  it('keeps the first batch when a later batch fails', async () => {
    reply = (s, n) => (n === 0 ? translateAll(s.user) : { status: 429, body: '' });
    const r = await translateCues(makeCues(200), settings(), options({ batchSize: 150 }));
    expect(r.failure?.code).toBe('quota');
    expect(r.cues[149]!.text).toBe('V150');
    expect(r.cues[150]!.text).toBeUndefined();
    expect(progress).toEqual([[1, 2]]);
  });

  it('reports no-key without calling the provider', async () => {
    for (const apiKey of [undefined, '', '   ']) {
      const r = await translateCues(makeCues(5), settings(), options({ apiKey }));
      expect(r.failure?.code).toBe('no-key');
    }
    expect(seen).toHaveLength(0);
  });

  it('retries network errors, gives the batch a final round, then stops with network', async () => {
    const closed = http.createServer();
    await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((ok) => closed.close(() => ok()));
    const r = await translateCues(makeCues(5), settings({ baseUrl: `http://127.0.0.1:${port}/v1` }), options());
    expect(r.failure?.code).toBe('network');
    // Five tries, then five more in the final round.
    expect(r.calls).toBe(10);
    expect(waits()).toEqual([2, 6, 15, 30, 2, 6, 15, 30]);
    expect(r.diag).toContain('1-5 network error');
  });

  it('rejects when aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(translateCues(makeCues(5), settings(), options({ signal: ac.signal }))).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it('waits the Gemini preset delay between calls', async () => {
    const s = settings({ provider: 'gemini', model: 'gemini-3.1-flash-lite' });
    await translateCues(makeCues(200), s, options({ batchSize: 150 }));
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([4500]);
  });
});

describe('replies cut short', () => {
  it('sends the lines a cut-off reply left out again in halves, and notes why it stopped', async () => {
    // Like a real run: the first reply stopped after 46 of 150 lines.
    reply = (s, n) =>
      n === 0 ? { ...translateAll(s.user, (k) => k > 46), finish: 'MAX_TOKENS' } : translateAll(s.user);
    const r = await translateCues(
      makeCues(187),
      settings({ provider: 'gemini', model: 'fake' }),
      options({ batchSize: 150 }),
    );
    expect(r.errors).toEqual([]);
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    expect(asked(seen[1]!.user)).toEqual(Array.from({ length: 75 }, (_, k) => 47 + k));
    expect(asked(seen[2]!.user)).toEqual(Array.from({ length: 29 }, (_, k) => 122 + k));
    // The resent half carries the lines before it as context.
    expect(seen[1]!.user).toContain('> 句子46 => V46');
    expect(r.diag).toContain('1-150 ended MAX_TOKENS with 104 missing');
    expect(r.diag).toContain('translated 187/187 lines');
  });

  it('treats a reply missing many lines as cut short even when it says it finished', async () => {
    reply = (s, n) => (n === 0 ? translateAll(s.user, (k) => k > 40) : translateAll(s.user));
    const r = await translateCues(makeCues(55), settings(), options());
    expect(r.errors).toEqual([]);
    expect(asked(seen[1]!.user)).toEqual(Array.from({ length: 15 }, (_, k) => 41 + k));
    expect(r.diag).toContain('1-55 ended stop with 15 missing');
  });

  it('gives up on lines the model never answers: bounded splits, small repair calls, lines listed', async () => {
    const refused = (k: number) => k >= 47 && k <= 150;
    reply = (s) => ({ ...translateAll(s.user, refused), finish: 'OTHER' });
    const r = await translateCues(makeCues(187), settings(), options({ batchSize: 150 }));
    expect(r.errors).toHaveLength(104);
    expect(r.errors[0]).toEqual({ index: 46, reason: 'missing' });
    expect(r.cues[45]!.text).toBe('V46');
    expect(r.cues[150]!.text).toBe('V151');
    // 1 batch, 2 halves, 4 quarters for the first 150; 1 for the rest; then repairs of at most 40 lines each.
    const repairs = seen.slice(8);
    expect(seen.length - repairs.length).toBe(8);
    expect(repairs).toHaveLength(Math.ceil(104 / REPAIR_MAX_LINES));
    for (const req of repairs) expect(asked(req.user).length).toBeLessThanOrEqual(REPAIR_MAX_LINES);
    expect(r.diag).toContain('lines left without text: 104 (first at line 47)');
  });

  it('with keepTranslated, sends only the lines that have no text yet', async () => {
    const cues = makeCues(20).map((c, k) => (k >= 5 && k < 9 ? c : { ...c, text: k === 0 ? '' : `old ${k}` }));
    const r = await translateCues(cues, settings(), options({ keepTranslated: true }));
    expect(seen).toHaveLength(1);
    expect(asked(seen[0]!.user)).toEqual([6, 7, 8, 9]);
    expect(r.cues.map((c) => c.text).slice(0, 10)).toEqual([
      '',
      'old 1',
      'old 2',
      'old 3',
      'old 4',
      'V6',
      'V7',
      'V8',
      'V9',
      'old 9',
    ]);
  });
});

/** A 503 for every request that asks for line `n`. */
const busyFor = (n: number) => (s: Seen) => asked(s.user).includes(n);

describe('busy provider and broken streams (B-03)', () => {
  it('503 three times, then a success on the fourth try: done, no error', async () => {
    reply = (s, n) => (n < 3 ? { status: 503, body: '{"error":"overloaded"}' } : translateAll(s.user));
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(4);
    expect(waits()).toEqual([2, 6, 15]);
    expect(r.failure).toBeUndefined();
    expect(r.errors).toEqual([]);
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    expect(r.diag).toContain('call outcomes: 1-55 HTTP 503, 1-55 HTTP 503, 1-55 HTTP 503, 1-55 stop');
  });

  it('counts each wait down once a second on a fake clock, and ends it with null', async () => {
    reply = (s, n) => (n === 0 ? { status: 502, body: '' } : translateAll(s.user));
    await translateCues(makeCues(5), settings(), options({ retryDelaysMs: [2500] }));
    expect(waitTicks).toEqual([3, 2, 1, null]);
    expect(sleeps).toEqual([1000, 1000, 500]);
  });

  it('waits 2, 6, 15 and 30 s by default, five tries in all', async () => {
    reply = (s, n) => (n < 4 ? { status: 500, body: '' } : translateAll(s.user));
    const r = await translateCues(makeCues(5), settings(), options());
    expect(waits()).toEqual([2, 6, 15, 30]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(53_000);
    expect(r.failure).toBeUndefined();
  });

  it('a stream cut midway in the second of three batches: all three batches end complete', async () => {
    reply = (s, n) => (n === 1 ? { ...translateAll(s.user, (k) => k > 120), broken: true } : translateAll(s.user));
    const r = await translateCues(makeCues(240), settings(), options());
    expect(r.failure).toBeUndefined();
    expect(r.errors).toEqual([]);
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    // The 40 lines that arrived are kept; only the 40 lost ones go again.
    expect(asked(seen[2]!.user)).toEqual(Array.from({ length: 40 }, (_, k) => 121 + k));
    expect(r.diag).toContain('81-160 ended with a broken stream with 40 missing');
    expect(r.diag).toContain('81-160 stream broke');
  });

  it('a stream that ends with no finish reason is cut short too, and noted as such', async () => {
    reply = (s, n) => (n === 0 ? { ...translateAll(s.user, (k) => k > 30), finish: null } : translateAll(s.user));
    const r = await translateCues(makeCues(55), settings(), options());
    expect(r.cues.every((c) => c.text)).toBe(true);
    expect(r.diag).toContain('1-55 ended without a reason with 25 missing');
    expect(r.diag).toContain('call outcomes: 1-55 no reason, 31-55 stop');
  });

  it('a batch failing after every retry: later batches go on, the final round brings it back', async () => {
    let busy = 0;
    reply = (s) => (busyFor(81)(s) && busy++ < 5 ? { status: 503, body: '' } : translateAll(s.user));
    const r = await translateCues(makeCues(240), settings(), options());
    expect(r.failure).toBeUndefined();
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    // Batch 1, batch 2 five times, batch 3, then batch 2 again.
    expect(seen.map((x) => asked(x.user)[0])).toEqual([1, 81, 81, 81, 81, 81, 161, 81]);
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
      [3, 3],
    ]);
    expect(r.diag).toContain('batches failed after retries: 81-160 failed, final round ok');
  });

  it('a batch failing for good: the others are translated, the error counts exactly the lines left', async () => {
    reply = (s) => (busyFor(81)(s) ? { status: 503, body: '' } : translateAll(s.user));
    const r = await translateCues(makeCues(240), settings(), options());
    expect(r.failure).toMatchObject({ code: 'server', status: 503 });
    const left = r.cues.flatMap((c, k) => (c.text === undefined ? [k + 1] : []));
    expect(left).toEqual(Array.from({ length: 80 }, (_, k) => 81 + k));
    expect(r.diag).toContain('lines left without text: 80');
    expect(r.diag).toContain('81-160 failed, final round failed');
    // Five tries, five more in the final round; the repair round is skipped.
    expect(r.calls).toBe(1 + 5 + 1 + 5);
    // The last progress report carries the batches that went through, to be saved.
    expect(progress[progress.length - 1]).toEqual([3, 3]);

    // "Continue translating" sends only those 80 lines.
    seen = [];
    reply = (s) => translateAll(s.user);
    const again = await translateCues(r.cues, settings(), options({ keepTranslated: true }));
    expect(seen).toHaveLength(1);
    expect(asked(seen[0]!.user)).toEqual(left);
    expect(again.failure).toBeUndefined();
    expect(again.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
  });

  it('records how every call ended: finish reason, cut, HTTP status', async () => {
    reply = (s, n) => {
      if (n === 0) return { ...translateAll(s.user, (k) => k > 70), finish: 'length' };
      if (n === 1) return { status: 503, body: '' };
      if (n === 2) return { ...translateAll(s.user), finish: 'content_filter' };
      return translateAll(s.user);
    };
    const r = await translateCues(makeCues(80), settings(), options());
    expect(r.diag).toContain('call outcomes: 1-80 length, 71-80 HTTP 503, 71-80 content_filter');
  });

  it('stops waiting when aborted, and clears the wait', async () => {
    reply = () => ({ status: 503, body: '' });
    const ac = new AbortController();
    const sleep = async (_ms: number, signal?: AbortSignal) => {
      ac.abort(new Error('stopped'));
      signal?.throwIfAborted();
    };
    await expect(translateCues(makeCues(5), settings(), options({ signal: ac.signal, sleep }))).rejects.toThrow(
      'stopped',
    );
    expect(waitTicks).toEqual([2, null]);
    expect(seen).toHaveLength(1);
  });

  it('a 5xx that outlasts everything is a server error; a 4xx still stops at once', async () => {
    reply = () => ({ status: 503, body: 'busy' });
    const r = await translateCues(makeCues(55), settings(), options());
    expect(r.failure).toMatchObject({ code: 'server', status: 503 });
    expect(r.cues.every((c) => c.text === undefined)).toBe(true);

    seen = [];
    reply = (s, n) => (n === 0 ? translateAll(s.user) : { status: 404, body: 'no model' });
    const r2 = await translateCues(makeCues(240), settings(), options());
    expect(seen).toHaveLength(2);
    expect(r2.failure).toMatchObject({ code: 'provider', status: 404 });
  });
});

describe('lines the user edited (B-06)', () => {
  it('are never sent or changed, with or without keepTranslated', async () => {
    for (const keepTranslated of [false, true]) {
      seen = [];
      const cues = makeCues(6).map((c, k) => ({ ...c, text: `old ${k + 1}` }));
      cues[2] = { ...cues[2]!, text: 'sửa tay', edited: true };
      const r = await translateCues(cues, settings(), options({ keepTranslated }));
      const sent = seen.flatMap((s) => asked(s.user));
      expect(sent).not.toContain(3);
      expect(r.cues[2]).toEqual(cues[2]);
      if (keepTranslated) expect(sent).toEqual([]);
      else {
        expect(sent).toEqual([1, 2, 4, 5, 6]);
        expect(r.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'sửa tay', 'V4', 'V5', 'V6']);
      }
    }
  });

  it('keepsText', () => {
    const c = { start: 0, end: 1, source: 'a' };
    expect(keepsText({ ...c, text: 'x', edited: true })).toBe(true);
    expect(keepsText({ ...c, text: 'x' })).toBe(false);
    expect(keepsText({ ...c, text: 'x' }, true)).toBe(true);
    expect(keepsText({ ...c, edited: true }, true)).toBe(false);
  });
});

describe('what leaves the machine', () => {
  it('sends only source text: no timestamps, read counts or times', async () => {
    const cues = makeCues(200).map((c) => ({ ...c, readCount: 7777 }));
    await translateCues(cues, settings(), options());
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      const body = JSON.stringify(s.body);
      expect(body).not.toMatch(/\d+:\d{2}\.\d/);
      expect(body).not.toContain('61.234');
      expect(body).not.toContain('62.5');
      expect(body).not.toContain('readCount');
      expect(body).not.toContain('7777');
    }
  });

  it('puts the key in the provider request only, never in results, errors or logs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const echo = `{"error":"Incorrect API key provided: ${KEY}"}`;
    const outputs: unknown[] = [];
    for (const status of [401, 403, 429, 400, 503]) {
      reply = () => ({ status, body: echo });
      outputs.push(await translateCues(makeCues(3), settings(), options()));
    }
    reply = (s, n) => (n % 2 ? { status: 503, body: echo } : translateAll(s.user));
    outputs.push(await translateCues(makeCues(3), settings(), options()));
    outputs.push(await translateCues(makeCues(3), settings({ baseUrl: 'http://127.0.0.1:1/v1' }), options()));

    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    for (const s of seen) expect(JSON.stringify(s.body)).not.toContain(KEY);
    for (const o of outputs) expect(JSON.stringify(o)).not.toContain('SECRET');
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(' '));
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).not.toContain('SECRET');
  });
});

afterEach(() => vi.restoreAllMocks());

describe('provider mapping', () => {
  it('maps Settings providers to lib/llm.ts providers and back', () => {
    expect(toLlmProvider('gemini')).toBe('gemini');
    expect(toLlmProvider('anthropic')).toBe('anthropic');
    expect(toLlmProvider('openai-compatible')).toBe('openai');
    for (const p of ['gemini', 'anthropic', 'openai-compatible'] as const)
      expect(fromLlmProvider(toLlmProvider(p))).toBe(p);
  });

  it.each([
    ['gemini', /\/models\/m:streamGenerateContent\?alt=sse$/, 'x-goog-api-key', KEY],
    ['anthropic', /\/messages$/, 'x-api-key', KEY],
    ['openai-compatible', /\/chat\/completions$/, 'authorization', `Bearer ${KEY}`],
  ] as const)('calls the %s API style', async (provider, path, header, value) => {
    const r = await translateCues(makeCues(3), settings({ provider, model: 'm' }), options());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toMatch(path);
    expect(seen[0]!.headers[header]).toBe(value);
    expect(r.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
  });
});

describe('character table (B-05)', () => {
  const TABLE = {
    characters: [
      { name: '甲', gender: 'male', role: 'father' },
      { name: '乙', gender: 'female', role: 'daughter' },
    ],
    address: [{ from: '乙', to: '甲', relation: 'father', self: 'con', other: 'cha' }],
  };
  const isCastCall = (s: Seen) => s.user.startsWith('SUBTITLES OF THE EPISODE');
  const castReply = (s: Seen) => (isCastCall(s) ? { lines: JSON.stringify(TABLE) } : translateAll(s.user));
  const BLOCK = '- 乙 -> 甲 (father): con / cha';

  it.each(['gemini', 'anthropic', 'openai-compatible'] as const)(
    '%s: one cast call first, then the table in front of every batch, half, final round and repair',
    async (provider) => {
      let busy = 0;
      reply = (s, n) => {
        if (isCastCall(s)) return castReply(s);
        const first = asked(s.user)[0];
        // Batch 1-4 is cut short (lines 3 and 4 come again as a half); batch 5-8 fails until the final round;
        // line 10 comes back in Chinese, so it goes to the repair round.
        if (n === 1)
          return { ...translateAll(s.user, (k) => k > 2), finish: provider === 'gemini' ? 'MAX_TOKENS' : 'length' };
        if (first === 5 && busy++ < 5) return { status: 503, body: '' };
        const out = translateAll(s.user);
        return asked(s.user).length > 1 ? { lines: out.lines.replace('10. V10', '10. 中文') } : out;
      };
      const casts: unknown[] = [];
      const r = await translateCues(
        makeCues(10),
        settings({ provider, model: 'm' }),
        options({ batchSize: 4, useCast: true, onCast: (c) => void casts.push(c) }),
      );
      expect(r.failure).toBeUndefined();
      expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
      expect(seen.filter(isCastCall)).toHaveLength(1);
      expect(isCastCall(seen[0]!)).toBe(true);
      // The cast call carries every source line, and nothing else.
      expect(seen[0]!.user).toBe(
        `SUBTITLES OF THE EPISODE:\n${makeCues(10)
          .map((c) => c.source)
          .join('\n')}`,
      );
      const batches = seen.slice(1);
      expect(batches.length).toBeGreaterThanOrEqual(9);
      for (const b of batches) {
        expect(b.user.startsWith('CHARACTERS (')).toBe(true);
        expect(b.user).toContain(BLOCK);
      }
      expect(batches.some((b) => b.user.includes('Some lines need translating again'))).toBe(true);
      expect(r.cast).toEqual({ members: TABLE.characters, address: TABLE.address });
      expect(casts).toEqual([r.cast]);
      expect(r.diag).toContain('cast: generated (2 characters, 1 pairs)');
      expect(r.diag).toContain('call outcomes: cast ');
      // Gemini gets its JSON mode on the cast call only.
      if (provider === 'gemini') {
        expect(seen[0]!.body.generationConfig.responseMimeType).toBe('application/json');
        expect(seen[1]!.body.generationConfig.responseMimeType).toBeUndefined();
      } else expect(JSON.stringify(seen[0]!.body)).not.toMatch(/response_format|responseMimeType/);
    },
  );

  it('a failing cast call is retried once, then the run translates without a table', async () => {
    reply = (s) => (isCastCall(s) ? { status: 503, body: 'busy' } : translateAll(s.user));
    const r = await translateCues(makeCues(10), settings(), options({ batchSize: 4, useCast: true }));
    expect(r.failure).toBeUndefined();
    expect(r.cues.every((c, k) => c.text === `V${k + 1}`)).toBe(true);
    expect(seen.filter(isCastCall)).toHaveLength(2);
    expect(waits()).toEqual([2]);
    for (const s of seen.filter((x) => !isCastCall(x))) expect(s.user).not.toContain('CHARACTERS');
    expect(r.cast).toBeUndefined();
    expect(r.diag).toContain('cast: skipped, Server error (HTTP 503)');
  });

  it('a cast call rejected with a 4xx or a network error is skipped too, never failing the run', async () => {
    for (const status of [400, 401, 429]) {
      seen = [];
      reply = (s) => (isCastCall(s) ? { status, body: '' } : translateAll(s.user));
      const r = await translateCues(makeCues(3), settings(), options({ useCast: true }));
      expect(r.failure).toBeUndefined();
      expect(seen.filter(isCastCall)).toHaveLength(1);
      expect(r.cues.map((c) => c.text)).toEqual(['V1', 'V2', 'V3']);
      expect(r.diag).toContain(`cast: skipped, `);
      expect(r.diag).toContain(`HTTP ${status}`);
    }
  });

  it('an unreadable or empty table is skipped, with one cast call', async () => {
    for (const lines of ['Sorry, I cannot help.', '{"characters": [', '{"characters":[],"address":[]}']) {
      seen = [];
      reply = (s) => (isCastCall(s) ? { lines } : translateAll(s.user));
      const r = await translateCues(makeCues(3), settings(), options({ useCast: true }));
      expect(r.failure).toBeUndefined();
      expect(seen.filter(isCastCall)).toHaveLength(1);
      expect(seen[1]!.user).not.toContain('CHARACTERS');
      expect(r.cast).toBeUndefined();
      expect(r.diag).toMatch(/cast: skipped, reply (no-json|bad-json|empty) \(ended stop\)/);
    }
  });

  it('off: no cast call and no table, even with a saved one', async () => {
    reply = castReply;
    const saved = { members: [{ name: '甲' }], address: [] };
    for (const patch of [{}, { useCast: false, savedCast: saved }]) {
      seen = [];
      const r = await translateCues(makeCues(10), settings(), options({ batchSize: 4, ...patch }));
      expect(seen.filter(isCastCall)).toHaveLength(0);
      for (const s of seen) expect(s.user).not.toContain('CHARACTERS');
      expect(r.cast).toBeUndefined();
      expect(r.diag).toContain('cast: off');
    }
  });

  it('reuses a saved table without a call', async () => {
    reply = castReply;
    const saved = { members: TABLE.characters as Cast['members'], address: TABLE.address };
    const onCast = vi.fn();
    const r = await translateCues(
      makeCues(10),
      settings(),
      options({ batchSize: 4, useCast: true, savedCast: saved, onCast }),
    );
    expect(seen.filter(isCastCall)).toHaveLength(0);
    expect(seen).toHaveLength(3);
    for (const s of seen) expect(s.user).toContain(BLOCK);
    expect(r.cast).toEqual(saved);
    expect(onCast).toHaveBeenCalledWith(saved);
    expect(r.diag).toContain('cast: reused (2 characters, 1 pairs)');
  });

  it('makes no cast call when there is nothing left to translate', async () => {
    reply = castReply;
    const cues = makeCues(3).map((c) => ({ ...c, text: 'x' }));
    const r = await translateCues(cues, settings(), options({ useCast: true, keepTranslated: true }));
    expect(seen).toHaveLength(0);
    expect(r.diag).toContain('cast: off');
  });

  it('counts the cast call and paces it like any other (Gemini free tier)', async () => {
    reply = castReply;
    const r = await translateCues(
      makeCues(3),
      settings({ provider: 'gemini', model: 'gemini-3.1-flash-lite' }),
      options({ useCast: true }),
    );
    expect(r.calls).toBe(2);
    expect(sleeps).toEqual([4500]);
  });

  it('rejects when aborted during the cast call', async () => {
    const ctrl = new AbortController();
    reply = (s) => {
      if (isCastCall(s)) ctrl.abort(new Error('stopped'));
      return castReply(s);
    };
    await expect(
      translateCues(makeCues(3), settings(), options({ useCast: true, signal: ctrl.signal })),
    ).rejects.toThrow('stopped');
    expect(seen.filter((s) => !isCastCall(s))).toHaveLength(0);
  });
});
