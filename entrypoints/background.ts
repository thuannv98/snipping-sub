import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import {
  applyAutoshowWrite,
  createAutoshow,
  isAutoshowWriteMsg,
  type AutoshowWriteMsg,
  type AutoshowWriteReply,
} from '../lib/autoshow';
import { routeCommand, toggleOverlay } from '../lib/commands';
import { createEditSaver } from '../lib/cue-edit';
import { cleanTitle } from '../lib/episode-title';
import {
  applyEpisodeWrite,
  isEpisodeWriteMsg,
  type EpisodeWriteMsg,
  type EpisodeWriteReply,
} from '../lib/episode-write';
import { createJob, DEFAULT_REGION, JobError, type Job, type JobDeps, type OverlayOutcome } from '../lib/job';
import {
  isJobRequest,
  JOB_STATE_KEY,
  SCAN_DIAG_KEY,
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
  isOverlayShowSavedMsg,
  showSavedOverlay,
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
  type OverlayShowSavedMsg,
  type OverlayShowSavedReply,
  type OverlayStyleMsg,
  type OverlayStyleReply,
  type OverlayToggleReply,
} from '../lib/overlay-protocol';
import { NO_VIDEO_WAIT_MS } from '../lib/overlay-follow';
import { pickRegion } from '../lib/region-picker';
import {
  applyRegionStoreMsg,
  isRegionPickedMsg,
  isRegionStoreMsg,
  shouldResetAfterRegionPick,
  type RegionPickedMsg,
  type RegionStoreMsg,
} from '../lib/region-protocol';
import { createControlStore } from '../lib/control-scan';
import { createScanDriver } from '../lib/scan-driver';
import { applyDubWrite, isDubWriteMsg, type DubWriteMsg, type DubWriteReply } from '../lib/popup-write';
import { checkBgSender } from '../lib/sender-policy';
import { createStore, episodeKey } from '../lib/store';
import { createRunTimer, TIMING_DIAG_KEY } from '../lib/timing';
import { changeEpisodeOffset, isEpisodeOffsetMsg, leadWithOffset } from '../lib/timing-offset';
import { toLlmProvider, translateCues } from '../lib/translate';
import { fetchCloudOcr, isCloudOcrMsg, type CloudOcrMsg, type CloudOcrReply } from '../lib/cloud-ocr';
import { resolveBaseUrl } from '../lib/store';
import { fetchSpeechify, isSpeechifyTtsMsg, SPEECHIFY_ITEM, type SpeechifyTtsMsg } from '../lib/speechify';
import type { Episode, JobState } from '../lib/types';
import { WELCOME_PATH, welcomeOnInstalled } from '../lib/welcome';

// ---------- One-click job (A-05): scan, translate, ready. Protocol: lib/job-protocol.ts ----------

const scanDriver = createScanDriver();

/** Session storage key of a finished scan storage.local had no room for (`JobDeps.unsavedScan`). */
const UNSAVED_SCAN_KEY = 'job.unsavedScan';
/** Room left in session storage for the job state beside a kept scan. */
const SESSION_HEADROOM_BYTES = 256 * 1024;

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

const store = createStore(browser.storage.local, {
  // The episode a run is scanning or translating is never evicted to make room (`job` exists by the time it is asked).
  inUse: async () => {
    const s = await job.get();
    return (s.phase === 'scanning' || s.phase === 'translating') && s.episodeKey ? [s.episodeKey] : [];
  },
  // No place lists evicted episodes, so the count goes on the scan diagnostic line (popup, Chẩn đoán).
  onQuotaEvict: (keys) => void noteQuotaEvict(keys.length),
});

async function noteQuotaEvict(count: number): Promise<void> {
  const line = (await browser.storage.local.get(SCAN_DIAG_KEY).catch(() => ({}) as Record<string, unknown>))[
    SCAN_DIAG_KEY
  ];
  const note = `Storage full: evicted ${count} least recently written episode(s) to make room.`;
  await browser.storage.local
    .set({ [SCAN_DIAG_KEY]: typeof line === 'string' && line ? `${line} ${note}` : note })
    .catch(() => {});
}

/**
 * Auto-show (B-07): the overlay registered per origin the user granted from the popup. The popup asks for the
 * permission; this worker is the only writer of the list: it applies the popup's grants and revokes and keeps the
 * registrations in line with the permissions, all in one queue (lib/autoshow.ts).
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
  if (!episode || !episode.cues.some((c) => c.text)) return null;
  // A translation needs no region of its own (an imported subtitle file was never scanned): same default as the job.
  return {
    type: 'overlay-cues',
    cues: episode.cues,
    region: region ?? DEFAULT_REGION,
    cueLeadSeconds: leadWithOffset(settings.cueLeadSeconds, episode),
    episodeKey: key,
    dub,
    style,
  };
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

/**
 * "Hiện bản dịch cũ" (popup): the saved translation of the tab's video through the job's own send (`showOverlay`:
 * inject, the site's caption style and the dubbing choice), with the cues the overlay's lookup gives (`lookupOverlay`:
 * the live cues, never the retranslation draft, and the site's region or the default). No run, so no API call.
 */
