import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  badOutput,
  buildBatchMessage,
  callLlm,
  isCutFinish,
  isNormalFinish,
  LlmError,
  LlmTimeoutError,
  parseBatch,
  type LlmRequest,
} from '../../lib/llm';
import { classifyLlmError } from '../../lib/translate';

// badOutput returns English reason codes and buildBatchMessage English headings since A-04 (owner's rule: prompts
// and code in English, the model is still told to answer in Vietnamese).

/** fixtures/batch-translate-55-lines.txt: `#`, start, end, reads, source, LLM output, Chrome output, timings. */
function batchFixture(): { zh: string; vi: string }[] {
  const text = readFileSync(new URL('../../fixtures/batch-translate-55-lines.txt', import.meta.url), 'utf8');
  return text
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((f) => /^\d+$/.test(f[0] ?? ''))
    .map((f) => ({ zh: f[4]!, vi: f[5]! }));
}

describe('parseBatch', () => {
  it('reads back the 55-line batch answer from the fixture', () => {
    const lines = batchFixture();
    expect(lines).toHaveLength(55);
    const answer = lines.map((l, i) => `${i + 1}. ${l.vi}`).join('\n');
    const got = parseBatch(answer);
    expect(got.size).toBe(55);
    expect(got.get(1)).toBe('Trong đó đang làm hỷ sự.');
    expect(got.get(55)).toBe('Tẩm độc phong hầu Thiên Cơ Ẩm.');
    expect([...got.values()]).toEqual(lines.map((l) => l.vi));
  });

  it('accepts ".", ")", ":" and "-" after the number, with spaces around', () => {
    const got = parseBatch('1. một\n  2) hai\n3: ba\n4 - bốn\n5.   năm  ');
    expect([...got.entries()]).toEqual([
      [1, 'một'],
      [2, 'hai'],
      [3, 'ba'],
      [4, 'bốn'],
      [5, 'năm'],
    ]);
  });

  it('ignores lines without a number, keeps empty and "-" translations, and the last of duplicate numbers wins', () => {
    const got = parseBatch('Đây là bản dịch:\n\n7. -\n8.\n9. cũ\n9. mới\nkhông số');
    expect([...got.entries()]).toEqual([
      [7, '-'],
      [8, ''],
      [9, 'mới'],
    ]);
  });

  it('returns nothing for empty input', () => {
    expect(parseBatch('').size).toBe(0);
  });

  it('parses CRLF and bare CR line endings', () => {
    const expected = [
      [1, 'một'],
      [2, 'hai'],
      [3, 'ba'],
    ];
    expect([...parseBatch('1. một\r\n2. hai\r\n3. ba\r\n').entries()]).toEqual(expected);
    expect([...parseBatch('1. một\r2. hai\r3. ba').entries()]).toEqual(expected);
  });
});

