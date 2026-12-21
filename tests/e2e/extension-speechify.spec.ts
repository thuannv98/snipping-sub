import { expect, msg, test, VIDEO_ORIGIN } from './ext-harness';

/**
 * EXPERIMENT (lib/speechify.ts): dubbing with a Speechify voice on a real page of the built extension. Speechify is
 * routed to a fake that returns a short WAV; the overlay's dub must fetch the lines through the service worker and
 * play them (the content script logs `speechify: played: ...`). Before the fix the driver set the Speechify voice on a
 * real SpeechSynthesisUtterance, which Chrome refuses with a TypeError, so nothing was ever played.
 */
// Runs inside the extension, where `chrome` exists.
declare const chrome: any;

const SRT = `1
00:00:01,000 --> 00:00:02,500
Xin chào các bạn

2
00:00:03,000 --> 00:00:04,500
Tạm biệt nhé
`;

const PATH = '/watch/sp1';
const KEY = `${VIDEO_ORIGIN}${PATH}`;

/** A 0.3 s silent 16-bit mono WAV. */
function wav(): Buffer {
  const rate = 8000;
  const samples = rate * 0.3;
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

test('a Speechify voice reads the lines on the video page', async ({ ext }) => {
  const asked: { voice: string; input: string; auth: string | undefined }[] = [];
  await ext.ctx.route('https://api.speechify.ai/**', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    asked.push({ voice: body.voice_id, input: body.input, auth: route.request().headers()['authorization'] });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ audio_data: wav().toString('base64'), audio_format: 'wav' }),
    });
  });

  const video = await ext.openVideo(PATH);
  const logs: string[] = [];
  video.on('console', (m) => {
    if (m.text().startsWith('speechify:')) logs.push(m.text());
  });

  // The episode, the key and the voice, as the import page and the popup store them.
  const popup0 = await ext.openPopup();
  await popup0.locator('#subtitles > summary').click();
  const importOpened = ext.ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/import.html') });
  await popup0.locator('#subtitle-import').click();
  const importPage = await importOpened;
  await importPage.locator('#import-file').setInputFiles({
    name: 'sp.srt',
    mimeType: 'application/x-subrip',
    buffer: Buffer.from(SRT, 'utf8'),
  });
  await expect(importPage.locator('#import-status')).toHaveText(msg('importPageDone', '2'));
  await importPage.close();
  await popup0.close();
  expect((await ext.getLocal(`episode:${KEY}`))[`episode:${KEY}`]).toBeTruthy();
  await ext.setLocal({ 'speechify.v1': { key: 'sk_fake_speechify' } });

  await video.bringToFront();
  const popup = await ext.openPopup();
  await popup.evaluate(() =>
    chrome.runtime.sendMessage({ to: 'bg', type: 'dub-options', voice: 'Speechify Thanh Diệp' }),
  );
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  await popup.locator('#dub').check();
  await popup.close();

  await video.bringToFront();
  await video.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement;
    v.currentTime = 0.5;
    await v.play();
  });

  await expect.poll(() => logs.filter((l) => l.startsWith('speechify: played:')).length, { timeout: 15_000 }).toBe(2);
  expect(logs.join('\n')).not.toMatch(/Error/);
  expect(asked.every((a) => a.voice === 'thanh-diep' && a.auth === 'Bearer sk_fake_speechify')).toBe(true);
  expect(new Set(asked.map((a) => a.input))).toEqual(new Set(['Xin chào các bạn', 'Tạm biệt nhé']));
});