function showSaved(tabId: number): Promise<OverlayShowSavedReply> {
  return showSavedOverlay(tabId, {
    tabUrl: async (id) => (await browser.tabs.get(id)).url,
    lookup: lookupOverlay,
    show: showOverlay,
  });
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

/**
 * Saves lines edited on the overlay (B-06). Through `store.updateEpisode`, the same queue as the job's saves, so an
 * edit made while a run translates is never written over.
 */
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
  // A scan storage.local had no room for. Session storage outlives Chrome stopping the idle worker, is cleared when
  // the browser closes, and is open to trusted contexts only by default (the `storage` permission covers it). It has
  // its own quota (about 10 MB): a scan that does not fit, with room left for the job state, stays in memory only.
  unsavedScan: {
    load: async () => (await browser.storage.session.get(UNSAVED_SCAN_KEY))[UNSAVED_SCAN_KEY] as Episode | undefined,
    save: async (episode) => {
      const bytes = new TextEncoder().encode(JSON.stringify(episode)).length;
      const quota = (browser.storage.session as { QUOTA_BYTES?: number }).QUOTA_BYTES ?? 10 * 1024 * 1024;
      if (bytes > quota - SESSION_HEADROOM_BYTES) throw new Error(`The scan (${bytes} bytes) does not fit`);
      await browser.storage.session.set({ [UNSAVED_SCAN_KEY]: episode });
    },
    clear: () => browser.storage.session.remove(UNSAVED_SCAN_KEY),
  },
};
const job: Job = createJob(timer.wrap(jobDeps));

/**
 * The page a content script of this extension runs on, from the browser's record of the sender, never from the
 * message: the top frame's URL, else the tab's. Undefined for anything that is not a content script in a tab.
 */
function senderPage(sender: { id?: string; url?: string; frameId?: number; tab?: { id?: number; url?: string } }) {
  if (sender.id !== browser.runtime.id || sender.tab?.id === undefined) return undefined;
  return (sender.frameId === 0 ? sender.url : undefined) || sender.tab.url || undefined;
}

/**
 * Rule 1: content scripts run in the page's renderer, so storage.local (API keys included) is closed to them. They ask
 * this worker for what they need (lib/region-protocol.ts, lib/overlay-protocol.ts). Chrome 102+; skipped without it.
 */
function lockStorage(): void {
  const local = browser.storage.local as { setAccessLevel?: (o: { accessLevel: string }) => Promise<void> };
  if (typeof local.setAccessLevel !== 'function') return;
  void local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
}

async function handleJob(msg: JobRequest): Promise<Reply<JobState>> {
  switch (msg.type) {
    case 'job-get':
      return { ok: true, data: await job.get() };
    case 'job-stop':
      return { ok: true, data: await job.stop() };
    case 'job-start': {
      // No storage read or other wait before this point beyond the tab lookup: tabCapture needs the click's grant.
      timer.begin();
      // The tab's address now, not the one the popup read when it opened: YouTube or Douyin may have moved to another
      // video since, and the scan saves under this key. The popup's copy is only a fallback when the tab is unreadable.
      const tab = await browser.tabs.get(msg.tabId).catch(() => undefined);
      const url = tab?.url || msg.url || '';
      // The title only when it was read with the URL used: a fallback URL may name another video than the tab's title.
      const title = tab?.url ? cleanTitle(tab.title, url) : undefined;
      const { mode, controlSeconds } = msg;
      return { ok: true, data: await job.start({ tabId: msg.tabId, url, title, mode, controlSeconds }) };
    }
  }
}

