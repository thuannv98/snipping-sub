import type { Page } from '@playwright/test';
import {
  expect,
  fakeLine,
  llmSettings,
  msg,
  msgPattern,
  startFakeLlm,
  test,
  VIDEO_ORIGIN,
  type Ext,
  type FakeLlm,
} from './ext-harness';

/**
 * Journey 3 on the built extension: how a translation run copes with a provider that misbehaves. A 429, a reply cut
 * off by the token limit (finish_reason `length`) and an error event inside a 200 stream.
 *
 * The two `test.fixme` cases describe the behaviour wanted once lib/llm.ts and lib/translate.ts handle cut-off and
 * in-stream errors (being fixed separately); the passing cases pin what the code does today and should keep passing.
 */

const PATH = '/watch/ep3';
const KEY = `${VIDEO_ORIGIN}${PATH}`;
const ITEM = `episode:${KEY}`;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A scanned episode of `lines` lines, none translated yet. */
function scannedEpisode(lines: number) {
  return {
    key: KEY,
    url: KEY,
    site: VIDEO_ORIGIN,
    scannedAt: 1_000,
    videoSeconds: 40,
    scanRate: 8,
    holes: [],
    cues: range(1, lines).map((n) => ({ start: n, end: n + 0.8, source: `原文第${n}行` })),
  };
}

async function texts(ext: Ext): Promise<Array<string | undefined>> {
  return (await ext.getLocal(ITEM))[ITEM].cues.map((c: { text?: string }) => c.text);
}

/** Seeds a scanned episode of `lines` lines and presses "Continue translating" in the popup. */
async function translate(ext: Ext, fake: FakeLlm, lines: number): Promise<Page> {
  await ext.setLocal({ ...llmSettings(fake.baseUrl), [ITEM]: scannedEpisode(lines) });
  await ext.openVideo(PATH);
  const popup = await ext.openPopup();
  await expect(popup.locator('#main')).toHaveText(msg('actionContinueTranslation'));
  await popup.locator('#main').click();
  return popup;
}

async function diag(ext: Ext): Promise<string> {
  return (await ext.getLocal('translateDiag')).translateDiag ?? '';
}

test.describe('HTTP 429', () => {
  test('the first 429 of a run waits 30 s and retries once; a second one ends the run with quota', async ({ ext }) => {
    test.setTimeout(90_000);
    const fake = await startFakeLlm(ext.ctx, 'a');
    // Batch 1: 429, then answered. Batch 2: 429 again, which the run no longer waits for.
    fake.reply = (_req, n) => (n === 1 ? { kind: 'ok' } : { kind: 'status', status: 429 });
    const popup = await translate(ext, fake, 20);

    await expect.poll(async () => (await ext.jobState())?.wait?.reason).toBe('quota');
    const { wait } = await ext.jobState();
    expect(wait.seconds).toBeGreaterThan(25);
    expect(wait.seconds).toBeLessThanOrEqual(30);
    await expect(popup.locator('#message')).toHaveText(msgPattern('phaseWaitingQuota'));
    expect(fake.requests).toHaveLength(1);

    await expect.poll(async () => (await ext.jobState())?.phase, { timeout: 45_000 }).toBe('error');
    expect(await ext.jobState()).toMatchObject({ error: { code: 'quota' }, untranslated: 10 });
    expect(fake.requests.map((r) => r.numbers)).toEqual([range(1, 10), range(1, 10), range(11, 20)]);
    // The retry waited out the full 30 s.
    expect(fake.requests[1]!.at - fake.requests[0]!.at).toBeGreaterThanOrEqual(29_000);
    // The batch that went through is saved.
    expect(await texts(ext)).toEqual([...range(1, 10).map((n) => fakeLine(n)), ...Array(10).fill(undefined)]);
    await expect(popup.locator('#error-text')).toContainText(msg('errorQuota'));
    await fake.close();
  });

  test('a 429 that says the daily quota is used up is not waited for', async ({ ext }) => {
    const fake = await startFakeLlm(ext.ctx, 'a');
    fake.reply = () => ({
      kind: 'status',
      status: 429,
      body: JSON.stringify({ error: { message: 'Quota exceeded for requests per day', code: 429 } }),
    });
    const popup = await translate(ext, fake, 10);
    await expect.poll(async () => (await ext.jobState())?.phase).toBe('error');
    expect(await ext.jobState()).toMatchObject({ error: { code: 'quota' }, untranslated: 10 });
    expect(fake.requests).toHaveLength(1);
    expect(await diag(ext)).toContain('HTTP 429 (quota used up)');
    await expect(popup.locator('#error-text')).toContainText(msg('errorQuota'));
    await fake.close();
  });
});

