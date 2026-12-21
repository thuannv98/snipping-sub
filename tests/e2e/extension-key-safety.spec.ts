import {
  expect,
  FAKE_KEY,
  llmSettings,
  msg,
  PROVIDER,
  startFakeLlm,
  test,
  VIDEO_ORIGIN,
  type FakeLlm,
} from './ext-harness';

/**
 * Journey 4 on the built extension: an API key saved for server A never travels to server B. The user saves a key with
 * the base URL on A, then points the base URL at B in the popup; neither a translation run nor "Test key" may send the
 * key to B. The fake servers record every header they get.
 */
// Runs inside the extension, where `chrome` exists.
declare const chrome: any;

const PATH = '/watch/ep4';
const KEY = `${VIDEO_ORIGIN}${PATH}`;
const ITEM = `episode:${KEY}`;
const NEW_KEY = 'sk-fake-for-server-b-9876543210';

function scannedEpisode() {
  return {
    key: KEY,
    url: KEY,
    site: VIDEO_ORIGIN,
    scannedAt: 1_000,
    videoSeconds: 40,
    scanRate: 8,
    holes: [],
    cues: [1, 2, 3].map((n) => ({ start: n, end: n + 0.8, source: `原文第${n}行` })),
  };
}

/** Every header value any request to `fake` carried, joined, to search for a key wherever it was put. */
function headerText(fake: FakeLlm): string {
  return fake.requests.map((r) => JSON.stringify(r.headers)).join('\n');
}

test('a key saved for server A is never sent to server B after the base URL moves there', async ({ ext }) => {
  const a = await startFakeLlm(ext.ctx, 'a');
  const b = await startFakeLlm(ext.ctx, 'b');
  // The key was saved while the base URL pointed at A.
  await ext.setLocal({ ...llmSettings(a.baseUrl), [ITEM]: scannedEpisode() });
  await ext.openVideo(PATH);

  // The user points the base URL at B in the popup's settings.
  let popup = await ext.openPopup();
  await popup.locator('#settings > summary').click();
  await expect(popup.locator('#base-url')).toHaveValue(a.baseUrl);
  // Saving asks for the host permission, whose prompt headless Chrome never shows (the request would hang): the
  // user's "Allow" is stood in for. The grant does not matter to the key binding checked here.
  await popup.evaluate(() => {
    chrome.permissions.request = () => Promise.resolve(true);
  });
  await popup.locator('#base-url').fill(b.baseUrl);
  await popup.locator('#base-url-save').click();
  await expect(popup.locator('#base-url-status')).toHaveText(msg('baseUrlSaved'));
  await expect.poll(async () => (await ext.getLocal('settings.v1'))['settings.v1'].baseUrl).toBe(b.baseUrl);
  // The key stays bound to A.
  expect(await ext.getLocal([`apiKey:${PROVIDER}`, `apiKeyOrigin:${PROVIDER}`])).toEqual({
    [`apiKey:${PROVIDER}`]: FAKE_KEY,
    [`apiKeyOrigin:${PROVIDER}`]: a.origin,
  });

  // "Test key": refused before any call, with the reason.
  await popup.locator('#key-test').click();
  await expect(popup.locator('#key-status')).toHaveText(msg('keyOtherServer'));

  // "Continue translating": the run fails no-key at once, and the popup says the key belongs to another server.
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('error');
  expect(await ext.jobState()).toMatchObject({ error: { code: 'no-key' } });
  await popup.close();
  popup = await ext.openPopup();
  await expect(popup.locator('#error-text')).toHaveText(msg('errorKeyOtherServer'));

  // Nothing reached B, let alone the key; and nothing went to A, which the settings no longer name.
  expect(b.requests).toEqual([]);
  expect(a.requests).toEqual([]);

  // A key typed for B is bound to B and is the only one B ever sees.
  await popup.locator('#settings > summary').click();
  await popup.locator('#key').fill(NEW_KEY);
  await popup.locator('#key-save').click();
  await expect(popup.locator('#key-status')).toHaveText(msg('keySaved'));
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  expect(b.requests.length).toBeGreaterThan(0);
  for (const r of b.requests) expect(r.headers.authorization).toBe(`Bearer ${NEW_KEY}`);
  expect(headerText(b)).not.toContain(FAKE_KEY);
  expect(a.requests).toEqual([]);
  expect(await ext.getLocal(`apiKeyOrigin:${PROVIDER}`)).toEqual({ [`apiKeyOrigin:${PROVIDER}`]: b.origin });

  await a.close();
  await b.close();
});

test('a key saved for A is not sent to B when B is set without the popup (stored settings changed)', async ({
  ext,
}) => {
  const a = await startFakeLlm(ext.ctx, 'a');
  const b = await startFakeLlm(ext.ctx, 'b');
  // Settings point at B while the key is bound to A: what an older version or a synced settings change could leave.
  await ext.setLocal({ ...llmSettings(b.baseUrl, a.origin), [ITEM]: scannedEpisode() });
  await ext.openVideo(PATH);
  const popup = await ext.openPopup();
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('error');
  expect(await ext.jobState()).toMatchObject({ error: { code: 'no-key' } });
  await popup.locator('#settings > summary').click();
  await popup.locator('#key-test').click();
  await expect(popup.locator('#key-status')).toHaveText(msg('keyOtherServer'));
  expect(b.requests).toEqual([]);
  expect(a.requests).toEqual([]);
  await a.close();
  await b.close();
});
