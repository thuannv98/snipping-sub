import { browser } from 'wxt/browser';
import {
  CLOUD_OCR_ITEM,
  cloudCheckImage,
  cloudCheckPassed,
  type CloudOcrMsg,
  type CloudOcrReply,
} from '../../lib/cloud-ocr';
import { SHORTCUTS_PAGE } from '../../lib/commands';
import { createAutoshowClient } from '../../lib/autoshow';
import { t } from '../../lib/i18n';
import { createControlStore } from '../../lib/control-scan';
import { isJobStateMsg, SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import {
  DUB_DIAG_KEY,
  OVERLAY_DIAG_KEY,
  type CaptionStyleModeMsg,
  type CaptionStyleModeReply,
  type DubSetMsg,
  type DubSetReply,
  type OverlayShowSavedMsg,
  type OverlayShowSavedReply,
} from '../../lib/overlay-protocol';
import { pickRegion } from '../../lib/region-picker';
import { cropFileName, SCAN_CROP_KEY, type CropImage } from '../../lib/scan-diag';
import { senderKind } from '../../lib/sender-policy';
import { createStore } from '../../lib/store';
import { IMPORT_PATH, importQuery } from '../../lib/subtitle-import';
import { TIMING_DIAG_KEY } from '../../lib/timing';
import type { EpisodeOffsetMsg, EpisodeOffsetReply } from '../../lib/timing-offset';
import { WELCOME_PATH } from '../../lib/welcome';
import type { JobState } from '../../lib/types';
import {
  base64ToBlob,
  createClipPlayer,
  fetchSpeechify,
  SPEECHIFY_ITEM,
  speechifyVoiceId,
  speechifyVoices,
} from '../../lib/speechify';
import { mountPopup, type PopupSpeech } from './app';

document.title = t('popupTitle');

/** The popup's speechSynthesis (C-06): the voice list and the preview button. No permission needed. */
function popupSpeech(): PopupSpeech | undefined {
  const synth = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  if (!synth) return undefined;
  // EXPERIMENT (lib/speechify.ts): Speechify voices in the list; the preview fetches with the stored key.
  const player = createClipPlayer();
  return {
    getVoices: () => [...synth.getVoices(), ...speechifyVoices()],
    onVoicesChanged: (cb) => synth.addEventListener('voiceschanged', cb),
    speak(text, voice, rate) {
      synth.cancel();
      player.stop();
      const sp = speechifyVoiceId(voice);
      if (sp) {
        return speechifyKey()
          .then((key) => fetchSpeechify(key, text, sp))
          .then((r) => {
            if (!r.ok) throw new Error(r.error);
            return player.play(base64ToBlob(r.data, r.mime), rate);
          });
      }
      const u = new SpeechSynthesisUtterance(text);
      // The object from the current list: one from an older list is read with the browser's default voice.
      const real = voice && synth.getVoices().find((v) => v.name === voice.name && v.voiceURI === voice.voiceURI);
      u.lang = real?.lang ?? 'vi-VN';
      if (real) u.voice = real;
      u.rate = rate;
      synth.speak(u);
    },
  };
}

async function speechifyKey(): Promise<string> {
  const got = await browser.storage.local.get(SPEECHIFY_ITEM);
  const key = (got[SPEECHIFY_ITEM] as { key?: unknown } | undefined)?.key;
  return typeof key === 'string' ? key : '';
}

void mountPopup(document.getElementById('app')!, {
  store: createStore(browser.storage.local),
  // The service worker is the only writer of episodes (lib/episode-write.ts).
  writeEpisode: (msg) => browser.runtime.sendMessage(msg),
  // The service worker is the only writer of the dubbing options too (lib/popup-write.ts).
  writeDub: (msg) => browser.runtime.sendMessage(msg),
  async activeTab() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    return tab?.id === undefined ? undefined : { id: tab.id, url: tab.url, title: tab.title };
  },
  sendJob: (req) => browser.runtime.sendMessage(req) as Promise<Reply<JobState>>,
  onJobState(cb) {
    const self = { id: browser.runtime.id, base: browser.runtime.getURL('/') };
    browser.runtime.onMessage.addListener((msg: unknown, sender) => {
      // Run state comes from the service worker only, never from a content script (lib/sender-policy.ts).
      if (isJobStateMsg(msg) && senderKind(sender, self) === 'extension') cb(msg.state);
    });
  },
  pickRegion,
  requestOrigin: (pattern) => browser.permissions.request({ origins: [pattern] }),
  async readDiag() {
    const keys = [SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY, TIMING_DIAG_KEY, OVERLAY_DIAG_KEY, DUB_DIAG_KEY];
    const items = await browser.storage.local.get(keys);
    const lines = keys.map((k) => items[k]).filter((v): v is string => typeof v === 'string' && !!v);
    return lines.length ? lines.join('\n') : undefined;
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  openBench: () => void browser.tabs.create({ url: browser.runtime.getURL('/bench.html') }),
  testKey,
  openWelcome: () => void browser.tabs.create({ url: browser.runtime.getURL(WELCOME_PATH) }),
  controlScans: createControlStore(browser.storage.local),
  cropImage: {
    async read() {
      const item = (await browser.storage.session.get(SCAN_CROP_KEY))[SCAN_CROP_KEY] as CropImage | undefined;
      return item?.dataUrl ? item : undefined;
    },
    // A plain download link: no `downloads` permission needed, and the file goes to the user's download folder.
    save(image) {
      const a = document.createElement('a');
      a.href = image.dataUrl;
      a.download = cropFileName(image);
      a.click();
    },
  },
  async shortcut(command) {
    const commands = await browser.commands.getAll();
    return commands.find((c) => c.name === command)?.shortcut || undefined;
  },
  shortcuts: () => browser.commands.getAll(),
  // Extensions may open chrome:// pages with tabs.create; no permission needed.
  openShortcuts: () => void browser.tabs.create({ url: SHORTCUTS_PAGE }),
  // Cloud OCR (lib/cloud-ocr.ts, experiment): a plain flag, read by the scan driver at the next scan, set only after the
  // translation model has read the check image through the service worker.
  cloudOcr: {
    async check() {
      const msg: CloudOcrMsg = { to: 'bg', type: 'cloud-ocr', image: await cloudCheckImage(), count: 1 };
      const reply = ((await browser.runtime.sendMessage(msg).catch((e: unknown) => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }))) ?? { ok: false, error: 'no reply' }) as CloudOcrReply;
      if (!reply.ok) return { ok: false, why: reply.error };
      const read = reply.texts[0] ?? '';
      return cloudCheckPassed(reply) ? { ok: true, read } : { ok: false, why: `"${read}"` };
    },
    get: async () => (await browser.storage.local.get(CLOUD_OCR_ITEM))[CLOUD_OCR_ITEM] === true,
    set: (on) =>
      on ? browser.storage.local.set({ [CLOUD_OCR_ITEM]: true }) : browser.storage.local.remove(CLOUD_OCR_ITEM),
  },
  setDub(tabId, patch) {
    const msg: DubSetMsg = { to: 'bg', type: 'dub-set', tabId, ...patch };
    return browser.runtime.sendMessage(msg) as Promise<DubSetReply>;
  },
  speech: popupSpeech(),
  speechifyKey: {
    get: speechifyKey,
    set: (key) =>
      key ? browser.storage.local.set({ [SPEECHIFY_ITEM]: { key } }) : browser.storage.local.remove(SPEECHIFY_ITEM),
  },
  captionStyle(tabId) {
    const msg: CaptionStyleModeMsg = { to: 'bg', type: 'caption-style-mode', tabId };
    return browser.runtime.sendMessage(msg) as Promise<CaptionStyleModeReply>;
  },
  // The service worker injects the overlay with the click's activeTab grant and sends it the saved (live) cues, never
  // the retranslation draft. No run starts, so no API call is made.
  async showSaved(tabId) {
    const msg: OverlayShowSavedMsg = { to: 'bg', type: 'overlay-show-saved', tabId };
    const reply = (await browser.runtime.sendMessage(msg)) as OverlayShowSavedReply | undefined;
    return reply?.result ?? 'unavailable';
  },
  // The service worker stores the offset in its episode queue and sends the overlay in the tab its cues again.
  async setOffset(tabId, change) {
    const msg: EpisodeOffsetMsg = { to: 'bg', type: 'episode-offset', tabId, ...change };
    const reply = (await browser.runtime.sendMessage(msg)) as EpisodeOffsetReply | undefined;
    return reply ?? { result: 'unavailable' };
  },
  // A tab next to the video's: the import page survives the file dialog, which may close this popup.
  openImport: (target) =>
    void browser.tabs.create({
      url: browser.runtime.getURL(IMPORT_PATH) + importQuery(target),
      openerTabId: target.tabId,
    }),
  // The popup asks for the permission (it needs the click); the service worker writes the list (lib/autoshow.ts).
  autoshow: createAutoshowClient({
    permissions: browser.permissions,
    storage: browser.storage.local,
    send: (msg) => browser.runtime.sendMessage(msg),
  }),
});
