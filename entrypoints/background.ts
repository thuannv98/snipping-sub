import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { createAutoshow } from '../lib/autoshow';
import { createEditSaver } from '../lib/cue-edit';
import { createJob, JobError, type Job, type JobDeps, type OverlayOutcome } from '../lib/job';
import {
  isJobRequest,
  JOB_STATE_KEY,
  TRANSLATE_DIAG_KEY,
  type JobRequest,
  type JobStateMsg,
} from '../lib/job-protocol';
import type { Reply, VideoTimeMsg } from '../lib/messages';
import {
  DUB_DIAG_KEY,
  isCaptionStyleModeMsg,
  isCaptionStylePutMsg,
  isDubDiagMsg,
  isDubSetMsg,
  isDubVoiceToldMsg,
  isOverlayDiagMsg,
  isOverlayEditMsg,
  OVERLAY_DIAG_KEY,
  isOverlayLookupMsg,
  type CaptionStyleModeMsg,
  type CaptionStyleModeReply,
  type CaptionStylePutMsg,
  type DubDiagMsg,
  type DubOptions,
  type DubSetMsg,
  type DubSetReply,
  type DubStatus,
  type DubVoiceToldMsg,
  type OverlayCuesMsg,
  type OverlayDiagMsg,
  type OverlayDubMsg,
  type OverlayEditMsg,
  type OverlayLookupMsg,
  type OverlayReply,
  type OverlayStyleMsg,
  type OverlayStyleReply,
} from '../lib/overlay-protocol';
import { NO_VIDEO_WAIT_MS } from '../lib/overlay-follow';
import { pickRegion } from '../lib/region-picker';
import { isRegionPickedMsg, shouldResetAfterRegionPick, type RegionPickedMsg } from '../lib/region-protocol';
import { createControlStore } from '../lib/control-scan';
import { createScanDriver } from '../lib/scan-driver';
import { createStore, episodeKey } from '../lib/store';
import { createRunTimer, TIMING_DIAG_KEY } from '../lib/timing';
import { translateCues } from '../lib/translate';
import type { JobState } from '../lib/types';
import { WELCOME_PATH, welcomeOnInstalled } from '../lib/welcome';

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

function injectOverlay(tabId: number) {
  return browser.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/overlay.js'] });
}

