import type { Page } from '@playwright/test';
import {
  expect,
  FAKE_KEY,
  fakeLine,
  gate,
  llmSettings,
  msg,
  seekPaused,
  shown,
  startFakeLlm,
  test,
  VIDEO_ORIGIN,
  type Ext,
  type FakeLlm,
} from './ext-harness';

/**
 * Journey 2 on the built extension: Retranslate a saved episode against a fake LLM. The new translation is built in a
 * draft while the old one stays on the video, then swaps in. A server that fails halfway leaves the old translation in
 * place, and the popup offers to continue the draft or throw it away.
 */

const PATH = '/watch/ep2';
const KEY = `${VIDEO_ORIGIN}${PATH}`;
const ITEM = `episode:${KEY}`;
const LINES = 30;
const OLD = 'Bản cũ';
const NEW = 'Bản mới';

/** A scanned and fully translated episode: line k (1-based) shows over [k, k + 0.8) s. */
function savedEpisode() {
  return {
    key: KEY,
    url: KEY,
    site: VIDEO_ORIGIN,
    scannedAt: 1_000,
    videoSeconds: 40,
    scanRate: 8,
    holes: [],
    cues: Array.from({ length: LINES }, (_, i) => ({
      start: i + 1,
      end: i + 1.8,
      source: `原文第${i + 1}行`,
      text: fakeLine(i + 1, OLD),
    })),
    translation: { provider: 'openai-compatible', model: 'fake-model', at: 1_000, complete: true },
  };
}

const texts = (cues: Array<{ text?: string }>) => cues.map((c) => c.text);
const all = (tag: string, from = 1, to = LINES) =>
  Array.from({ length: to - from + 1 }, (_, i) => fakeLine(from + i, tag));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

async function episode(ext: Ext) {
  return (await ext.getLocal(ITEM))[ITEM];
}

/** Seeds settings, the key and the episode, opens the video and shows the saved (old) translation from the popup. */
async function showOld(ext: Ext, fake: FakeLlm): Promise<{ video: Page; popup: Page }> {
  await ext.setLocal({ ...llmSettings(fake.baseUrl), [ITEM]: savedEpisode() });
  const video = await ext.openVideo(PATH);
  const popup = await ext.openPopup();
  await expect(popup.locator('#main')).toHaveText(msg('actionShowTranslation'));
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  await seekPaused(video, 1.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(1, OLD));
  // Showing a saved translation makes no API call.
  expect(fake.requests).toEqual([]);
  return { video, popup };
}

