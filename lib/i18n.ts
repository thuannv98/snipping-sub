import { browser } from 'wxt/browser';

/**
 * User-facing text. Strings live in `public/_locales/vi/messages.json` (Chrome i18n, `default_locale: 'vi'`); code
 * refers to them by English camelCase keys. WXT generates the key union from that file (`wxt prepare`, run by
 * `npm install` and every build), so a misspelt key fails the typecheck.
 *
 * To add a string: add an entry to `messages.json` (`message`, plus a `description` for translators), run
 * `npx wxt prepare` (or any build), then call `t('yourKey')`. Placeholders: `$1`..`$9` in the message, filled from
 * `subs` in order.
 */
export type MessageKey = Parameters<typeof browser.i18n.getMessage>[0];

/**
 * The message for `key` in the browser's locale (falling back to Vietnamese). Returns `key` itself where
 * `chrome.i18n` is missing (unit tests, a mock page in e2e) or the key is unknown, so callers always get a string.
 */
export function t(key: MessageKey, ...subs: string[]): string {
  const i18n = (browser as typeof browser | undefined)?.i18n;
  if (typeof i18n?.getMessage !== 'function') return key;
  return i18n.getMessage(key, subs.length ? subs : undefined) || key;
}
