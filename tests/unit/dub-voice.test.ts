import { describe, expect, it } from 'vitest';
import { DEFAULT_BASE_RATE, MAX_BASE_RATE } from '../../lib/dub';
import {
  defaultVoice,
  isVietnamese,
  rateFor,
  resolveVoice,
  sanitizeRates,
  vietnameseVoices,
  voiceKind,
  type DubVoice,
} from '../../lib/dub-voice';

// Voice lists as the browsers report them (names from Edge on Windows, Chrome on a Mac and Windows).
const SAMANTHA: DubVoice = { name: 'Samantha', lang: 'en-US', localService: true, voiceURI: 'Samantha' };
const LINH: DubVoice = { name: 'Linh', lang: 'vi-VN', localService: true, voiceURI: 'Linh' };
const AN: DubVoice = { name: 'Microsoft An - Vietnamese (Vietnam)', lang: 'vi-VN', localService: true };
const HOAIMY: DubVoice = {
  name: 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)',
  lang: 'vi-VN',
  localService: false,
};
const NAMMINH: DubVoice = {
  name: 'Microsoft NamMinh Online (Natural) - Vietnamese (Vietnam)',
  lang: 'vi-VN',
  localService: false,
};
const ARIA: DubVoice = { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' };

describe('voiceKind', () => {
  it('on-device or online from localService, unknown when the browser does not say', () => {
    expect(voiceKind(LINH)).toBe('local');
    expect(voiceKind(HOAIMY)).toBe('online');
    expect(voiceKind(ARIA)).toBeUndefined();
  });

  it('the default may be an online voice: quality first, labelled honestly in the popup', () => {
    expect(voiceKind(defaultVoice([AN, HOAIMY])!)).toBe('online');
  });
});

describe('default voice (C-06)', () => {
  it('a Natural or Online Vietnamese voice when there is one', () => {
    expect(defaultVoice([SAMANTHA, ARIA, AN, HOAIMY, NAMMINH])).toBe(HOAIMY);
    expect(defaultVoice([AN, { name: 'Some Voice Online', lang: 'vi-VN' }])!.name).toBe('Some Voice Online');
    expect(defaultVoice([AN, { name: 'Google tiếng Việt (Natural)', lang: 'vi_VN' }])!.name).toBe(
      'Google tiếng Việt (Natural)',
    );
  });

  it('else the first Vietnamese voice, in the browser order (not Linh first any more)', () => {
    expect(defaultVoice([SAMANTHA, ARIA, LINH])).toBe(LINH);
    expect(defaultVoice([SAMANTHA, AN, LINH])).toBe(AN);
    // An English Natural voice does not count.
    expect(defaultVoice([ARIA, AN])).toBe(AN);
  });

  it('none without a Vietnamese voice', () => {
    expect(defaultVoice([])).toBeUndefined();
    expect(defaultVoice([SAMANTHA, ARIA])).toBeUndefined();
    expect(defaultVoice([{ name: 'x', lang: 'vie' }])).toBeUndefined();
  });

  it('knows Vietnamese by its language tag', () => {
    expect(['vi', 'vi-VN', 'vi_VN', 'VI-vn'].map((lang) => isVietnamese({ name: 'x', lang }))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(vietnameseVoices([SAMANTHA, AN, ARIA, HOAIMY])).toEqual([AN, HOAIMY]);
  });
});

describe('resolveVoice (C-06)', () => {
  const edge = [SAMANTHA, AN, HOAIMY, NAMMINH];

  it("the user's choice beats the default", () => {
    expect(resolveVoice(edge, NAMMINH.name)).toEqual({ voice: NAMMINH, missing: false });
    expect(resolveVoice(edge, AN.name)).toEqual({ voice: AN, missing: false });
    expect(resolveVoice([LINH], 'Linh')).toEqual({ voice: LINH, missing: false });
  });

  it('no choice gives the default, not flagged', () => {
    expect(resolveVoice(edge, undefined)).toEqual({ voice: HOAIMY, missing: false });
    expect(resolveVoice(edge, '')).toEqual({ voice: HOAIMY, missing: false });
  });

  it('a chosen voice that is gone gives the default, flagged missing', () => {
    // Chosen on Edge, then used on Chrome on a Mac.
    expect(resolveVoice([SAMANTHA, LINH], HOAIMY.name)).toEqual({ voice: LINH, missing: true });
    expect(resolveVoice([SAMANTHA], HOAIMY.name)).toEqual({ voice: undefined, missing: true });
    // Only Vietnamese voices can be chosen.
    expect(resolveVoice([SAMANTHA, LINH], 'Samantha')).toEqual({ voice: LINH, missing: true });
  });

  it('matches a stored voiceURI too', () => {
    const v: DubVoice = { name: 'Linh (Enhanced)', lang: 'vi-VN', voiceURI: 'com.apple.voice.enhanced.vi-VN.Linh' };
    expect(resolveVoice([LINH, v], 'com.apple.voice.enhanced.vi-VN.Linh').voice).toBe(v);
  });
});

describe('rate per voice (C-06)', () => {
  it("a voice's own speed, else the fallback (the single speed stored before C-06)", () => {
    const opts = { rate: 1.4, rates: { [HOAIMY.name]: 1.2 } };
    expect(rateFor(opts, HOAIMY.name)).toBe(1.2);
    expect(rateFor(opts, 'Linh')).toBe(1.4);
    expect(rateFor(opts, undefined)).toBe(1.4);
    expect(rateFor({ rate: 1.65 }, 'Linh')).toBe(DEFAULT_BASE_RATE);
  });

  it('clamps and drops bad stored values', () => {
    expect(rateFor({ rate: 9, rates: { a: Number.NaN } }, 'a')).toBe(MAX_BASE_RATE);
    expect(sanitizeRates({ a: 1.3, b: 7, c: 'fast', '': 1 })).toEqual({ a: 1.3, b: MAX_BASE_RATE });
    expect(sanitizeRates({ c: 'fast' })).toBeUndefined();
    expect(sanitizeRates([1, 2])).toBeUndefined();
    expect(sanitizeRates(null)).toBeUndefined();
  });
});