test('Retranslate builds a draft while the old translation stays on the video, then swaps it in', async ({ ext }) => {
  const fake = await startFakeLlm(ext.ctx, 'a');
  const second = gate();
  fake.reply = async (_req, n) => {
    // The second batch is held until the test has looked at the half-built draft.
    if (n === 1) await second.promise;
    return { kind: 'ok', tag: NEW };
  };
  const { video, popup } = await showOld(ext, fake);

  await popup.locator('#retranslate').click();
  await expect.poll(() => fake.requests.length).toBe(2);
  // First batch in: the draft holds it, the live translation and the overlay are untouched.
  await expect
    .poll(async () => texts((await episode(ext)).retranslation?.cues ?? []))
    .toEqual([...all(NEW, 1, 10), ...Array(20).fill(undefined)]);
  const during = await episode(ext);
  expect(texts(during.cues)).toEqual(all(OLD));
  expect(during.translation.complete).toBe(true);
  expect(await ext.jobState()).toMatchObject({ phase: 'translating', mode: 'retranslate', episodeKey: KEY });
  await expect(popup.locator('#main')).toHaveText(msg('actionStop'));
  await seekPaused(video, 1.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(1, OLD));

  second.open();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  const after = await episode(ext);
  expect(after.retranslation).toBeUndefined();
  expect(texts(after.cues)).toEqual(all(NEW));
  expect(after.translation).toMatchObject({ provider: 'openai-compatible', model: 'fake-model', complete: true });
  // The overlay got the new lines when the run ended.
  await expect.poll(() => shown(video)).toBe(fakeLine(1, NEW));
  await seekPaused(video, 25.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(25, NEW));

  // Three batches of ten, each with the key for this server, each asking for its own lines.
  expect(fake.requests.map((r) => r.numbers)).toEqual([range(1, 10), range(11, 20), range(21, 30)]);
  for (const r of fake.requests) {
    expect(r.path).toBe('/v1/chat/completions');
    expect(r.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
  }
  await fake.close();
});

/** Retranslate against a server that answers the first batch and then fails with HTTP 400. */
async function failHalfway(ext: Ext): Promise<{ video: Page; fake: FakeLlm }> {
  const fake = await startFakeLlm(ext.ctx, 'a');
  fake.reply = (_req, n) => (n === 0 ? { kind: 'ok', tag: NEW } : { kind: 'status', status: 400 });
  const { video, popup } = await showOld(ext, fake);
  await popup.locator('#retranslate').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('error');
  expect(await ext.jobState()).toMatchObject({ error: { code: 'provider' }, untranslated: 20 });
  // A 400 is not retried: one good call, one failed call.
  expect(fake.requests).toHaveLength(2);

  // The old translation is intact and still complete; the first batch waits in the draft.
  const saved = await episode(ext);
  expect(texts(saved.cues)).toEqual(all(OLD));
  expect(saved.translation.complete).toBe(true);
  expect(texts(saved.retranslation.cues)).toEqual([...all(NEW, 1, 10), ...Array(20).fill(undefined)]);
  await seekPaused(video, 12.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(12, OLD));
  await popup.close();
  return { video, fake };
}

test('a server failing halfway leaves the old translation, and the popup can continue the draft', async ({ ext }) => {
  const { video, fake } = await failHalfway(ext);

  const popup = await ext.openPopup();
  await expect(popup.locator('#error-text')).toContainText(msg('errorProvider'));
  await expect(popup.locator('#draft')).toBeVisible();
  await expect(popup.locator('#draft-text')).toHaveText(msg('draftPending', '10', '30'));
  await expect(popup.locator('#draft-show-old')).toBeVisible();
  await expect(popup.locator('#draft-discard')).toBeVisible();
  await expect(popup.locator('#main')).toHaveText(msg('actionContinueTranslation'));

  // "Continue": only the lines the draft lacks are sent, then the draft replaces the old translation.
  fake.reply = () => ({ kind: 'ok', tag: NEW });
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  expect(fake.requests.slice(2).flatMap((r) => r.numbers)).toEqual(range(11, 30));
  const saved = await episode(ext);
  expect(saved.retranslation).toBeUndefined();
  expect(texts(saved.cues)).toEqual(all(NEW));
  await seekPaused(video, 12.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(12, NEW));
  await expect(popup.locator('#draft')).toBeHidden();
  await fake.close();
});

test('a server failing halfway leaves the old translation, and the popup can discard the draft', async ({ ext }) => {
  const { video, fake } = await failHalfway(ext);

  const popup = await ext.openPopup();
  await expect(popup.locator('#draft')).toBeVisible();
  await popup.locator('#draft-discard').click();
  await expect(popup.locator('#draft-discard-warning')).toHaveText(msg('draftDiscardWarning', '10', '30'));
  await popup.locator('#draft-discard-confirm').click();
  await expect(popup.locator('#draft-status')).toHaveText(msg('draftDiscarded'));
  await expect(popup.locator('#draft')).toBeHidden();
  await expect(popup.locator('#main')).toHaveText(msg('actionShowTranslation'));

  const saved = await episode(ext);
  expect(saved.retranslation).toBeUndefined();
  expect(texts(saved.cues)).toEqual(all(OLD));
  expect(saved.translation.complete).toBe(true);
  await seekPaused(video, 12.5);
  await expect.poll(() => shown(video)).toBe(fakeLine(12, OLD));
  // Discarding calls nobody.
  expect(fake.requests).toHaveLength(2);
  await fake.close();
});