export default defineBackground(() => {
  lockStorage();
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
  // A scan whose tab closes (or is swapped for a prerendered one) can never finish: end it at its next poll, which puts
  // the capture back. Neither event needs the `tabs` permission. A reload or a navigation in the tab is caught by the
  // scan's own watchdog when the page stops reporting its clock (lib/scan-driver.ts).
  browser.tabs.onRemoved.addListener((tabId) => scanDriver.tabGone(tabId));
  browser.tabs.onReplaced.addListener((_added, removed) => scanDriver.tabGone(removed));
  // Keyboard shortcuts (manifest `commands`, lib/commands.ts), on the tab they were pressed in.
  browser.commands.onCommand.addListener(
    (command, tab) =>
      void routeCommand(command, tab, {
        pickRegion: (tabId) => pickRegion(tabId),
        captionStyle: (tabId) => setStyleMode(tabId),
        toggleDub: async (tabId) => setDub(tabId, { on: !(await store.getDubOptions()).on }),
        toggleOverlay: (tabId) =>
          toggleOverlay(tabId, {
            send: (id, msg) => browser.tabs.sendMessage(id, msg) as Promise<OverlayToggleReply | undefined>,
            showSaved,
          }),
      }),
  );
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
        | CaptionStylePutMsg
        | OverlayShowSavedMsg
        | EpisodeWriteMsg
        | DubWriteMsg
        | AutoshowWriteMsg
        | RegionStoreMsg
        | CloudOcrMsg
        | SpeechifyTtsMsg,
      sender,
      sendResponse,
    ) => {
      // Who may send what (lib/sender-policy.ts); also drops broadcasts meant for other contexts.
      if (!checkBgSender(msg, sender, { id: browser.runtime.id, base: browser.runtime.getURL('/') })) return;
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
      if (isCloudOcrMsg(msg)) {
        // Cloud OCR (lib/cloud-ocr.ts): the offscreen document sends stacked subtitle crops, the popup its check image;
        // read them with the provider, key and model of the translation settings.
        void (async (): Promise<CloudOcrReply> => {
          const settings = await store.getSettings();
          const baseUrl = resolveBaseUrl(settings);
          const apiKey = await store.getKey(settings.provider, baseUrl);
          if (!apiKey) return { ok: false, error: 'no API key' };
          const provider = toLlmProvider(settings.provider);
          return fetchCloudOcr({ provider, baseUrl, model: settings.model, apiKey }, msg.image, msg.count);
        })()
          .catch((e: unknown): CloudOcrReply => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
          .then(sendResponse);
        return true;
      }
      if (isRegionStoreMsg(msg)) {
        // The region picker content script: the region of its own page's site, nothing else.
        const page = senderPage(sender);
        if (!page) return;
        void applyRegionStoreMsg(store, page, msg).then(sendResponse);
        return true;
      }
      if (isOverlayLookupMsg(msg)) {
        // Only the overlay content script, running in a tab, asks this; for the page it is on, whatever `msg.url` says.
        const page = senderPage(sender);
        if (!page) return;
        lookupOverlay(page)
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
      if (isSpeechifyTtsMsg(msg)) {
        // EXPERIMENT (lib/speechify.ts): the overlay's Speechify voice. The key stays here, never in the page.
        void browser.storage.local
          .get(SPEECHIFY_ITEM)
          .then((got) =>
            fetchSpeechify(
              String((got[SPEECHIFY_ITEM] as { key?: unknown } | undefined)?.key ?? ''),
              msg.text,
              msg.voice,
            ),
          )
          .then(sendResponse, (e: Error) => sendResponse({ ok: false, error: e.message }));
        return true;
      }
      if (isDubSetMsg(msg)) {
        // From our own pages only (the popup, or the popup page opened in a tab): lib/sender-policy.ts.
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
        // From our own pages only (the popup, or the popup page opened in a tab): lib/sender-policy.ts.
        setStyleMode(msg.tabId, msg.on)
          .then(sendResponse)
          .catch(() => sendResponse({ result: 'unavailable' } satisfies CaptionStyleModeReply));
        return true;
      }
      if (isOverlayShowSavedMsg(msg)) {
        // From our own pages only (the popup, or the popup page opened in a tab): lib/sender-policy.ts.
        showSaved(msg.tabId)
          .then(sendResponse)
          .catch(() => sendResponse({ result: 'unavailable' } satisfies OverlayShowSavedReply));
        return true;
      }
      if (isEpisodeOffsetMsg(msg)) {
        // From the popup only. Stored through `store.updateEpisode`; the overlay in the tab, if any, gets the new lead.
        changeEpisodeOffset(msg, {
          store,
          tabUrl: async (id) => (await browser.tabs.get(id)).url,
          keyOf: episodeKey,
          refresh: async (tabId, url) => {
            const cues = await lookupOverlay(url);
            // Without the dubbing options: the overlay keeps the ones it has, so the voice is not set up again.
            if (cues) await browser.tabs.sendMessage(tabId, { ...cues, dub: undefined }).catch(() => {});
          },
        }).then(sendResponse);
        return true;
      }
      if (isCaptionStylePutMsg(msg)) {
        // Only the overlay content script, running in a tab, sends this; for its own page's site.
        const page = senderPage(sender);
        if (!page) return;
        store
          .putCaptionStyle(page, msg.style)
          .then(sendResponse)
          .catch(() => sendResponse(undefined));
        return true;
      }
      if (isEpisodeWriteMsg(msg)) {
        // Only extension pages (the popup, the import page) ask: this worker is the single writer of episodes, so
        // their writes go through the same queue as the job's batch saves (lib/episode-write.ts).
        if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('/'))) return;
        applyEpisodeWrite({ store, jobState: () => job.get() }, msg)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false, reason: 'failed' } satisfies EpisodeWriteReply));
        return true;
      }
      if (isDubWriteMsg(msg)) {
        // The popup's dubbing settings: written here, in the store's dub queue, which dubbing on and off and the
        // missing voice note go through too (lib/popup-write.ts). Extension pages only (lib/sender-policy.ts).
        applyDubWrite(store, msg)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false } satisfies DubWriteReply));
        return true;
      }
      if (isAutoshowWriteMsg(msg)) {
        // The popup's auto-show grants and revokes, in the same queue as `reconcile` and `permissionsRemoved`.
        applyAutoshowWrite(autoshow, msg)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false } satisfies AutoshowWriteReply));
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
        // Only from the frame being scanned, which the driver knows.
        if (!scanDriver.onVideoTime(msg, { tabId: sender.tab?.id, frameId: sender.frameId })) return;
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
