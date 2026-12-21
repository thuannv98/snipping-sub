// How translateCues lines replies up with the cues they belong to when the model does not answer as asked: lines
// missing, extra, reordered, renumbered or echoed from the context. The provider is a fake `callLlm` that answers from
// the numbered lines of the request, so these tests run without a server (translate.test.ts covers the HTTP side).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmRequest, LlmResult } from '../../lib/llm';
import { REPAIR_MAX_LINES, SPLIT_DEPTH, translateCues, type TranslateOptions } from '../../lib/translate';
import type { Cue, Settings } from '../../lib/types';

vi.mock('../../lib/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/llm')>();
  return { ...actual, callLlm: vi.fn() };
});

const { callLlm } = await import('../../lib/llm');
const fakeLlm = vi.mocked(callLlm);

/** What the fake model answers to one request: the reply text and how it ended. */
type Answer = { text: string; finish?: string | null };

let requests: LlmRequest[];
let answer: (numbers: number[], req: LlmRequest, n: number) => Answer;

/** Numbers of the lines a request asks to translate ("12. 句子12"), context lines ("> ...") excluded. */
const asked = (user: string) => [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
const isRepair = (req: LlmRequest) => req.user.startsWith('Some lines need translating again');

/** The well-behaved reply: "n. V<n>" for every number asked. */
const translateAll = (numbers: number[]) => numbers.map((n) => `${n}. V${n}`).join('\n');

beforeEach(() => {
  requests = [];
  answeredGood = [];
  answer = (numbers) => ({ text: translateAll(numbers) });
  fakeLlm.mockReset();
  fakeLlm.mockImplementation(async (req) => {
    const n = requests.length;
    requests.push(req);
    const a = answer(asked(req.user), req, n);
    answeredGood[n] = [...a.text.matchAll(/^(\d+)\. V\1$/gm)].map((m) => Number(m[1]));
    // The line a cut-off reply ends on may stop mid-sentence, so translateCues rightly asks it again: it does not
    // count as translated, even when the fake happened to write it whole.
    if (a.finish !== undefined && a.finish !== 'stop') answeredGood[n].pop();
    const res: LlmResult = {
      text: a.text,
      firstMs: 1,
      totalMs: 1,
      inTokens: null,
      outTokens: null,
      finish: a.finish === undefined ? 'stop' : a.finish,
    };
    return res;
  });
});

const SETTINGS: Settings = {
  provider: 'openai-compatible',
  model: 'fake-model',
  baseUrl: 'http://fake.invalid/v1',
  scanRate: 8,
  sourceLang: 'zh-Hans',
  targetLang: 'vi',
  cueLeadSeconds: 0.2,
};

function options(patch: Partial<TranslateOptions> = {}): TranslateOptions {
  return { apiKey: 'sk-test', sleep: async () => {}, callDelayMs: 0, ...patch };
}

function makeCues(n: number): Cue[] {
  return Array.from({ length: n }, (_, k) => ({ start: k * 2, end: k * 2 + 1.5, source: `句子${k + 1}` }));
}

/** No request asks for a line an earlier reply already translated (a good answer is never thrown away). */
function expectNoLineAskedAfterItWasTranslated(): void {
  const done = new Set<number>();
  for (const [k, req] of requests.entries()) {
    for (const n of asked(req.user)) expect(done.has(n), `line ${n} asked again in request ${k + 1}`).toBe(false);
    for (const n of answeredGood[k] ?? []) done.add(n);
  }
}

/** For each request, the numbers its reply answered with a usable "V<n>" text. */
let answeredGood: number[][];

/** Every cue that has a text has the text of its own line number. */
function expectAligned(cues: Cue[]): void {
  cues.forEach((c, k) => {
    if (c.text !== undefined && c.text !== '') expect(c.text, `cue ${k + 1}`).toBe(`V${k + 1}`);
  });
}

describe('replies that do not follow the numbering', () => {
  it('a reply in reverse order still lands on the right cues', async () => {
    answer = (numbers) => ({ text: translateAll([...numbers].reverse()) });
    const r = await translateCues(makeCues(30), SETTINGS, options());
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 30 }, (_, k) => `V${k + 1}`));
    expect(r.errors).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('a reply shuffled, with a preamble, blank lines and CRLF, lands on the right cues', async () => {
    answer = (numbers) => {
      const lines = numbers.map((n) => `${n}. V${n}`);
      // A fixed shuffle: odd positions first, then even ones.
      const shuffled = [...lines.filter((_, k) => k % 2), ...lines.filter((_, k) => !(k % 2))];
      return { text: `Here is the translation:\r\n\r\n${shuffled.join('\r\n')}\r\n` };
    };
    const r = await translateCues(makeCues(25), SETTINGS, options());
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 25 }, (_, k) => `V${k + 1}`));
  });

  it('extra lines numbered outside the batch are ignored, never written into other cues', async () => {
    // Batches of 10: each reply also "translates" the 3 lines after its batch and line 0, with wrong text.
    answer = (numbers, _req, n) => {
      if (n > 0 && numbers.length < 10) return { text: translateAll(numbers) };
      const last = numbers[numbers.length - 1]!;
      const extra = [0, last + 1, last + 2, last + 3].map((k) => `${k}. SAI${k}`);
      return { text: [...extra, translateAll(numbers)].join('\n') };
    };
    const r = await translateCues(makeCues(30), SETTINGS, options({ batchSize: 10 }));
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 30 }, (_, k) => `V${k + 1}`));
    expect(requests).toHaveLength(3);
  });

  it('a line of the context echoed back with a number does not overwrite the translated cue', async () => {
    // The second batch (11-20) carries 6-10 as context; the model answers 8 again with new text.
    answer = (numbers) =>
      numbers[0] === 11 ? { text: `8. ĐÃ ĐỔI\n${translateAll(numbers)}` } : { text: translateAll(numbers) };
    const r = await translateCues(makeCues(20), SETTINGS, options({ batchSize: 10 }));
    expect(r.cues[7]!.text).toBe('V8');
    expectAligned(r.cues);
    expect(r.errors).toEqual([]);
  });

  it('a model that restarts numbering at 1 never shifts its lines onto the first batch', async () => {
    // Every request after the first answers "1. ...", "2. ..." for its lines: none of those numbers are asked.
    answer = (numbers, _req, n) =>
      n === 0 ? { text: translateAll(numbers) } : { text: numbers.map((num, k) => `${k + 1}. LỆCH${num}`).join('\n') };
    const r = await translateCues(makeCues(20), SETTINGS, options({ batchSize: 10 }));
    // The first batch keeps its own text.
    expect(r.cues.slice(0, 10).map((c) => c.text)).toEqual(Array.from({ length: 10 }, (_, k) => `V${k + 1}`));
    // The second batch's lines are left without text and listed as missing, never filled with another line's text.
    expect(r.cues.slice(10).every((c) => c.text === undefined)).toBe(true);
    expect(r.errors).toEqual(Array.from({ length: 10 }, (_, k) => ({ index: 10 + k, reason: 'missing' })));
    expect(r.failure).toBeUndefined();
  });

  it('a duplicated number keeps the last answer for that line and does not shift its neighbours', async () => {
    answer = (numbers) => ({ text: translateAll(numbers).replace('5. V5', '5. CŨ\n5. V5') });
    const r = await translateCues(makeCues(10), SETTINGS, options());
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 10 }, (_, k) => `V${k + 1}`));
  });

  it('two lines merged into one: the merged line keeps its text, the left-out one is repaired alone', async () => {
    answer = (numbers, req) =>
      isRepair(req)
        ? { text: translateAll(numbers) }
        : { text: translateAll(numbers.filter((n) => n !== 4)).replace('3. V3', '3. V3 V4') };
    const r = await translateCues(makeCues(10), SETTINGS, options());
    expect(requests).toHaveLength(2);
    expect(asked(requests[1]!.user)).toEqual([4]);
    expect(r.cues[2]!.text).toBe('V3 V4');
    expect(r.cues[3]!.text).toBe('V4');
  });
});

