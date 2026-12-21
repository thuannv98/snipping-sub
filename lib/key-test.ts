// "Test key" in the popup settings (A-08): one small call to the chosen provider and model.
//
// The key goes only into that request. It is never returned, logged or put in an error, and the outcome is a code.

import { callLlm } from './llm';
import type { MessageKey } from './i18n';
import { resolveBaseUrl } from './store';
import { classifyLlmError, toLlmProvider, type TranslateErrorCode } from './translate';
import type { Settings } from './types';

/** `other-server`: the saved key was entered for another server than the one the settings point at (rule 1). */
export type KeyTestOutcome = 'ok' | TranslateErrorCode | 'other-server';

/** The base URL `translateCues` would use for `settings`, so the test hits the same server as a real run. */
export { resolveBaseUrl };

/** The error code for a failed key test: the same mapping a translation run uses (`classifyLlmError`). */
export function classifyKeyTestError(e: unknown): TranslateErrorCode {
  return classifyLlmError(e).code;
}

/** One minimal call with `apiKey`. Resolves with an outcome code, never rejects. */
export async function testKey(settings: Settings, apiKey: string | undefined): Promise<KeyTestOutcome> {
  const key = apiKey?.trim();
  if (!key) return 'no-key';
  try {
    await callLlm({
      provider: toLlmProvider(settings.provider),
      baseUrl: resolveBaseUrl(settings),
      model: settings.model,
      apiKey: key,
      system: 'Reply with the single word OK.',
      user: 'OK',
      maxTokens: 16,
    });
    return 'ok';
  } catch (e) {
    return classifyKeyTestError(e);
  }
}

const OUTCOME_MESSAGES: Record<KeyTestOutcome, MessageKey> = {
  ok: 'keyTestOk',
  'no-key': 'keyTestNoKey',
  'other-server': 'keyOtherServer',
  'bad-key': 'keyTestBadKey',
  quota: 'keyTestQuota',
  network: 'keyTestNetwork',
  server: 'keyTestServer',
  provider: 'keyTestProvider',
};

export function keyTestMessageKey(outcome: KeyTestOutcome): MessageKey {
  return OUTCOME_MESSAGES[outcome];
}
