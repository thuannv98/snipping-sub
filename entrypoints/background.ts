import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { createJob, JobError, type Job } from '../lib/job';
import { isJobRequest, JOB_STATE_KEY, type JobRequest, type JobStateMsg } from '../lib/job-protocol';
import type { OffscreenMsg, PopupMsg, Reply, VideoTimeMsg } from '../lib/messages';
import type { OverlayCuesMsg, OverlayReply } from '../lib/overlay-protocol';
import { pagePin, pageScan, pageScanStop } from '../lib/page-scan';
import { pickRegion } from '../lib/region-picker';
import { createScanDriver, ensureOffscreen, toOffscreen } from '../lib/scan-driver';
import { createStore } from '../lib/store';
import { translateCues } from '../lib/translate';
import type { JobState } from '../lib/types';

// ---------- One-click job (A-05): scan, translate, ready. Protocol: lib/job-protocol.ts ----------

const scanDriver = createScanDriver();

/** Keeps the service worker alive while a run waits on long fetches (an extension API call resets the idle timer). */
let keepAlive: ReturnType<typeof setInterval> | null = null;
function updateKeepAlive(state: JobState): void {
  const busy = state.phase === 'scanning' || state.phase === 'translating';
  if (busy && !keepAlive) keepAlive = setInterval(() => void browser.runtime.getPlatformInfo(), 20_000);
  if (!busy && keepAlive) {
    clearInterval(keepAlive);
    keepAlive = null;
  }
}

async function showOverlay(tabId: number, msg: OverlayCuesMsg): Promise<void> {
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/overlay.js'] });
  } catch (e) {
    throw new JobError(
      'overlay',
      `Overlay script could not be injected: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const reply = (await browser.tabs.sendMessage(tabId, msg)) as OverlayReply | undefined;
  if (!reply?.ok) throw new JobError('overlay', `Overlay refused the cues: ${reply ? reply.reason : 'no reply'}`);
}

const job: Job = createJob({
  store: createStore(browser.storage.local),
  session: {
    load: async () => (await browser.storage.session.get(JOB_STATE_KEY))[JOB_STATE_KEY] as JobState | undefined,
    save: (state) => browser.storage.session.set({ [JOB_STATE_KEY]: state }),
  },
  broadcast: (state) => {
    updateKeepAlive(state);
    const msg: JobStateMsg = { to: 'ui', type: 'job-state', state };
    // Rejects when no UI is open: that is fine.
    browser.runtime.sendMessage(msg).catch(() => {});
  },
  scan: (req, hooks) => scanDriver.scan(req, hooks),
  cleanupScan: (tabId) => scanDriver.cleanup(tabId),
  translate: translateCues,
  showOverlay,
});

async function handleJob(msg: JobRequest): Promise<Reply<JobState>> {
  switch (msg.type) {
    case 'job-get':
      return { ok: true, data: await job.get() };
    case 'job-stop':
      return { ok: true, data: await job.stop() };
    case 'job-start': {
      // No storage read or other wait before this point beyond the tab lookup: tabCapture needs the click's grant.
      const url = msg.url ?? (await browser.tabs.get(msg.tabId)).url ?? '';
      return { ok: true, data: await job.start({ tabId: msg.tabId, url }) };
    }
  }
}

// ---------- Measurement popup (M0), kept until A-08 rewrites the popup ----------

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
  // A worker restarted mid-run picks up where the session state says it was.
  void job.resume();
  // Keyboard shortcut (manifest `commands`): pick the subtitle region on the tab it was pressed in.
  browser.commands.onCommand.addListener((command, tab) => {
    if (command === 'pick-region' && tab?.id !== undefined) void pickRegion(tab.id);
  });
  browser.runtime.onMessage.addListener((msg: PopupMsg | VideoTimeMsg | JobRequest, _sender, sendResponse) => {
    if (msg?.to !== 'bg') return;
    if (msg.type === 'vt') {
      // Video clock from the page: forward to offscreen, no reply needed.
      scanDriver.onVideoTime(msg);
      void browser.runtime.sendMessage({ ...msg, to: 'offscreen' }).catch(() => {});
      return;
    }
    if (isJobRequest(msg)) {
      handleJob(msg)
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      return true;
    }
    handle(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true; // reply asynchronously
  });
});
