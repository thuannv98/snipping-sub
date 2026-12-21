// Welcome page (C-08): get a free Gemini key, paste and test it, then four lines on how to use the tool.
//
// The page loads nothing from outside the extension. Its only links out are plain links to Google's pages. The key
// is handled as in the popup: written to the store, never read back into the page, the field emptied after a save.

import { t, type MessageKey } from '../../lib/i18n';
import { keyTestMessageKey, type KeyTestOutcome } from '../../lib/key-test';
import { DEFAULT_MODEL, resolveBaseUrl, type Store } from '../../lib/store';
import type { Settings } from '../../lib/types';
import { AI_STUDIO_KEY_URL, GEMINI_PRICING_URL } from '../../lib/welcome';

export interface WelcomeDeps {
  store: Store;
  testKey(settings: Settings, apiKey: string | undefined): Promise<KeyTestOutcome>;
}

type Attrs = Record<string, string>;

/** Builds the welcome page inside `root`. Resolves once the key field shows whether a Gemini key is saved. */
export async function mountWelcome(root: HTMLElement, deps: WelcomeDeps): Promise<void> {
  const doc = root.ownerDocument;
  const { store } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...c: Array<Node | string>) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...c);
    return e;
  };
  const p = (key: MessageKey, ...subs: string[]) => el('p', {}, t(key, ...subs));
  const list = (tag: 'ol' | 'ul', keys: MessageKey[]) => el(tag, {}, ...keys.map((k) => el('li', {}, t(k))));
  const out = (href: string, label: string, cls?: string) =>
    el('a', { href, target: '_blank', rel: 'noopener noreferrer', ...(cls ? { class: cls } : {}) }, label);

  // ---------- Step 2: paste and test ----------

  const keyInput = el('input', {
    id: 'welcome-key',
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': t('settingsKey'),
  });
  const testBtn = el('button', { id: 'welcome-key-test' }, t('welcomeKeySaveTest'));
  const keyStatus = el('p', { id: 'welcome-key-status', class: 'status', 'aria-live': 'polite' });
  const otherProvider = el('p', { id: 'welcome-other-provider', class: 'note', hidden: '' }, t('welcomeOtherProvider'));

  root.replaceChildren(
    el('h1', {}, t('welcomeTitle')),
    p('welcomeIntro'),

    el(
      'section',
      { id: 'step-key' },
      el('h2', {}, t('welcomeStep1Title')),
      out(AI_STUDIO_KEY_URL, t('welcomeStep1Link'), 'go'),
      list('ol', ['welcomeStep1a', 'welcomeStep1b', 'welcomeStep1c', 'welcomeStep1d', 'welcomeStep1e']),
      el('p', { class: 'note' }, t('welcomeStep1Note')),
    ),

    el(
      'section',
      { id: 'step-test' },
      el('h2', {}, t('welcomeStep2Title')),
      p('welcomeStep2Text', t('welcomeKeySaveTest')),
      el('div', { class: 'row' }, keyInput, testBtn),
      keyStatus,
      otherProvider,
    ),

    el(
      'section',
      { id: 'step-use' },
      el('h2', {}, t('welcomeStep3Title')),
      el(
        'ol',
        {},
        el('li', {}, t('welcomeUse1')),
        el('li', {}, t('welcomeUse2')),
        el('li', {}, t('welcomeUse3', t('actionScanAndTranslate'))),
        el('li', {}, t('welcomeUse4')),
      ),
    ),

    el(
      'section',
      { id: 'data' },
      el('h2', {}, t('welcomeDataTitle')),
      list('ul', [
        'welcomeDataText',
        'welcomeDataCloudOcr',
        'welcomeDataVoice',
        'welcomeDataSpeechify',
        'welcomeDataModel',
        'welcomeDataKey',
        'welcomeDataFreeTier',
      ]),
      el('p', { class: 'note' }, out(GEMINI_PRICING_URL, t('welcomeDataLink'))),
      el('h2', {}, t('welcomeQuotaTitle')),
      p('welcomeQuota'),
      el('p', { class: 'note' }, t('welcomeReopen', t('welcomeOpen'))),
    ),
  );

  // ---------- Behaviour ----------

  /** The settings the test call uses: the user's own when they translate with Gemini, else the Gemini default. */
  async function geminiSettings(): Promise<Settings> {
    const s = await store.getSettings();
    otherProvider.hidden = s.provider === 'gemini';
    if (s.provider === 'gemini') return s;
    const { baseUrl: _drop, ...rest } = s;
    return { ...rest, provider: 'gemini', model: DEFAULT_MODEL };
  }

  // Every key read, write and test below uses the base URL the test call is sent to (rule 1), never the store's
  // default for Gemini, which may be a remembered custom server.
  async function renderKeyState(baseUrl: string): Promise<void> {
    // Only whether a key exists reaches the page, never the key.
    const has = (await store.getKey('gemini', baseUrl)) !== undefined;
    keyInput.placeholder = t(has ? 'keyPlaceholderSaved' : 'keyPlaceholderEmpty');
  }

  async function saveAndTest(): Promise<void> {
    const typed = keyInput.value;
    keyInput.value = '';
    testBtn.disabled = true;
    try {
      const settings = await geminiSettings();
      const baseUrl = resolveBaseUrl(settings);
      if (typed.trim()) {
        try {
          await store.putKey('gemini', typed, baseUrl);
        } catch {
          keyStatus.textContent = t('keySaveFailed');
          return;
        }
        await renderKeyState(baseUrl);
      }
      const state = await store.keyState('gemini', baseUrl);
      if (state.status === 'other-server') return void (keyStatus.textContent = t(keyTestMessageKey('other-server')));
      keyStatus.textContent = t('keyTesting');
      const outcome = await deps.testKey(settings, await store.getKey('gemini', baseUrl));
      keyStatus.textContent = t(outcome === 'ok' ? 'welcomeKeyOk' : keyTestMessageKey(outcome));
    } finally {
      testBtn.disabled = false;
    }
  }

  testBtn.addEventListener('click', () => void saveAndTest());
  keyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void saveAndTest();
  });

  await renderKeyState(resolveBaseUrl(await geminiSettings()));
}
