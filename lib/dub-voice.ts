import { clampBaseRate } from './dub';

// Which voice reads the dub (C-06), and at what base speed. Pure, shared by the popup (the voice list and the preview
// button) and the dubbing driver in the content script (the voice actually used).
//
//   - The user may choose a voice in the popup. The choice is stored by name (`DubOptions.voice`): voice objects do not
//     cross from the popup to the page, and Chrome replaces them whenever it reloads its list.
//   - With no choice: a voice with "Natural" or "Online" in its name (Edge's Microsoft HoaiMy and NamMinh Online
//     (Natural)), else the first Vietnamese voice in the browser's list. The user's choice always beats this.
//     Deliberate: such a voice is usually an online one, so the browser sends each translated line to its vendor
//     (Microsoft, Google). It is kept as the default because local Vietnamese voices are often missing or poor; the
//     popup labels every voice on-device or online (`voiceKind`) and PRIVACY.md says so, so the user can opt out.
//   - A chosen voice that is not in the list (another browser, a voice removed, Edge's online voices while offline)
//     gives the default instead, flagged `missing` so the caller can tell the user. The choice itself is kept: when the
//     voice comes back it is used again.
//   - The base speed is stored per voice name (`DubOptions.rates`), because 1.65 was picked for Linh and need not suit
//     another voice. A voice without its own entry reads at `DubOptions.rate`, which is the single base speed stored
//     before C-06: existing users keep the speed they set, for the voice they were using and as the fallback.

export interface DubVoice {
  name: string;
  lang: string;
  localService?: boolean;
  voiceURI?: string;
}

/** True for a Vietnamese voice ('vi', 'vi-VN', 'vi_VN'). */
export function isVietnamese(voice: DubVoice): boolean {
  return /^vi(?:[-_]|$)/i.test(voice.lang);
}

/** The browser's Vietnamese voices, in its order. */
export function vietnameseVoices(voices: readonly DubVoice[]): DubVoice[] {
  return voices.filter(isVietnamese);
}

/**
 * Where `voice` runs, from the browser's own `localService`: 'local' on this device, 'online' on its vendor's servers
 * (the line read is sent there), undefined when the browser does not say.
 */
export function voiceKind(voice: DubVoice): 'local' | 'online' | undefined {
  if (voice.localService === true) return 'local';
  if (voice.localService === false) return 'online';
  return undefined;
}

/** The voice used when the user has not chosen one: a Natural or Online voice, else the first Vietnamese one. */
export function defaultVoice(voices: readonly DubVoice[]): DubVoice | undefined {
  const vi = vietnameseVoices(voices);
  return vi.find((v) => /\b(?:natural|online)\b/i.test(v.name)) ?? vi[0];
}

/** True when `voice` is the one stored as the user's choice (by name, or by voiceURI should one be stored). */
export function isChosen(voice: DubVoice, choice: string): boolean {
  return voice.name === choice || (!!voice.voiceURI && voice.voiceURI === choice);
}

export interface VoicePick {
  /** The voice to read with; undefined when the list has no Vietnamese voice. */
  voice: DubVoice | undefined;
  /** The user chose a voice and it is not in the list: `voice` is the default instead. */
  missing: boolean;
}

/** The user's choice if the list has it, else the default. */
export function resolveVoice(voices: readonly DubVoice[], choice: string | undefined): VoicePick {
  if (choice) {
    const chosen = vietnameseVoices(voices).find((v) => isChosen(v, choice));
    if (chosen) return { voice: chosen, missing: false };
  }
  return { voice: defaultVoice(voices), missing: !!choice };
}

/** Base speed for the voice named `name`: its own if stored, else the fallback `rate`. Clamped. */
export function rateFor(opts: { rate: number; rates?: Readonly<Record<string, number>> }, name?: string): number {
  const own = name !== undefined && opts.rates ? opts.rates[name] : undefined;
  return clampBaseRate(typeof own === 'number' && Number.isFinite(own) ? own : opts.rate);
}

/** Keeps the finite numbers of a stored `rates` map, clamped; anything else is dropped. Undefined when empty. */
export function sanitizeRates(v: unknown): Record<string, number> | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, r] of Object.entries(v as Record<string, unknown>)) {
    if (k && typeof r === 'number' && Number.isFinite(r)) out[k] = clampBaseRate(r);
  }
  return Object.keys(out).length ? out : undefined;
}
