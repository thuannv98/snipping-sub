// Welcome page (C-08): opened once on first install, and again on demand from the popup.

import type { StorageArea } from './store';

/** Served path of entrypoints/welcome/index.html. */
export const WELCOME_PATH = '/welcome.html' as const;

/** Google AI Studio's API key page, linked from the "Get API key" button of aistudio.google.com/docs/api-key. */
export const AI_STUDIO_KEY_URL = 'https://aistudio.google.com/apikey';

/** Google's pricing page, which says how free and paid tier data is used (docs/SPEC.md, B-10). */
export const GEMINI_PRICING_URL = 'https://aistudio.google.com/docs/pricing';

/** storage.local item set once the welcome page has been opened after install. */
export const WELCOME_SHOWN_KEY = 'welcome.shown';

export interface WelcomeDeps {
  storage: Pick<StorageArea, 'get' | 'set'>;
  /** Opens the welcome page (WELCOME_PATH) in a new tab. */
  open(): Promise<unknown>;
}

/**
 * `runtime.onInstalled` handler: opens the welcome page on a first install only. An update, a browser update or a
 * shared module update never opens it. The stored flag keeps it to one tab if an install event is ever delivered again.
 * Resolves true when it opened the page.
 */
export async function welcomeOnInstalled(details: { reason: string }, deps: WelcomeDeps): Promise<boolean> {
  if (details.reason !== 'install') return false;
  if ((await deps.storage.get(WELCOME_SHOWN_KEY))[WELCOME_SHOWN_KEY] === true) return false;
  // Set before opening, so a failed or repeated open never leads to a second tab later.
  await deps.storage.set({ [WELCOME_SHOWN_KEY]: true });
  await deps.open();
  return true;
}