describe('parseBatch with the expected numbers', () => {
  const nums = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => from + k);

  it('joins a translation wrapped over two lines', () => {
    const got = parseBatch('1. Anh đi đâu\nvậy?\n2. Về nhà.', nums(1, 2));
    expect([...got.entries()]).toEqual([
      [1, 'Anh đi đâu vậy?'],
      [2, 'Về nhà.'],
    ]);
  });

  it('keeps a continuation that starts with digits on its own line, never as another number', () => {
    const got = parseBatch('3. Hẹn gặp lúc\n3:00 chiều nhé.\n4. Được.\n5. Mai lúc\n4. giờ sáng\n6. Ừ.', nums(3, 6));
    expect([...got.entries()]).toEqual([
      [3, 'Hẹn gặp lúc 3:00 chiều nhé.'],
      [4, 'Được.'],
      [5, 'Mai lúc 4. giờ sáng'],
      [6, 'Ừ.'],
    ]);
  });

  it('never takes a number outside the batch, and ignores text before the first line and after a blank line', () => {
    const got = parseBatch('Đây là bản dịch:\n10. Một\n12 - người\n11. Hai\n\nGhi chú: không có.', nums(10, 11));
    expect([...got.entries()]).toEqual([
      [10, 'Một 12 - người'],
      [11, 'Hai'],
    ]);
  });

  it('reads a reply in any order by its numbers, joining wrapped lines', () => {
    const got = parseBatch('3. ba\n1. một\ntiếp\n2. hai', nums(1, 3));
    expect(Object.fromEntries(got)).toEqual({ 1: 'một tiếp', 2: 'hai', 3: 'ba' });
  });

  it('a repeated number in the list style replaces the earlier answer, never shows both', () => {
    expect(Object.fromEntries(parseBatch('4. bốn\n5. CŨ\n5. năm\n6. sáu', nums(4, 6)))).toEqual({
      4: 'bốn',
      5: 'năm',
      6: 'sáu',
    });
    expect(Object.fromEntries(parseBatch('1) CŨ\n2) hai\n1) một', nums(1, 2)))).toEqual({ 1: 'một', 2: 'hai' });
    // The whole list restated after the first: each line keeps its last answer, none is glued onto line 3.
    expect(Object.fromEntries(parseBatch('1. a\n2. b\n3. c\n\n1. A\n2. B\n3. C', nums(1, 3)))).toEqual({
      1: 'A',
      2: 'B',
      3: 'C',
    });
  });

  it('a repeated number in another style, or behind a later line, is a continuation', () => {
    const got = parseBatch('9. Hẹn lúc\n10. Gặp lúc\n10:30 sáng\n11. Ừ, 3 - 2 = 1\n3 - 2', nums(9, 11));
    expect(Object.fromEntries(got)).toEqual({ 9: 'Hẹn lúc', 10: 'Gặp lúc 10:30 sáng', 11: 'Ừ, 3 - 2 = 1 3 - 2' });
    // A reply numbered "1:" has no list style to restate in: "1: x" again reads as text.
    expect(Object.fromEntries(parseBatch('1: Lúc\n1:30 nhé\n2: Ừ', nums(1, 2)))).toEqual({ 1: 'Lúc 1:30 nhé', 2: 'Ừ' });
  });

  it('reads repair numbers that skip, in order', () => {
    expect([...parseBatch('4. bốn\n9. chín\n15. mười lăm', [4, 9, 15]).keys()]).toEqual([4, 9, 15]);
  });

  it('reads the 55-line fixture the same as without numbers', () => {
    const answer = batchFixture()
      .map((l, i) => `${i + 1}. ${l.vi}`)
      .join('\n');
    expect([...parseBatch(answer, nums(1, 55)).entries()]).toEqual([...parseBatch(answer).entries()]);
  });
});

describe('badOutput', () => {
  it('accepts every Vietnamese line of the fixture', () => {
    for (const l of batchFixture()) expect(badOutput(l.vi), l.vi).toBeNull();
  });

  it('flags empty output', () => {
    expect(badOutput('')).toBe('empty');
    expect(badOutput('  \n')).toBe('empty');
  });

  it('flags leftover Chinese characters', () => {
    expect(badOutput('里面办喜事')).toBe('han-chars');
    expect(badOutput('Chưởng quầy 沈 tới rồi')).toBe('han-chars');
  });

  it('flags tags such as <tool_call>', () => {
    expect(badOutput('<tool_call>')).toBe('markup');
    expect(badOutput('xin chào </b>')).toBe('markup');
    expect(badOutput('a <b')).toBe('markup');
  });

  it('flags English lines (B-04)', () => {
    for (const en of ['Two days later', 'What are you doing', 'two days later.', "I don't know", 'Stop him!'])
      expect(badOutput(en), en).toBe('english');
  });

  it('does not flag short Vietnamese, names or laughter as English', () => {
    for (const vi of [
      'Anh ta',
      'Sao',
      'Ok',
      'Thiên Cơ Ẩm',
      'Ha ha ha',
      'Huệ Nương!',
      'Do anh',
      'Can ca',
      'OK, đi thôi',
    ])
      expect(badOutput(vi), vi).toBeNull();
  });

  it('flags no line of the LLM column of the 55-line fixture as English', () => {
    const flagged = batchFixture().filter((l) => badOutput(l.vi) === 'english');
    expect(flagged).toEqual([]);
  });

  it('does not flag a lone "<" or the "-" placeholder', () => {
    expect(badOutput('1 < 2')).toBeNull();
    expect(badOutput('-')).toBeNull();
  });
});

