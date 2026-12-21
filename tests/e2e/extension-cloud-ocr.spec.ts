import { expect, msg, test } from './ext-harness';

declare const chrome: any;

/**
 * EXPERIMENT (lib/cloud-ocr.ts) on the built extension: the service worker answers a `cloud-ocr` message from an
 * extension page with the Gemini key and model of the translation settings. The offscreen loop that sends these during
 * a scan needs a real tab capture, which the headless browser cannot give, so it is checked by hand.
 */

const GEMINI = 'https://generativelanguage.googleapis.com';

test('the service worker reads stacked strips with Gemini and the saved key', async ({ ext }) => {
  await ext.setLocal({
    'settings.v1': { provider: 'gemini', model: 'gemini-3.5-flash-lite', baseUrl: '' },
    'settings.modelChosen': true,
    'apiKey:gemini': 'AIza-fake-key',
    'apiKeyOrigin:gemini': GEMINI,
  });
  const seen: { url: string; key: string | undefined; body: any }[] = [];
  await ext.ctx.route(`${GEMINI}/**`, async (route) => {
    const req = route.request();
    seen.push({ url: req.url(), key: req.headers()['x-goog-api-key'], body: req.postDataJSON() });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        candidates: [{ content: { parts: [{ text: '["你好世界",""]' }] } }],
        usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 9 },
      }),
    });
  });
  const page = await ext.openPage('popup.html');
  const reply = await page.evaluate(() =>
    chrome.runtime.sendMessage({ to: 'bg', type: 'cloud-ocr', image: 'AAAA', count: 2 }),
  );
  expect(reply).toMatchObject({ ok: true, texts: ['你好世界', ''], inTokens: 800, outTokens: 9 });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toBe(`${GEMINI}/v1beta/models/gemini-3.5-flash-lite:generateContent`);
  expect(seen[0]!.key).toBe('AIza-fake-key');
  expect(seen[0]!.body.contents[0].parts[0].inlineData).toEqual({ mimeType: 'image/jpeg', data: 'AAAA' });
});

test('cloud OCR answers with an error when no API key is saved', async ({ ext }) => {
  await ext.setLocal({ 'settings.v1': { provider: 'openai-compatible', model: 'm', baseUrl: 'https://x.test/v1' } }); // no key saved
  const page = await ext.openPage('popup.html');
  const reply = await page.evaluate(() =>
    chrome.runtime.sendMessage({ to: 'bg', type: 'cloud-ocr', image: 'AAAA', count: 1 }),
  );
  expect(reply).toMatchObject({ ok: false, error: 'no API key' });
});

test('the popup turns cloud OCR on only once the model has read the check image', async ({ ext }) => {
  await ext.setLocal({
    'settings.v1': { provider: 'gemini', model: 'gemini-3.5-flash-lite', baseUrl: '' },
    'settings.modelChosen': true,
    'apiKey:gemini': 'AIza-fake-key',
    'apiKeyOrigin:gemini': GEMINI,
  });
  let read = '["我们今天一起去看电影 2468"]';
  await ext.ctx.route(`${GEMINI}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ candidates: [{ content: { parts: [{ text: read }] } }] }),
    }),
  );
  const popup = await ext.openPopup();
  await popup.locator('#settings > summary').click();
  const box = popup.locator('#cloud-ocr');
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(popup.locator('#cloud-ocr-status')).toContainText('2468');
  await expect.poll(async () => (await ext.getLocal('cloudOcr.v1'))['cloudOcr.v1']).toBe(true);
  await box.uncheck();
  await expect.poll(async () => (await ext.getLocal('cloudOcr.v1'))['cloudOcr.v1']).toBeUndefined();

  // A model that reads nothing in the image (a text-only model): the option stays off and says why.
  read = '[""]';
  await box.check();
  await expect(box).not.toBeChecked();
  await expect(popup.locator('#cloud-ocr-status')).toContainText(msg('settingsCloudOcrFailed', '""'));
  expect((await ext.getLocal('cloudOcr.v1'))['cloudOcr.v1']).toBeUndefined();
});
