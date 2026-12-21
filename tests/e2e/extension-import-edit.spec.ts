import { readFileSync } from 'node:fs';
import { expect, msg, seekPaused, shown, test, VIDEO_ORIGIN } from './ext-harness';

/**
 * Journey 1 on the built extension: import an SRT for a video page, see the right line at the right time, fix a line
 * on the overlay, reload, see the fix again, and export it from the popup. No API call is made at any point.
 */
// Runs inside the extension, where `chrome` exists.
declare const chrome: any;

const SRT = `1
00:00:01,000 --> 00:00:03,000
Xin chào các bạn

2
00:00:04,000 --> 00:00:06,000
Tạm biệt nhé

3
00:00:07,000 --> 00:00:09,000
Hẹn gặp lại
`;

const PATH = '/watch/ep1';
const KEY = `${VIDEO_ORIGIN}${PATH}`;
const EDITED = 'Chào tạm biệt, đã sửa';

test('import an SRT, watch it, edit a line on the overlay, reload, export the edit', async ({ ext }) => {
  const video = await ext.openVideo(PATH);

  // Popup on the video's tab: nothing saved yet, so "Import subtitles" opens the import page for this video.
  let popup = await ext.openPopup();
  await expect(popup.locator('#main')).toHaveText(msg('actionScanAndTranslate'));
  await popup.locator('#subtitles > summary').click();
  const importOpened = ext.ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/import.html') });
  await popup.locator('#subtitle-import').click();
  const importPage = await importOpened;
  await expect(importPage.locator('#import-target')).toContainText('Tập 1');
  await importPage.locator('#import-file').setInputFiles({
    name: 'tap-1.srt',
    mimeType: 'application/x-subrip',
    buffer: Buffer.from(SRT, 'utf8'),
  });
  await expect(importPage.locator('#import-status')).toHaveText(msg('importPageDone', '3'));
  const stored = (await ext.getLocal(`episode:${KEY}`))[`episode:${KEY}`];
  expect(stored.cues.map((c: { text: string }) => c.text)).toEqual(['Xin chào các bạn', 'Tạm biệt nhé', 'Hẹn gặp lại']);
  await importPage.close();
  await popup.close();

  // "Show translation": the saved episode goes to the overlay without any run.
  await video.bringToFront();
  popup = await ext.openPopup();
  await expect(popup.locator('#main')).toHaveText(msg('actionShowTranslation'));
  await popup.locator('#main').click();
  await expect.poll(async () => (await ext.jobState())?.phase).toBe('ready');
  await expect(popup.locator('#message')).toHaveText(msg('phaseReady'));

  // The right line at the right time (cues show `cueLeadSeconds`, 0.2 s, early), nothing in the gaps.
  for (const [t, text] of [
    [1.5, 'Xin chào các bạn'],
    [3.5, ''],
    [5.0, 'Tạm biệt nhé'],
    [8.5, 'Hẹn gặp lại'],
    [8.9, ''],
  ] as const) {
    await seekPaused(video, t);
    await expect.poll(() => shown(video), { message: `at ${t} s` }).toBe(text);
  }

  // Edit the line on screen: E opens it, Enter saves it through the service worker.
  await seekPaused(video, 5.0);
  await expect.poll(() => shown(video)).toBe('Tạm biệt nhé');
  await video.bringToFront();
  await video.keyboard.press('e');
  await expect
    .poll(() =>
      video.evaluate(() => {
        const host = document.querySelector('[data-hardsub-overlay]') as HTMLElement | null;
        return (host?.shadowRoot?.querySelector('input.edit') as HTMLInputElement | null)?.value ?? null;
      }),
    )
    .toBe('Tạm biệt nhé');
  await video.keyboard.press('ControlOrMeta+KeyA');
  await video.keyboard.type(EDITED);
  await video.keyboard.press('Enter');
  await expect.poll(() => shown(video)).toBe(EDITED);
  await expect
    .poll(async () => (await ext.getLocal(`episode:${KEY}`))[`episode:${KEY}`].cues[1])
    .toMatchObject({ text: EDITED, edited: true, start: 4, end: 6 });
  await popup.close();

  // Reload: the overlay is gone with the page, and "Show translation" brings it back with the edit.
  await video.reload();
  await video.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 2);
  expect(await shown(video)).toBe('');
  await video.bringToFront();
  popup = await ext.openPopup();
  await expect(popup.locator('#main')).toHaveText(msg('actionShowTranslation'));
  await popup.locator('#main').click();
  await seekPaused(video, 5.0);
  await expect.poll(() => shown(video)).toBe(EDITED);
  await seekPaused(video, 1.5);
  await expect.poll(() => shown(video)).toBe('Xin chào các bạn');

  // Export from the popup: an SRT with the edited text in place of the imported one.
  await popup.locator('#subtitles > summary').click();
  await expect(popup.locator('#subtitle-content')).toHaveValue('translation');
  await popup.locator('#subtitle-format').selectOption('srt');
  const download = popup.waitForEvent('download');
  await popup.locator('#subtitle-export').click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.srt$/);
  const text = readFileSync(await file.path(), 'utf8').replace(/\r\n/g, '\n');
  expect(text).toContain(`00:00:04,000 --> 00:00:06,000\n${EDITED}\n`);
  expect(text).toContain('Xin chào các bạn');
  expect(text).toContain('Hẹn gặp lại');
  expect(text).not.toContain('Tạm biệt nhé');
  expect(await popup.locator('#subtitle-status').textContent()).toContain('3');

  // No API key was ever needed, and nothing asked for one.
  expect(await ext.sw.evaluate(() => chrome.storage.local.get('translateDiag'))).toEqual({});
});