describe('repair round packing', () => {
  /** Deterministic pseudo-random generator, so a failure can be replayed. */
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`every dropped line is asked exactly once in the repair round, at most ${REPAIR_MAX_LINES} per call (seed ${seed})`, async () => {
      const rand = rng(seed);
      const count = 150 + Math.floor(rand() * 100);
      // Sparse or dense drops: a batch missing SPLIT_MISSING lines or more is halved first; the rest go to repair.
      const density = 0.05 + rand() * 0.4;
      const dropped = new Set<number>();
      for (let n = 1; n <= count; n++) if (rand() < density) dropped.add(n);
      const firstAsked = new Set<number>();
      answer = (numbers, req) => {
        if (isRepair(req)) return { text: translateAll(numbers) };
        // A line is dropped only the first time it is asked, so the halves fill in what they can.
        const out = numbers.filter((n) => !(dropped.has(n) && !firstAsked.has(n)));
        for (const n of numbers) firstAsked.add(n);
        return { text: translateAll(out) };
      };
      const r = await translateCues(makeCues(count), SETTINGS, options({ batchSize: 80 }));
      expect(r.errors).toEqual([]);
      expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: count }, (_, k) => `V${k + 1}`));

      const repairs = requests.filter(isRepair);
      const repaired = repairs.flatMap((q) => asked(q.user));
      expect(new Set(repaired).size, 'no line asked twice in the repair round').toBe(repaired.length);
      for (const q of repairs) expect(asked(q.user).length).toBeLessThanOrEqual(REPAIR_MAX_LINES);
      expectNoLineAskedAfterItWasTranslated();
    });
  }

  it('lines bad in every round end in errors with their reason, in index order, and keep no text', async () => {
    const bad: Record<number, string> = { 3: '还是中文', 17: '', 40: '<tool_call>', 41: 'this is english text' };
    answer = (numbers) => ({ text: numbers.map((n) => `${n}. ${bad[n] ?? `V${n}`}`).join('\n') });
    const r = await translateCues(makeCues(60), SETTINGS, options());
    expect(r.errors).toEqual([
      { index: 2, reason: 'han-chars' },
      { index: 16, reason: 'empty' },
      { index: 39, reason: 'markup' },
      { index: 40, reason: 'english' },
    ]);
    for (const { index } of r.errors) expect(r.cues[index]!.text).toBeUndefined();
    expectAligned(r.cues);
    // One batch, one repair round with the four lines.
    expect(requests).toHaveLength(2);
    expect(asked(requests[1]!.user)).toEqual([3, 17, 40, 41]);
  });
});