test.describe('reply cut off by the token limit (finish_reason length)', () => {
  test('the lines after the cut are sent again and the run completes', async ({ ext }) => {
    const fake = await startFakeLlm(ext.ctx, 'a');
    // Lines 1-6 whole, line 7 cut in the middle, 8-10 never sent; then whole replies.
    fake.reply = (_req, n) => (n === 0 ? { kind: 'truncate', lines: 6 } : { kind: 'ok' });
    await translate(ext, fake, 10);
    await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
    expect(fake.requests[0]!.numbers).toEqual(range(1, 10));
    // Every line after the cut was asked for again.
    expect(fake.requests.slice(1).flatMap((r) => r.numbers)).toEqual(expect.arrayContaining([8, 9, 10]));
    const got = await texts(ext);
    expect(got.slice(0, 6)).toEqual(range(1, 6).map((n) => fakeLine(n)));
    expect(got.slice(7)).toEqual(range(8, 10).map((n) => fakeLine(n)));
    expect(await diag(ext)).toContain('1-10 ended length');
    await fake.close();
  });

  // BUG (lib/translate.ts `batch`/`take`, lib/llm.ts `parseBatch`): the half line the token limit cut ("7. Bản d") is
  // parsed as a complete answer for line 7 and saved; only the lines missing after it are sent again. Expected once
  // fixed: the last line of a reply that did not finish normally is treated as missing, sent again, and saved whole.
  test('the line cut in the middle is sent again and saved whole', async ({ ext }) => {
    const fake = await startFakeLlm(ext.ctx, 'a');
    fake.reply = (_req, n) => (n === 0 ? { kind: 'truncate', lines: 6 } : { kind: 'ok' });
    await translate(ext, fake, 10);
    await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
    expect(fake.requests.slice(1).flatMap((r) => r.numbers)).toContain(7);
    expect(await texts(ext)).toEqual(range(1, 10).map((n) => fakeLine(n)));
    await fake.close();
  });
});

test.describe('error event inside a 200 stream', () => {
  test('the run still ends with every line translated', async ({ ext }) => {
    const fake = await startFakeLlm(ext.ctx, 'a');
    // Lines 1-4, then `data: {"error": ...}` and the end of the stream; then whole replies.
    fake.reply = (_req, n) => (n === 0 ? { kind: 'stream-error', lines: 4 } : { kind: 'ok' });
    await translate(ext, fake, 10);
    await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
    expect(await texts(ext)).toEqual(range(1, 10).map((n) => fakeLine(n)));
    await fake.close();
  });

  // BUG (lib/llm.ts `callLlm`: the `error` event is skipped as an unknown payload): the stream reads as a reply that
  // ended without a reason, so the lines after the error are split and sent again at once, with no wait, and the
  // diagnostic line never names the error. Expected once fixed: the in-stream error is a server error, retried with
  // the backoff of a 5xx (the popup shows the wait), and the run then completes.
  test('the in-stream error is retried after a backoff, like a 5xx', async ({ ext }) => {
    const fake = await startFakeLlm(ext.ctx, 'a');
    fake.reply = (_req, n) => (n === 0 ? { kind: 'stream-error', lines: 4 } : { kind: 'ok' });
    await translate(ext, fake, 10);
    await expect.poll(async () => (await ext.jobState())?.wait?.reason).toBe('server');
    await expect.poll(async () => (await ext.jobState())?.phase, { timeout: 15_000 }).toBe('ready');
    expect(fake.requests[1]!.at - fake.requests[0]!.at).toBeGreaterThanOrEqual(1_500);
    expect(await texts(ext)).toEqual(range(1, 10).map((n) => fakeLine(n)));
    await fake.close();
  });
});
