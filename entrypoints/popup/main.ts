import { browser } from 'wxt/browser';
import { createAutoshow } from '../../lib/autoshow';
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
} from '../../lib/overlay-protocol';
import { pickRegion } from '../../lib/region-picker';
import { cropFileName, SCAN_CROP_KEY, type CropImage } from '../../lib/scan-diag';
import { createStore } from '../../lib/store';
import { TIMING_DIAG_KEY } from '../../lib/timing';
import { WELCOME_PATH } from '../../lib/welcome';
import type { JobState } from '../../lib/types';
import { mountPopup, type PopupSpeech } from './app';

document.title = t('popupTitle');

/** The popup's speechSynthesis (C-06): the voice list and the preview button. No permission needed. */
function popupSpeech(): PopupSpeech | undefined {
  const synth = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  if (!synth) return undefined;
  return {
    getVoices: () => synth.getVoices(),
    onVoicesChanged: (cb) => synth.addEventListener('voiceschanged', cb),
    speak(text, voice, rate) {
      synth.cancel();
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

void mountPopup(document.getElementById('app')!, {
  store: createStore(browser.storage.local),
  async activeTab() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    return tab?.id === undefined ? undefined : { id: tab.id, url: tab.url };
  },
  sendJob: (req) => browser.runtime.sendMessage(req) as Promise<Reply<JobState>>,
  onJobState(cb) {
    browser.runtime.onMessage.addListener((msg: unknown) => {
      if (isJobStateMsg(msg)) cb(msg.state);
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
  setDub(tabId, patch) {
    const msg: DubSetMsg = { to: 'bg', type: 'dub-set', tabId, ...patch };
    return browser.runtime.sendMessage(msg) as Promise<DubSetReply>;
  },
  speech: popupSpeech(),
  captionStyle(tabId) {
    const msg: CaptionStyleModeMsg = { to: 'bg', type: 'caption-style-mode', tabId };
    return browser.runtime.sendMessage(msg) as Promise<CaptionStyleModeReply>;
  },
  autoshow: createAutoshow({
    permissions: browser.permissions,
    scripting: browser.scripting,
    storage: browser.storage.local,
  }),
});
