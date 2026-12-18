import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { createAutoshow } from '../lib/autoshow';
import { createEditSaver } from '../lib/cue-edit';
import { createJob, JobError, type Job, type JobDeps } from '../lib/job';
import {
  isJobRequest,
  JOB_STATE_KEY,
  TRANSLATE_DIAG_KEY,
  type JobRequest,
  type JobStateMsg,
} from '../lib/job-protocol';
import type { Reply, VideoTimeMsg } from '../lib/messages';
import {
  isOverlayEditMsg,
  isOverlayLookupMsg,
  type OverlayCuesMsg,
  type OverlayEditMsg,
  type OverlayLookupMsg,
  type OverlayReply,
} from '../lib/overlay-protocol';
import { pickRegion } from '../lib/region-picker';
import { isRegionPickedMsg, shouldResetAfterRegionPick, type RegionPickedMsg } from '../lib/region-protocol';
import { createControlStore } from '../lib/control-scan';
import { createScanDriver } from '../lib/scan-driver';
import { createStore, episodeKey } from '../lib/store';
import { createRunTimer, TIMING_DIAG_KEY } from '../lib/timing';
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

const store = createStore(browser.storage.local);

/**
 * Auto-show (B-07): the overlay registered per origin the user granted from the popup. The popup grants and revokes;
 * the service worker keeps the registrations in line with the permissions (lib/autoshow.ts).
 */
const autoshow = createAutoshow({
  permissions: browser.permissions,
  scripting: browser.scripting,
  storage: browser.storage.local,
});

/**
 * The saved translation for the video at `url`, as an overlay message, or null when there is none. Asked by the overlay
 * content script when the page changes video without a reload.
 */
async function lookupOverlay(url: string): Promise<OverlayCuesMsg | null> {
  let key: string;
  try {
    key = episodeKey(url);
  } catch {
    return null;
  }
  const [episode, region, settings] = await Promise.all([
    store.getEpisode(key),
    store.getRegion(url),
    store.getSettings(),
  ]);
  if (!episode || !region || !episode.cues.some((c) => c.text)) return null;
  return { type: 'overlay-cues', cues: episode.cues, region, cueLeadSeconds: settings.cueLeadSeconds, episodeKey: key };
}

/** Saves lines edited on the overlay (B-06), one at a time. */
const saveEdit = createEditSaver(store);

// Wall-clock time of each phase (B-01), written next to the scan and translation lines.
const timer = createRunTimer({
  now: () => Date.now(),
  write: (line) => void browser.storage.local.set({ [TIMING_DIAG_KEY]: line }).catch(() => {}),
});
const controlScans = createControlStore(browser.storage.local);

const jobDeps: JobDeps = {
  store,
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
  translate: async (cues, settings, options) => {
    const result = await translateCues(cues, settings, options);
    // Shown under Diagnostics in the popup, next to the scan line.
    await browser.storage.local.set({ [TRANSLATE_DIAG_KEY]: result.diag }).catch(() => {});
    return result;
  },
  showOverlay,
  saveControlScan: (scan) => controlScans.put(scan),
};
const job: Job = createJob(timer.wrap(jobDeps));

async function handleJob(msg: JobRequest): Promise<Reply<JobState>> {
  switch (msg.type) {
    case 'job-get':
      return { ok: true, data: await job.get() };
    case 'job-stop':
      return { ok: true, data: await job.stop() };
    case 'job-start': {
      // No storage read or other wait before this point beyond the tab lookup: tabCapture needs the click's grant.
      timer.begin();
      const url = msg.url ?? (await browser.tabs.get(msg.tabId)).url ?? '';
      const { mode, controlSeconds } = msg;
      return { ok: true, data: await job.start({ tabId: msg.tabId, url, mode, controlSeconds }) };
    }
  }
}

export default defineBackground(() => {
  // A worker restarted mid-run picks up where the session state says it was.
  void job.resume();
  // A permission taken away in chrome://extensions: stop injecting there. After a browser start or an extension
  // update, put back registrations that did not survive and drop those whose permission is gone.
  browser.permissions.onRemoved.addListener((p) => void autoshow.permissionsRemoved(p.origins ?? []).catch(() => {}));
  browser.runtime.onInstalled.addListener(() => void autoshow.reconcile().catch(() => {}));
  browser.runtime.onStartup.addListener(() => void autoshow.reconcile().catch(() => {}));
  // Keyboard shortcut (manifest `commands`): pick the subtitle region on the tab it was pressed in.
  browser.commands.onCommand.addListener((command, tab) => {
    if (command === 'pick-region' && tab?.id !== undefined) void pickRegion(tab.id);
  });
  browser.runtime.onMessage.addListener(
    (msg: VideoTimeMsg | JobRequest | RegionPickedMsg | OverlayLookupMsg | OverlayEditMsg, sender, sendResponse) => {
      if (isRegionPickedMsg(msg)) {
        // A region was just picked in a tab (the popup may already be closed). If that tab's last run failed for want
        // of a region, go back to idle so the popup offers "Scan and translate" again.
        const tabId = sender.tab?.id;
        void job
          .get()
          .then((state) => (shouldResetAfterRegionPick(state, tabId, msg.result) ? job.stop() : undefined))
          .catch(() => {});
        return;
      }
      if (msg?.to !== 'bg') return;
      if (isOverlayLookupMsg(msg)) {
        // Only the overlay content script, running in a tab, asks this.
        if (sender.tab?.id === undefined) return;
        lookupOverlay(msg.url)
          .then(sendResponse)
          .catch(() => sendResponse(null));
        return true;
      }
      if (isOverlayEditMsg(msg)) {
        if (sender.tab?.id === undefined) return;
        let key = msg.episodeKey;
        try {
          key ??= episodeKey(msg.url);
        } catch {
          return void sendResponse({ ok: false, reason: 'no-episode' });
        }
        saveEdit(key, msg.edit)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false, reason: 'no-episode' }));
        return true;
      }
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
        return true; // reply asynchronously
      }
    },
  );
});
