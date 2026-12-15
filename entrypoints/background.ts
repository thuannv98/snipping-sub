import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import type { OffscreenMsg, PopupMsg, Reply, VideoTimeMsg } from '../lib/messages';
import { pagePin, pageScan, pageScanStop } from '../lib/page-scan';

const OFFSCREEN_URL = 'offscreen.html';

async function ensureOffscreen(): Promise<void> {
  const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as any] });
  if (contexts.length > 0) return;
  await browser.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA' as any],
    justification: 'Giữ stream của tab để đọc phụ đề bằng OCR.',
  });
}

function toOffscreen(msg: OffscreenMsg): Promise<Reply> {
  return browser.runtime.sendMessage(msg) as Promise<Reply>;
}

async function handle(msg: PopupMsg): Promise<Reply> {
  await ensureOffscreen();
  if (msg.type === 'start' || msg.type === 'scan-start') {
    // Stop the previous session first: a tab can only have one capture session at a time.
    await toOffscreen({ to: 'offscreen', type: 'stop' });
    // A stream ID is single use and expires after a few seconds, so hand it over immediately.
    const streamId = await browser.tabCapture.getMediaStreamId({ targetTabId: msg.tabId });
    const started = await toOffscreen({ to: 'offscreen', type: msg.type, streamId, settings: msg.settings });
    if (msg.type === 'start' || !started.ok) return started;

    // Pre-scan: the stream is open, now let the video page fast-forward. Done here rather than in the popup,
    // because the popup may be closed while OCR is starting up.
    const r = msg.settings.region;
    const fx = (r.x + r.w / 2) / 100;
    const fy = (r.y + r.h / 2) / 100;
    let error = '';
    let diag = '';
    try {
      // Step 1: ask every frame which one has a video under the subtitle region.
      const probes = await browser.scripting.executeScript({
        target: { tabId: msg.tabId, allFrames: true },
        func: pageScan,
        args: [msg.rate, msg.seconds, fx, fy, false],
      });
      const best = probes
        .filter((p) => (p.result?.score ?? 0) > 0)
        .sort((a, b) => b.result!.score - a.result!.score)[0];
      if (!best) {
        error = `Không tìm thấy video đang hiển thị trong trang (${probes.map((p) => p.result?.info ?? 'không đọc được').join(' | ')}).`;
      } else {
        // Step 2: drive the video in that frame only.
        const run = await browser.scripting.executeScript({
          target: { tabId: msg.tabId, frameIds: [best.frameId] },
          func: pageScan,
          args: [msg.rate, msg.seconds, fx, fy, true],
        });
        diag = run[0]?.result?.info ?? '';
        const pin = await browser.scripting
          .executeScript({
            target: { tabId: msg.tabId, frameIds: [best.frameId] },
            world: 'MAIN',
            func: pagePin,
            args: [msg.rate],
          })
          .catch((e) => [{ result: `không khoá được: ${e instanceof Error ? e.message : String(e)}` }]);
        diag += ` Khoá tốc độ: ${pin[0]?.result}.`;
        await browser.storage.session.set({ scanTabId: msg.tabId, scanFrameId: best.frameId });
      }
    } catch (e) {
      error = `Không chạy được mã trong trang video: ${e instanceof Error ? e.message : String(e)}`;
    }
    await browser.storage.local.set({ scanDiag: error || diag });
    if (error) {
      await toOffscreen({ to: 'offscreen', type: 'scan-abort', error });
      return { ok: false, error };
    }
    return started;
  }
  if (msg.type === 'scan-stop') {
    const st = (await browser.storage.session.get(['scanTabId', 'scanFrameId'])) as {
      scanTabId?: number;
      scanFrameId?: number;
    };
    if (st.scanTabId !== undefined)
      await browser.scripting
        .executeScript({ target: { tabId: st.scanTabId, frameIds: [st.scanFrameId ?? 0] }, func: pageScanStop })
        .catch(() => {});
    return toOffscreen({ to: 'offscreen', type: 'scan-stop' });
  }
  const { to: _to, ...action } = msg;
  return toOffscreen({ to: 'offscreen', ...action } as OffscreenMsg);
}

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: PopupMsg | VideoTimeMsg, _sender, sendResponse) => {
    if (msg?.to !== 'bg') return;
    if (msg.type === 'vt') {
      // Video clock from the page: forward to offscreen, no reply needed.
      void browser.runtime.sendMessage({ ...msg, to: 'offscreen' }).catch(() => {});
      return;
    }
    handle(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true; // reply asynchronously
  });
});
