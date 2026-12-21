// Dubbing option writes asked by the popup, applied by the service worker.
//
// `dub.v1` is written by the worker (turning dubbing on or off, from the popup or the shortcut; the note that the
// overlay told the user their voice is missing) and was written by the popup too (voice, speed, volume reduction).
// Each write reads the item, changes it and writes it back, so a popup write landing between a worker write's read and
// its write was lost, or wiped the worker's. The worker is now the only writer: the popup sends one of these messages,
// and the worker applies it through its store, whose dub writes run one after another (`putDubOptions`, `putDubRate`).
// The auto-show list follows the same rule (lib/autoshow.ts, `autoshow-grant` and `autoshow-revoke`).
//
//   popup -> SW   chrome.runtime.sendMessage(DubWriteMsg)   reply: DubWriteReply
//
// No `chrome` here, so it is unit-tested with fakes.

import type { DubOptions } from './overlay-protocol';
import type { Store } from './store';

/** One dubbing change, as the popup describes it. */
export type DubWrite =
  | {
      /** The popup's dubbing settings. Fields left out are kept. */
      type: 'dub-options';
      /** Video volume while a line is read, 0..1. */
      duck?: number;
      /** The chosen voice's name, or null for the default voice. Choosing (again) clears the missing voice note. */
      voice?: string | null;
    }
  | {
      /** Base speed of the voice named `voice`, or the fallback speed without one (C-06). */
      type: 'dub-rate';
      rate: number;
      voice?: string;
    };

export type DubWriteMsg = { to: 'bg' } & DubWrite;

/** `dub`: the options as stored after the write. */
export type DubWriteReply = { ok: true; dub: DubOptions } | { ok: false };

export function isDubWriteMsg(m: unknown): m is DubWriteMsg {
  const o = m as { to?: unknown; type?: unknown } | null;
  return o?.to === 'bg' && (o.type === 'dub-options' || o.type === 'dub-rate');
}

/** Applies one popup write in the worker's dub queue. Never throws. */
export async function applyDubWrite(
  store: Pick<Store, 'putDubOptions' | 'putDubRate'>,
  msg: DubWriteMsg,
): Promise<DubWriteReply> {
  try {
    if (msg.type === 'dub-rate') {
      if (!Number.isFinite(msg.rate)) return { ok: false };
      if (msg.voice !== undefined && (typeof msg.voice !== 'string' || !msg.voice)) return { ok: false };
      return { ok: true, dub: await store.putDubRate(msg.rate, msg.voice) };
    }
    const patch: Partial<DubOptions> = {};
    if (msg.duck !== undefined) {
      if (!Number.isFinite(msg.duck)) return { ok: false };
      patch.duck = Math.min(1, Math.max(0, msg.duck));
    }
    if (msg.voice !== undefined) {
      if (msg.voice !== null && typeof msg.voice !== 'string') return { ok: false };
      patch.voice = msg.voice || undefined;
      patch.voiceMissingTold = undefined;
    }
    return { ok: true, dub: await store.putDubOptions(patch) };
  } catch {
    return { ok: false };
  }
}