describe('replies cut short', () => {
  it(`halves a cut-off batch at most ${SPLIT_DEPTH} times, then repairs, never asking a translated line again`, async () => {
    // Every reply that is not a repair is cut in the middle of its third line.
    answer = (numbers, req) =>
      isRepair(req)
        ? { text: translateAll(numbers) }
        : { text: translateAll(numbers.slice(0, 3)).replace(/V\d+$/, 'V'), finish: 'length' };
    const r = await translateCues(makeCues(80), SETTINGS, options());
    expect(r.errors).toEqual([]);
    expectAligned(r.cues);
    expect(r.cues.every((c) => c.text !== undefined)).toBe(true);
    expectNoLineAskedAfterItWasTranslated();
    // Sizes asked: 80, then halves of 40 of what is left, then quarters of 20 of what is left.
    const batchSizes = requests.filter((q) => !isRepair(q)).map((q) => asked(q.user).length);
    expect(Math.max(...batchSizes.slice(1))).toBeLessThanOrEqual(40);
    expect(batchSizes[0]).toBe(80);
  });

  it('the line a cut-off reply ends on is asked again, even in a reply written in reverse order', async () => {
    // The first reply answers 10 down to 6 and is cut there; 6 is where it ended, not 10.
    answer = (numbers, _req, n) =>
      n === 0
        ? { text: translateAll([...numbers].reverse().slice(0, 5)), finish: 'length' }
        : { text: translateAll(numbers) };
    const r = await translateCues(makeCues(10), SETTINGS, options());
    expect(r.cues.map((c) => c.text)).toEqual(Array.from({ length: 10 }, (_, k) => `V${k + 1}`));
    expect(asked(requests[1]!.user)[0]).toBe(1);
    expect(
      requests
        .slice(1)
        .flatMap((q) => asked(q.user))
        .sort((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expectNoLineAskedAfterItWasTranslated();
  });

  it('a "-" answer for a line marks it not dialogue: empty text, no error, never repaired', async () => {
    answer = (numbers) => ({ text: numbers.map((n) => (n === 4 ? `${n}. -` : `${n}. V${n}`)).join('\n') });
    const r = await translateCues(makeCues(8), SETTINGS, options());
    expect(r.cues[3]!.text).toBe('');
    expect(r.errors).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});
