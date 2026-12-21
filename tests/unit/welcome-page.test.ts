// @vitest-environment happy-dom
// (Paths are relative to the repo root: happy-dom gives import.meta.url no file: scheme.)
// The welcome page (C-08) mounted in happy-dom. Without chrome.i18n, t() returns the message key, so assertions
// compare against keys; the Vietnamese text itself is checked from messages.json.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWelcome, type WelcomeDeps } from '../../entrypoints/welcome/app';
import type { KeyTestOutcome } from '../../lib/key-test';
import { createStore, DEFAULT_MODEL, MemoryStorage, resolveBaseUrl } from '../../lib/store';
import type { Settings } from '../../lib/types';
import { AI_STUDIO_KEY_URL, GEMINI_PRICING_URL } from '../../lib/welcome';

const SECRET = 'AIzaSy-welcome-secret-0123456789';
const messages = JSON.parse(readFileSync(resolve('public/_locales/vi/messages.json'), 'utf8')) as Record<
  string,
  { message: string }
>;

function harness(outcome: KeyTestOutcome = 'ok') {
  const storage = new MemoryStorage();
  const testKey = vi.fn(async (_s: Settings, _k: string | undefined) => outcome);
  const deps: WelcomeDeps = { store: createStore(storage), testKey };
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  return { storage, testKey, deps, root };
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

afterEach(() => document.body.replaceChildren());

describe('welcome page', () => {
  it('has the three steps, the data notes and the quota note', async () => {
    const h = harness();
    await mountWelcome(h.root, h.deps);
    const text = h.root.textContent ?? '';
    for (const key of [
      'welcomeStep1Title',
      'welcomeStep2Title',
      'welcomeStep3Title',
      'welcomeDataText',
      'welcomeDataVoice',
      'welcomeDataModel',
      'welcomeDataKey',
      'welcomeDataFreeTier',
      'welcomeQuota',
    ]) {
      expect(text).toContain(key);
    }
    expect(h.root.querySelectorAll('#step-use li')).toHaveLength(4);
  });

  it('loads nothing from outside: no src, no stylesheet, only plain links out to Google', async () => {
    const h = harness();
    await mountWelcome(h.root, h.deps);
    expect(h.root.querySelectorAll('[src], link, img, script, iframe, style, object, embed')).toHaveLength(0);
    const hrefs = [...h.root.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([AI_STUDIO_KEY_URL, GEMINI_PRICING_URL]);
    for (const a of h.root.querySelectorAll('a')) expect(a.getAttribute('rel')).toContain('noopener');

    // The page itself: only the local entry script, no remote URL, no CSS import or url().
    const html = readFileSync(resolve('entrypoints/welcome/index.html'), 'utf8');
    expect(html).not.toMatch(/https?:|\/\/[a-z]|@import|url\(/i);
    expect([...html.matchAll(/src="([^"]+)"/g)].map((m) => m[1])).toEqual(['./main.ts']);
  });

  it('saves the pasted key for Gemini, empties the field and tests it', async () => {
    const h = harness();
    await mountWelcome(h.root, h.deps);
    expect($<HTMLInputElement>('#welcome-key').placeholder).toBe('keyPlaceholderEmpty');
    $<HTMLInputElement>('#welcome-key').value = `  ${SECRET} `;
    $<HTMLButtonElement>('#welcome-key-test').click();
    await vi.waitFor(() => expect($('#welcome-key-status').textContent).toBe('welcomeKeyOk'));
    expect(await h.deps.store.getKey('gemini')).toBe(SECRET);
    expect($<HTMLInputElement>('#welcome-key').value).toBe('');
    expect($<HTMLInputElement>('#welcome-key').placeholder).toBe('keyPlaceholderSaved');
    expect(h.testKey).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gemini', model: DEFAULT_MODEL }),
      SECRET,
    );
    expect(h.root.innerHTML).not.toContain(SECRET);
  });

  it('shows the same outcome messages as the popup test', async () => {
    const h = harness('bad-key');
    await mountWelcome(h.root, h.deps);
    $<HTMLInputElement>('#welcome-key').value = SECRET;
    $<HTMLButtonElement>('#welcome-key-test').click();
    await vi.waitFor(() => expect($('#welcome-key-status').textContent).toBe('keyTestBadKey'));
  });

  it('tests with Gemini and says so when the settings use another provider', async () => {
    const h = harness();
    await h.deps.store.putSettings({ provider: 'anthropic', model: 'claude-haiku-5-5' });
    await h.deps.store.putKey('gemini', SECRET);
    await mountWelcome(h.root, h.deps);
    expect($('#welcome-other-provider').hidden).toBe(false);
    $<HTMLButtonElement>('#welcome-key-test').click();
    await vi.waitFor(() => expect(h.testKey).toHaveBeenCalled());
    expect(h.testKey.mock.calls[0]![0]).toMatchObject({ provider: 'gemini', model: DEFAULT_MODEL });
    // The user's own choice is left alone.
    expect((await h.deps.store.getSettings()).provider).toBe('anthropic');
  });

  it('binds and reads the key for the very server the test sends it to, not a remembered Gemini base URL', async () => {
    const h = harness();
    // Gemini once had a custom base URL; the user then moved to Anthropic, so it is only remembered.
    await h.deps.store.putSettings({
      provider: 'gemini',
      model: DEFAULT_MODEL,
      baseUrl: 'https://proxy.example/v1beta',
    });
    await h.deps.store.switchProvider('anthropic');
    await mountWelcome(h.root, h.deps);
    $<HTMLInputElement>('#welcome-key').value = SECRET;
    $<HTMLButtonElement>('#welcome-key-test').click();
    await vi.waitFor(() => expect(h.testKey).toHaveBeenCalled());
    const [settings, key] = h.testKey.mock.calls[0]!;
    expect(key).toBe(SECRET);
    expect(await h.deps.store.getKey('gemini', resolveBaseUrl(settings))).toBe(SECRET);
  });

  it('never tests a Gemini key that was saved for another server', async () => {
    const h = harness();
    await h.deps.store.putSettings({
      provider: 'gemini',
      model: DEFAULT_MODEL,
      baseUrl: 'https://proxy.example/v1beta',
    });
    await h.deps.store.putKey('gemini', SECRET);
    await h.deps.store.switchProvider('anthropic');
    await mountWelcome(h.root, h.deps);
    $<HTMLButtonElement>('#welcome-key-test').click();
    await vi.waitFor(() => expect($('#welcome-key-status').textContent).toBe('keyOtherServer'));
    expect(h.testKey).not.toHaveBeenCalled();
  });
});

describe('welcome page text (messages.json)', () => {
  const welcome = Object.entries(messages).filter(([k]) => k.startsWith('welcome'));

  it('has every string it uses', () => {
    const source = readFileSync(resolve('entrypoints/welcome/app.ts'), 'utf8');
    const used = [...source.matchAll(/'(welcome[A-Za-z0-9]+)'/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(20);
    for (const key of used) expect(messages[key]?.message, key).toBeTruthy();
  });

  it('gives no number for the free quota and no em dash anywhere', () => {
    for (const key of ['welcomeQuotaTitle', 'welcomeQuota', 'welcomeDataFreeTier']) {
      expect(messages[key]!.message).not.toMatch(/\d/);
    }
    for (const [key, { message }] of welcome) expect(message, key).not.toContain('—');
  });

  it('says what leaves the machine the way PRIVACY.md does', () => {
    const data = ['welcomeDataText', 'welcomeDataVoice', 'welcomeDataModel'].map((k) => messages[k]!.message).join(' ');
    // Not "the only thing": online voices and the model download go over the network too.
    expect(data).not.toMatch(/duy nhất/i);
    expect(messages.welcomeDataText!.message).toContain('nhà cung cấp dịch bạn chọn');
    expect(messages.welcomeDataText!.message).toContain('không gửi hình ảnh video');
    expect(messages.welcomeDataText!.message).toContain('địa chỉ trang');
    expect(messages.welcomeDataVoice!.message).toMatch(/Microsoft hoặc Google/);
    expect(messages.welcomeDataModel!.message).toContain('Hugging Face');
    expect(messages.welcomeDataKey!.message).not.toContain('gọi Google');
  });

  it('uses the real label of the main popup button', () => {
    expect(messages.actionScanAndTranslate!.message).toBe('Quét và dịch');
    expect(messages.welcomeUse3!.message).toContain('$1');
  });
});
