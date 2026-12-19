import { browser } from 'wxt/browser';
import { t } from '../../lib/i18n';
import { testKey } from '../../lib/key-test';
import { createStore } from '../../lib/store';
import { mountWelcome } from './app';

document.title = t('welcomeTitle');

void mountWelcome(document.getElementById('app')!, {
  store: createStore(browser.storage.local),
  testKey,
});