async function showOverlay(tabId: number, cues: OverlayCuesMsg): Promise<OverlayOutcome> {
  const msg: OverlayCuesMsg = { ...cues, dub: await store.getDubOptions() };
  // The site's caption style (C-11). The tab's URL is readable here: the click or shortcut granted activeTab.
  const url = (await browser.tabs.get(tabId).catch(() => undefined))?.url;
  if (url) msg.style = await store.getCaptionStyle(url).catch(() => undefined);
  if (!msg.style) delete msg.style;
  try {
    await injectOverlay(tabId);
  } catch (e) {
    throw new JobError(
      'overlay',
      `Overlay script could not be injected: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const reply = (await browser.tabs.sendMessage(tabId, msg)) as OverlayReply | undefined;
  if (!reply?.ok) throw new JobError('overlay', `Overlay refused the cues: ${reply ? reply.reason : 'no reply'}`);
  if (!reply.pending) {
    // Drawn at once: a line about an earlier wait would only mislead.
    await browser.storage.local.remove(OVERLAY_DIAG_KEY).catch(() => {});
    return {};
  }
  // No video to draw on yet: the overlay waits for one and reports the outcome (`overlay-diag`), which replaces this.
  const line =
    `Overlay: no video qualified when the cues came (${reply.videos}); ` +
    `waiting for one, up to ${NO_VIDEO_WAIT_MS / 1000} s of visible time.`;
  await browser.storage.local.set({ [OVERLAY_DIAG_KEY]: line }).catch(() => {});
  return { pending: true };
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
  const [episode, region, settings, dub, style] = await Promise.all([
    store.getEpisode(key),
    store.getRegion(url),
    store.getSettings(),
    store.getDubOptions(),
    store.getCaptionStyle(url),
  ]);
  if (!episode || !region || !episode.cues.some((c) => c.text)) return null;
  const { cueLeadSeconds } = settings;
  return { type: 'overlay-cues', cues: episode.cues, region, cueLeadSeconds, episodeKey: key, dub, style };
}

/**
 * Caption style mode (C-11), from the popup or the `caption-style` shortcut: inject the overlay script into `tabId`
 * (granted by the click or the shortcut through activeTab) and turn the mode on, off, or over (`on` undefined).
 */
async function setStyleMode(tabId: number, on?: boolean): Promise<CaptionStyleModeReply> {
  let url: string | undefined;
  try {
    url = (await browser.tabs.get(tabId)).url;
    await injectOverlay(tabId);
  } catch {
    return { result: 'unavailable' };
  }
  if (!url) return { result: 'unavailable' };
  const [style, region] = await Promise.all([store.getCaptionStyle(url), store.getRegion(url)]);
  const msg: OverlayStyleMsg = { type: 'overlay-style', style };
  if (on !== undefined) msg.on = on;
  if (region) msg.region = region;
  const reply = (await browser.tabs.sendMessage(tabId, msg).catch(() => undefined)) as OverlayStyleReply | undefined;
  if (!reply) return { result: 'unavailable' };
  if (!reply.ok) return { result: 'no-video' };
  return { result: reply.on ? 'on' : 'off' };
}

/** Sends dubbing options to the overlay script in `tabId`; undefined when it is not there. */
async function sendDub(tabId: number, dub: DubOptions): Promise<DubStatus | undefined> {
  const msg: OverlayDubMsg = { type: 'overlay-dub', dub };
  return (await browser.tabs.sendMessage(tabId, msg).catch(() => undefined)) as DubStatus | undefined;
}

/**
 * Dubbing (B-11), from the popup or the `toggle-dub` shortcut: store the choice and apply it. Turning on injects the
 * overlay script into `tabId` (granted by the click or the shortcut through activeTab), which also shows the saved
 * translation there. Turning off or changing the volume factor reaches every tab where the script runs.
 */
async function setDub(tabId: number, patch: Partial<DubOptions>): Promise<DubSetReply> {
  const dub = await store.putDubOptions(patch);
  if (!dub.on) {
    const tabs = await browser.tabs.query({}).catch(() => []);
    await Promise.all(tabs.map((tab) => (tab.id === undefined ? undefined : sendDub(tab.id, dub))));
    return { on: false, result: 'off' };
  }
  try {
    await injectOverlay(tabId);
  } catch {
    return { on: true, result: 'unavailable' };
  }
  const status = await sendDub(tabId, dub);
  if (!status) return { on: true, result: 'unavailable' };
  if (!status.on) {
    // No voice: keep the stored choice off, so other pages do not try again and the popup shows it off.
    await store.putDubOptions({ on: false });
    return { on: false, result: status.reason === 'no-voice' ? 'no-voice' : 'unavailable' };
  }
  const reply: DubSetReply = { on: true, result: status.overlay ? 'on' : 'no-overlay', activation: status.activation };
  if (status.voice) reply.voice = status.voice;
  return reply;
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
  // The tab's URL is readable while the activeTab grant lasts; when it is not, the scan's own report decides (C-10).
  pageKey: async (tabId) => {
    const url = (await browser.tabs.get(tabId)).url;
    if (!url) return undefined;
    try {
      return episodeKey(url);
    } catch {
      return undefined;
    }
  },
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
  // First install only (C-08): open the welcome page with the API key guide. Needs no permission.
  browser.runtime.onInstalled.addListener(
    (details) =>
      void welcomeOnInstalled(details, {
        storage: browser.storage.local,
        open: () => browser.tabs.create({ url: browser.runtime.getURL(WELCOME_PATH) }),
      }).catch(() => {}),
  );
  browser.runtime.onStartup.addListener(() => void autoshow.reconcile().catch(() => {}));
  // Keyboard shortcut (manifest `commands`): pick the subtitle region on the tab it was pressed in.
  browser.commands.onCommand.addListener((command, tab) => {
    if (tab?.id === undefined) return;
    if (command === 'pick-region') void pickRegion(tab.id);
    if (command === 'caption-style') void setStyleMode(tab.id).catch(() => {});
    if (command === 'toggle-dub') {
      const tabId = tab.id;
      void store
        .getDubOptions()
        .then((d) => setDub(tabId, { on: !d.on }))
        .catch(() => {});
    }
  });
  browser.runtime.onMessage.addListener(
    (
      msg:
        | VideoTimeMsg
        | JobRequest
        | RegionPickedMsg
        | OverlayLookupMsg
        | OverlayEditMsg
        | DubSetMsg
        | DubDiagMsg
        | OverlayDiagMsg
        | DubVoiceToldMsg
        | CaptionStyleModeMsg
        | CaptionStylePutMsg,
      sender,
      sendResponse,
    ) => {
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
      if (isDubDiagMsg(msg)) {
        if (sender.tab?.id === undefined) return;
        void browser.storage.local.set({ [DUB_DIAG_KEY]: msg.line }).catch(() => {});
        return;
      }
      if (isOverlayDiagMsg(msg)) {
        // How the overlay's wait for a video ended (attached, given up, page moved).
        if (sender.tab?.id === undefined) return;
        void browser.storage.local.set({ [OVERLAY_DIAG_KEY]: msg.line }).catch(() => {});
        return;
      }
      if (isDubVoiceToldMsg(msg)) {
        // The overlay told the user their chosen voice is missing (C-06): not again on other pages.
        if (sender.tab?.id === undefined) return;
        void store.putDubOptions({ voiceMissingTold: msg.voice }).catch(() => {});
        return;
      }
      if (isDubSetMsg(msg)) {
        // From the popup only, which has no tab of its own.
        if (sender.tab) return;
        const { on, duck, rate } = msg;
        const patch: Partial<DubOptions> = {};
        if (on !== undefined) patch.on = on;
        if (duck !== undefined) patch.duck = duck;
        if (rate !== undefined) patch.rate = rate;
        setDub(msg.tabId, patch)
          .then(sendResponse)
          .catch(() => sendResponse({ on: false, result: 'unavailable' } satisfies DubSetReply));
        return true;
      }
      if (isCaptionStyleModeMsg(msg)) {
        // From the popup only, which has no tab of its own.
        if (sender.tab) return;
        setStyleMode(msg.tabId, msg.on)
          .then(sendResponse)
          .catch(() => sendResponse({ result: 'unavailable' } satisfies CaptionStyleModeReply));
        return true;
      }
      if (isCaptionStylePutMsg(msg)) {
        // Only the overlay content script, running in a tab, sends this.
        if (sender.tab?.id === undefined) return;
        store
          .putCaptionStyle(msg.url, msg.style)
          .then(sendResponse)
          .catch(() => sendResponse(undefined));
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