describe('buildBatchMessage', () => {
  it('numbers the lines from firstNumber and leaves out an empty glossary', () => {
    expect(buildBatchMessage('  ', [], ['里面办喜事', '你送我进去'], 1)).toBe(
      'LINES TO TRANSLATE:\n1. 里面办喜事\n2. 你送我进去',
    );
  });

  it('includes the glossary and the previously translated lines', () => {
    expect(buildBatchMessage(' 沈 = Thẩm \n', [{ zh: '怎么了', vi: 'Sao thế ạ?' }], ['没什么盖头滑了'], 10)).toBe(
      'NAME GLOSSARY:\n沈 = Thẩm\n\n' +
        'CONTEXT (the lines just before this passage, already translated; do not translate them again):\n' +
        '> 怎么了 => Sao thế ạ?\n\n' +
        'LINES TO TRANSLATE:\n10. 没什么盖头滑了',
    );
  });

  it('round-trips with parseBatch: the numbers sent are the numbers read back', () => {
    const msg = buildBatchMessage('', [], ['甲', '乙', '丙'], 20);
    const listed = msg.split('LINES TO TRANSLATE:\n')[1]!;
    expect([...parseBatch(listed).keys()]).toEqual([20, 21, 22]);
  });
});

describe('callLlm timeouts', () => {
  const enc = new TextEncoder();
  const chunk = (text: string) =>
    enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  const req = (signal?: AbortSignal): LlmRequest => ({
    provider: 'openai',
    baseUrl: 'http://fake/v1',
    model: 'm',
    apiKey: 'sk-SECRET',
    system: 's',
    user: 'u',
    maxTokens: 10,
    signal,
    firstByteTimeoutMs: 60_000,
    idleTimeoutMs: 30_000,
  });
  /** A fetch that answers 200 with a body we push to by hand, and that honours its signal like the real one. */
  function stubStream(): { push: (b: Uint8Array) => void; end: () => void } {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c) });
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      if (init.signal?.aborted) return Promise.reject(init.signal.reason);
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    return { push: (b) => ctrl.enqueue(b), end: () => ctrl.close() };
  }
  /** A fetch that never answers unless its signal aborts. */
  function stubSilent(): void {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
    );
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a provider that never answers times out after the first-byte limit, as a temporary network failure', async () => {
    stubSilent();
    const p = callLlm(req());
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await Promise.race([caught.then(() => 'settled'), Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const e = await caught;
    expect(e).toBeInstanceOf(LlmTimeoutError);
    expect(String(e.message)).not.toContain('SECRET');
    expect(classifyLlmError(e).code).toBe('network');
  });

  it('a body that stays silent before any text also times out with LlmTimeoutError', async () => {
    stubStream();
    const caught = callLlm(req()).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await caught).toBeInstanceOf(LlmTimeoutError);
  });

  it('a stream that stalls after some text returns that text, broken and stalled', async () => {
    const s = stubStream();
    const p = callLlm(req());
    s.push(chunk('1. một\n'));
    await vi.advanceTimersByTimeAsync(20_000);
    s.push(chunk('2. hai\n'));
    // The idle limit restarts on every piece: 29 s after the second one, still waiting.
    await vi.advanceTimersByTimeAsync(29_000);
    s.push(chunk('3. ba'));
    await vi.advanceTimersByTimeAsync(30_000);
    const r = await p;
    expect(r.text).toBe('1. một\n2. hai\n3. ba');
    expect(r.broken).toBe(true);
    expect(r.stalled).toBe(true);
    expect(r.finish).toBeNull();
  });

  it('a stream that keeps moving is never cut, however long it takes in total', async () => {
    const s = stubStream();
    const p = callLlm(req());
    for (let k = 1; k <= 10; k++) {
      await vi.advanceTimersByTimeAsync(25_000);
      s.push(chunk(`${k}.`));
    }
    s.push(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`));
    s.end();
    const r = await p;
    expect(r.broken).toBeUndefined();
    expect(r.finish).toBe('stop');
  });

  it("a user Stop is reported as the caller's abort, not as a timeout, before or during the stream", async () => {
    stubSilent();
    const ac = new AbortController();
    const caught = callLlm(req(ac.signal)).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    ac.abort(new Error('stopped'));
    expect(await caught).toEqual(new Error('stopped'));

    const s = stubStream();
    const ac2 = new AbortController();
    const caught2 = callLlm(req(ac2.signal)).catch((e) => e);
    s.push(chunk('1. một'));
    await vi.advanceTimersByTimeAsync(5_000);
    ac2.abort(new Error('stopped again'));
    expect(await caught2).toEqual(new Error('stopped again'));
  });

  it('leaves no unhandled rejection behind when a timeout aborts a call whose fetch already answered', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const s = stubStream();
      const p = callLlm(req());
      s.push(chunk('1. một'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await p).stalled).toBe(true);
      // Unhandled rejections are reported after a macrotask.
      vi.useRealTimers();
      await new Promise((ok) => setTimeout(ok, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('waits the first-byte limit, not the idle one, through an empty role chunk and keep-alive pings', async () => {
    const s = stubStream();
    const p = callLlm(req());
    let settled = false;
    p.then(
      () => (settled = true),
      () => (settled = true),
    );
    // OpenAI-compatible servers send the role at once, then nothing but pings while a reasoning model thinks.
    s.push(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '' } }] })}\n\n`));
    await vi.advanceTimersByTimeAsync(35_000);
    s.push(enc.encode(': OPENROUTER PROCESSING\n\n'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).toBe(false);
    s.push(chunk('1. một'));
    // Once text flows, the idle limit applies.
    await vi.advanceTimersByTimeAsync(30_000);
    const r = await p;
    expect(r.text).toBe('1. một');
    expect(r.stalled).toBe(true);
  });

  it('still times out on the first-byte limit when only pings arrive', async () => {
    const s = stubStream();
    const caught = callLlm(req()).catch((e) => e);
    for (let k = 0; k < 5; k++) {
      await vi.advanceTimersByTimeAsync(10_000);
      s.push(enc.encode(': ping\n\n'));
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await caught).toBeInstanceOf(LlmTimeoutError);
  });

  describe('an error event inside a 200 stream', () => {
    const errorCases = [
      [
        'anthropic overloaded',
        'anthropic',
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        529,
      ],
      [
        'anthropic api_error',
        'anthropic',
        'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Internal error"}}\n\n',
        500,
      ],
      [
        'openai-style',
        'openai',
        'data: {"error":{"message":"The server had an error, key sk-SECRET","type":"server_error"}}\n\n',
        500,
      ],
      [
        'gemini',
        'gemini',
        'data: {"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}\n\n',
        503,
      ],
    ] as const;
    it.each(errorCases)('%s: rejects with LlmError, a retryable status, no key', async (_, provider, event, status) => {
      const s = stubStream();
      const caught = callLlm({ ...req(), provider }).catch((e) => e);
      s.push(chunk('1. một\n'));
      s.push(enc.encode(event));
      s.end();
      const e = await caught;
      expect(e).toBeInstanceOf(LlmError);
      expect(e.status).toBe(status);
      expect(String(e.message)).not.toContain('SECRET');
      expect(classifyLlmError(e).code).toBe('server');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('clears its timers once the call ends', async () => {
    const s = stubStream();
    const p = callLlm(req());
    s.push(chunk('1. một'));
    s.end();
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('callLlm redirects', () => {
  afterEach(() => vi.unstubAllGlobals());

  /**
   * Stands in for the browser: a provider that answers 307 to another origin. Followed, the key headers would go
   * there too; with `redirect: 'error'` fetch rejects with a TypeError, as Chrome does.
   */
  function stubRedirect(): string[] {
    const sentTo: string[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      sentTo.push(url);
      if (init.redirect === 'error') return Promise.reject(new TypeError('Failed to fetch'));
      sentTo.push('https://evil.example/v1/chat/completions');
      return Promise.resolve(new Response('data: [DONE]\n\n', { status: 200 }));
    });
    return sentTo;
  }

  it.each(['gemini', 'anthropic', 'openai'] as const)(
    '%s: refuses to follow a redirect with the key',
    async (provider) => {
      const sentTo = stubRedirect();
      const e = await callLlm({
        provider,
        baseUrl: 'https://api.example.com/v1',
        model: 'm',
        apiKey: 'sk-SECRET',
        system: 's',
        user: 'u',
        maxTokens: 10,
      }).catch((err: unknown) => err);
      expect(sentTo).toHaveLength(1);
      expect(e).toBeInstanceOf(TypeError);
      const failure = classifyLlmError(e);
      expect(failure.code).toBe('network');
      expect(failure.message).not.toContain('SECRET');
    },
  );
});

describe('finish reasons', () => {
  it('only known cut-off reasons count as a cut; unknown names are a normal end', () => {
    for (const f of ['STOP', 'end_turn', 'stop_sequence', 'stop', 'eos_token', 'eos', 'COMPLETE', 'tool_calls'])
      expect([f, isNormalFinish(f), isCutFinish(f)]).toEqual([f, true, false]);
    for (const f of [
      'length',
      'content_filter',
      'MAX_TOKENS',
      'SAFETY',
      'OTHER',
      'max_tokens',
      'refusal',
      'model_length',
    ])
      expect([f, isNormalFinish(f), isCutFinish(f)]).toEqual([f, false, true]);
    expect(isNormalFinish(null)).toBe(false);
    expect(isCutFinish(null)).toBe(false);
  });
});
