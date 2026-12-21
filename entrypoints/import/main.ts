import { browser } from 'wxt/browser';
import { t } from '../../lib/i18n';
import type { JobRequest } from '../../lib/job-protocol';
import type { Reply } from '../../lib/messages';
import { createStore } from '../../lib/store';
import type { JobState } from '../../lib/types';
import { mountImport } from './app';

document.title = t('importPageTitle');

mountImport(document.getElementById('app')!, {
  store: createStore(browser.storage.local),
  writeEpisode: (msg) => browser.runtime.sendMessage(msg),
  search: location.search,
  async busy() {
    const req: JobRequest = { to: 'bg', type: 'job-get' };
    const reply = (await browser.runtime.sendMessage(req)) as Reply<JobState> | undefined;
    const phase = reply?.ok ? reply.data.phase : undefined;
    return phase === 'scanning' || phase === 'translating';
  },
  // Switching to a tab needs no permission.
  focusTab: (tabId) => void browser.tabs.update(tabId, { active: true }).catch(() => {}),
});
