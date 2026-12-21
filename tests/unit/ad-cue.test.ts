import { describe, expect, it } from 'vitest';
import { AD_CUE_TEXT, isAdCue, isAdReply } from '../../lib/ad-cue';
import { BATCH_SYSTEM } from '../../lib/llm';

describe('ad note', () => {
  it("recognises the model's ad answer in its usual spellings", () => {
    for (const r of ['[QC]', '[qc]', ' [ QC ] ', '[Quảng cáo]', '[quang cao]', '[Ad]', '[ads]'])
      expect(isAdReply(r)).toBe(true);
  });

  it('does not take dialogue or the dash for an ad', () => {
    for (const r of ['-', 'QC', 'Quảng cáo này hay quá', '[QC] mua ngay', '']) expect(isAdReply(r)).toBe(false);
  });

  it('knows the stored note', () => {
    expect(isAdCue(AD_CUE_TEXT)).toBe(true);
    expect(isAdCue(' [Quảng cáo] ')).toBe(true);
    expect(isAdCue('Quảng cáo')).toBe(false);
    expect(isAdCue(undefined)).toBe(false);
  });

  it('is asked for in the translation prompt', () => {
    expect(BATCH_SYSTEM).toContain('"number. [QC]"');
  });
});
