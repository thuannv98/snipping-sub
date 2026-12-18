// Batch translation against a fake provider on a local HTTP server, ported from spike-tests/mock.mjs. A real server
// (rather than a fetch stub) exercises callLlm's request building and SSE parsing for all three API styles.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fromLlmProvider,
  REPAIR_MAX_LINES,
  toLlmProvider,
  translateCues,
  type TranslateOptions,
} from '../../lib/translate';
import type { Cue, Settings } from '../../lib/types';

const KEY = 'sk-test-SECRET-1234567890';

type Seen = { url: string; headers: http.IncomingHttpHeaders; body: any; user: string };
type Reply = { status: number; body: string } | { lines: string; finish?: string };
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

function sse(url: string, text: string, finish?: string): string[] {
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

beforeEach(() => {
  seen = [];
  sleeps = [];
  progress = [];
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
    sleep: async (ms) => void sleeps.push(ms),
    onProgress: (done, total) => void progress.push([done, total]),
    ...patch,
  };
}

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

  it('translates 200 cues in exactly two calls, the second with the last 5 cues as marked context', async () => {
    const r = await translateCues(makeCues(200), settings(), options());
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

  it('retries a 503 after 2 s and 6 s, then succeeds', async () => {
    reply = (s, n) => (n < 2 ? { status: 503, body: '{"error":"busy"}' } : translateAll(s.user));
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(3);
    expect(sleeps).toEqual([2000, 6000]);
    expect(r.failure).toBeUndefined();
    expect(r.cues.every((c) => c.text)).toBe(true);
  });

  it('stops with provider after a third 503', async () => {
    reply = () => ({ status: 503, body: 'busy' });
    const r = await translateCues(makeCues(55), settings(), options());
    expect(seen).toHaveLength(3);
    expect(r.failure).toMatchObject({ code: 'provider', status: 503 });
    expect(r.cues.every((c) => c.text === undefined)).toBe(true);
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
    const r = await translateCues(makeCues(200), settings(), options());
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

  it('retries network errors, then stops with network', async () => {
    const closed = http.createServer();
    await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((ok) => closed.close(() => ok()));
    const r = await translateCues(makeCues(5), settings({ baseUrl: `http://127.0.0.1:${port}/v1` }), options());
    expect(r.failure?.code).toBe('network');
    expect(r.calls).toBe(3);
    expect(sleeps).toEqual([2000, 6000]);
  });

  it('rejects when aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(translateCues(makeCues(5), settings(), options({ signal: ac.signal }))).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it('waits the Gemini preset delay between calls', async () => {
    const s = settings({ provider: 'gemini', model: 'gemini-3.1-flash-lite' });
    await translateCues(makeCues(200), s, options());
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([4500]);
  });
});

/** Numbers of the lines a request asks to translate. */
const asked = (user: string) => [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));

describe('replies cut short', () => {
  it('sends the lines a cut-off reply left out again in halves, and notes why it stopped', async () => {
    // Like a real run: the first reply stopped after 46 of 150 lines.
    reply = (s, n) =>
      n === 0 ? { ...translateAll(s.user, (k) => k > 46), finish: 'MAX_TOKENS' } : translateAll(s.user);
    const r = await translateCues(makeCues(187), settings({ provider: 'gemini', model: 'fake' }), options());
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
    const r = await translateCues(makeCues(187), settings(), options());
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

describe('what leaves the machine', () => {
  it('sends only source text: no timestamps, read counts or times', async () => {
    const cues = makeCues(200).map((c) => ({ ...c, readCount: 7777 }));
    await translateCues(cues, settings(), options());
    expect(seen).toHaveLength(2);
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
