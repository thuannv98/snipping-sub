import { browser } from 'wxt/browser';
import { createAutoshow } from '../../lib/autoshow';
import { t } from '../../lib/i18n';
import { createControlStore } from '../../lib/control-scan';
import { isJobStateMsg, SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import {
  DUB_DIAG_KEY,
  type CaptionStyleModeMsg,
  type CaptionStyleModeReply,
  type DubSetMsg,
  type DubSetReply,
} from '../../lib/overlay-protocol';
import { pickRegion } from '../../lib/region-picker';
import { createStore } from '../../lib/store';
import { TIMING_DIAG_KEY } from '../../lib/timing';
import type { JobState } from '../../lib/types';
import { mountPopup } from './app';

document.title = t('popupTitle');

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
    const keys = [SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY, TIMING_DIAG_KEY, DUB_DIAG_KEY];
    const items = await browser.storage.local.get(keys);
    const lines = keys.map((k) => items[k]).filter((v): v is string => typeof v === 'string' && !!v);
    return lines.length ? lines.join('\n') : undefined;
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  openBench: () => void browser.tabs.create({ url: browser.runtime.getURL('/bench.html') }),
  testKey,
  controlScans: createControlStore(browser.storage.local),
  async shortcut(command) {
    const commands = await browser.commands.getAll();
    return commands.find((c) => c.name === command)?.shortcut || undefined;
  },
  setDub(tabId, patch) {
    const msg: DubSetMsg = { to: 'bg', type: 'dub-set', tabId, ...patch };
    return browser.runtime.sendMessage(msg) as Promise<DubSetReply>;
  },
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
