import { browser } from 'wxt/browser';
import { createAutoshow } from '../../lib/autoshow';
import { t } from '../../lib/i18n';
import { isJobStateMsg, SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY } from '../../lib/job-protocol';
import { testKey } from '../../lib/key-test';
import type { Reply } from '../../lib/messages';
import { pickRegion } from '../../lib/region-picker';
import { createStore } from '../../lib/store';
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
    const items = await browser.storage.local.get([SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY]);
    const lines = [SCAN_DIAG_KEY, TRANSLATE_DIAG_KEY]
      .map((k) => items[k])
      .filter((v): v is string => typeof v === 'string' && !!v);
    return lines.length ? lines.join('\n') : undefined;
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  openBench: () => void browser.tabs.create({ url: browser.runtime.getURL('/bench.html') }),
  testKey,
  async shortcut() {
    const commands = await browser.commands.getAll();
    return commands.find((c) => c.name === 'pick-region')?.shortcut || undefined;
  },
  autoshow: createAutoshow({
    permissions: browser.permissions,
    scripting: browser.scripting,
    storage: browser.storage.local,
  }),
});
