// "Test key" in the popup settings (A-08): one small call to the chosen provider and model.
//
// The key goes only into that request. It is never returned, logged or put in an error, and the outcome is a code.

import { callLlm, PRESETS } from './llm';
import type { MessageKey } from './i18n';
import { classifyLlmError, toLlmProvider, type TranslateErrorCode } from './translate';
import type { Settings } from './types';

export type KeyTestOutcome = 'ok' | TranslateErrorCode;

/** The base URL `translateCues` would use for `settings`, so the test hits the same server as a real run. */
export function resolveBaseUrl(settings: Settings): string {
  const provider = toLlmProvider(settings.provider);
  const preset = PRESETS.find((p) => p.provider === provider && p.model === settings.model);
  return settings.baseUrl || preset?.baseUrl || PRESETS.find((p) => p.provider === provider)!.baseUrl;
}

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
  'bad-key': 'keyTestBadKey',
  quota: 'keyTestQuota',
  network: 'keyTestNetwork',
  server: 'keyTestServer',
  provider: 'keyTestProvider',
};

export function keyTestMessageKey(outcome: KeyTestOutcome): MessageKey {
  return OUTCOME_MESSAGES[outcome];
}
