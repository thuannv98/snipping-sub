// "Test key" in the popup settings (A-08): one small call to the chosen provider and model.
//
// The key goes only into that request. It is never returned, logged or put in an error, and the outcome is a code.

import { callLlm, LlmError, PRESETS } from './llm';
import type { MessageKey } from './i18n';
import { toLlmProvider, type TranslateErrorCode } from './translate';
import type { Settings } from './types';

export type KeyTestOutcome = 'ok' | TranslateErrorCode;

/** The base URL `translateCues` would use for `settings`, so the test hits the same server as a real run. */
export function resolveBaseUrl(settings: Settings): string {
  const provider = toLlmProvider(settings.provider);
  const preset = PRESETS.find((p) => p.provider === provider && p.model === settings.model);
  return settings.baseUrl || preset?.baseUrl || PRESETS.find((p) => p.provider === provider)!.baseUrl;
}

/**
 * Same mapping as `classify` in lib/translate.ts (not exported there): 401/403 and Gemini's 400 API_KEY_INVALID are
 * `bad-key`, 429 is `quota`, any other HTTP status is `provider`, anything that is not an HTTP answer is `network`.
 */
export function classifyKeyTestError(e: unknown): TranslateErrorCode {
  if (!(e instanceof LlmError)) return 'network';
  if (e.status === 401 || e.status === 403) return 'bad-key';
  if (e.status === 400 && /API_KEY_INVALID|API key not valid/i.test(e.message)) return 'bad-key';
  if (e.status === 429) return 'quota';
  return 'provider';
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
  provider: 'keyTestProvider',
};

export function keyTestMessageKey(outcome: KeyTestOutcome): MessageKey {
  return OUTCOME_MESSAGES[outcome];
}
