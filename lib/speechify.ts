import type { DubSynth, DubUtterance } from './dub-driver';
import type { DubVoice } from './dub-voice';

// EXPERIMENT (exp/speechify-dub): Speechify voices for dubbing, as a toy to try by ear. Not hardened, not documented
// in PRIVACY.md yet; see docs/ISSUES-M3.md before merging anything from here.
//
// The dub driver only talks to a `DubSynth` (speak, cancel, getVoices). `createSpeechifySynth` wraps the browser's
// speechSynthesis: its voice list gains a few Speechify voices (voiceURI `speechify:<id>`, lang vi-VN, online), and an
// utterance with one of those voices is fetched from Speechify (through the service worker, which holds the key) and
// played as audio; anything else goes to the browser as before. So the scheduler, ducking and calibration stay as
// they are. Lines are fetched ahead of the playhead (`prefetch`) because a call takes 0.6 to 2 s.

/** chrome.storage.local item with the user's Speechify key: `{ key: string }`. Written by the popup. */
export const SPEECHIFY_ITEM = 'speechify.v1';
export const SPEECHIFY_API = 'https://api.speechify.ai';
export const SPEECHIFY_MODEL = 'simba-3.5';

/** Vietnamese staff picks from the Speechify docs (21/12/2026). Thanh Diệp first: the one the user liked. */
export const SPEECHIFY_VOICES: readonly { id: string; label: string }[] = [
  { id: 'thanh-diep', label: 'Thanh Diệp' },
  { id: 'lam', label: 'Khánh' },
  { id: 'ngon', label: 'Dung' },
  { id: 'an-nhien', label: 'An Nhiên' },
];

const URI_PREFIX = 'speechify:';

export const speechifyVoices = (): DubVoice[] =>
  SPEECHIFY_VOICES.map((v) => ({
    name: `Speechify ${v.label}`,
    lang: 'vi-VN',
    localService: false,
    voiceURI: URI_PREFIX + v.id,
  }));

/** The Speechify voice id of `voice`, or undefined for a browser voice. */
export function speechifyVoiceId(voice: DubVoice | null | undefined): string | undefined {
  const uri = voice?.voiceURI;
  return uri?.startsWith(URI_PREFIX) ? uri.slice(URI_PREFIX.length) : undefined;
}

export function isSpeechifyName(name: string | undefined): boolean {
  return !!name && speechifyVoices().some((v) => v.name === name);
}

export interface SpeechifyTtsMsg {
  to: 'bg';
  type: 'speechify-tts';
  text: string;
  voice: string;
}

export type SpeechifyTtsReply = { ok: true; data: string; mime: string } | { ok: false; error: string };

export function isSpeechifyTtsMsg(m: unknown): m is SpeechifyTtsMsg {
  const x = m as Partial<SpeechifyTtsMsg> | null;
  return (
    !!x &&
    x.to === 'bg' &&
    x.type === 'speechify-tts' &&
    typeof x.text === 'string' &&
    x.text.length > 0 &&
    x.text.length <= 2000 &&
    typeof x.voice === 'string' &&
    SPEECHIFY_VOICES.some((v) => v.id === x.voice)
  );
}

/** One call to Speechify: base64 MP3 of `text` read by `voice`. Runs where the key is (service worker, popup). */
export async function fetchSpeechify(
  key: string,
  text: string,
  voice: string,
  fetchFn: typeof fetch = fetch,
): Promise<SpeechifyTtsReply> {
  if (!key) return { ok: false, error: 'no-key' };
  let res: Response;
  try {
    res = await fetchFn(`${SPEECHIFY_API}/v1/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: text,
        voice_id: voice,
        model: SPEECHIFY_MODEL,
        language: 'vi-VN',
        output_format: 'mp3_24000_128',
      }),
      redirect: 'error',
    });
  } catch (e) {
    return { ok: false, error: `network: ${(e as Error).message}` };
  }
  const raw = await res.text();
  if (!res.ok) {
    let detail = raw.slice(0, 200);
    try {
      const err = (JSON.parse(raw) as { error?: { code?: string; message?: string } }).error;
      if (err) detail = `${err.code}: ${err.message}`;
    } catch {
      // not JSON
    }
    return { ok: false, error: `HTTP ${res.status} ${detail}` };
  }
  try {
    const json = JSON.parse(raw) as { audio_data?: string };
    if (!json.audio_data) return { ok: false, error: 'no audio_data' };
    return { ok: true, data: json.audio_data, mime: 'audio/mpeg' };
  } catch {
    return { ok: false, error: 'bad JSON' };
  }
}

export function base64ToBlob(data: string, mime: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Plays one clip at `rate`; resolves when it ends, rejects on failure (error name `NotAllowedError` when blocked). */
export interface ClipPlayer {
  play(blob: Blob, rate: number): Promise<void>;
  stop(): void;
}

/**
 * An <audio> element (keeps the pitch at other speeds). If the page's CSP refuses blob: media, falls back to Web
 * Audio, which no CSP blocks but which raises the pitch with the speed.
 */
export function createClipPlayer(): ClipPlayer {
  let audio: HTMLAudioElement | null = null;
  let url = '';
  let ctx: AudioContext | null = null;
  let node: AudioBufferSourceNode | null = null;
  let useWebAudio = false;
  let finish: (() => void) | null = null;

  function cleanup(): void {
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
      audio = null;
    }
    if (url) URL.revokeObjectURL(url);
    url = '';
    if (node) {
      node.onended = null;
      try {
        node.stop();
      } catch {
        // not started
      }
      node = null;
    }
  }

  async function playWebAudio(blob: Blob, rate: number): Promise<void> {
    ctx ??= new AudioContext();
    // resume() waits for a user gesture without failing: give up after 2 s rather than hang the dub.
    if (ctx.state === 'suspended') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 2000))]);
    if (ctx.state !== 'running') throw Object.assign(new Error('AudioContext suspended'), { name: 'NotAllowedError' });
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    return new Promise((resolve) => {
      const n = ctx!.createBufferSource();
      n.buffer = buf;
      n.playbackRate.value = rate;
      n.connect(ctx!.destination);
      n.onended = () => resolve();
      finish = resolve;
      node = n;
      n.start();
    });
  }

  function playElement(blob: Blob, rate: number): Promise<void> {
    return new Promise((resolve, reject) => {
      url = URL.createObjectURL(blob);
      const a = new Audio();
      audio = a;
      a.preservesPitch = true;
      a.onended = () => resolve();
      a.onerror = () => reject(Object.assign(new Error('media error'), { name: 'MediaError' }));
      finish = resolve;
      a.src = url;
      a.playbackRate = rate;
      a.play().catch(reject);
    });
  }

  return {
    async play(blob, rate) {
      cleanup();
      if (!useWebAudio) {
        try {
          await playElement(blob, rate);
          return;
        } catch (e) {
          if ((e as Error).name === 'NotAllowedError' || (e as Error).name === 'AbortError') throw e;
          // CSP or codec trouble on this page: Web Audio from now on.
          console.warn('speechify: <audio> failed, using Web Audio on this page', e);
          useWebAudio = true;
          cleanup();
        }
      }
      await playWebAudio(blob, rate);
    },
    stop() {
      const f = finish;
      finish = null;
      cleanup();
      // Settle the stopped clip's promise; the synth ignores it (its token moved on).
      f?.();
    },
  };
}

export interface SpeechifySynthDeps {
  /** The browser's speechSynthesis, if any. */
  base: DubSynth | undefined;
  /**
   * A real utterance for the browser (`new SpeechSynthesisUtterance`). The driver works on plain objects: a real
   * utterance refuses a Speechify voice in its `voice` field (TypeError), so it is only made for browser voices.
   */
  browserUtterance?(text: string): DubUtterance;
  /** Fetches one line (through the service worker in the content script). */
  fetchAudio(text: string, voice: string): Promise<SpeechifyTtsReply>;
  player: ClipPlayer;
  log?(line: string): void;
  /** A line could not be read with Speechify: why, `not-allowed` when the browser blocked the sound. */
  onError?(reason: string): void;
}

export interface SpeechifySynth extends DubSynth {
  /** Start fetching these lines for `voice` if they are not cached yet. */
  prefetch(texts: readonly string[], voice: string): void;
}

const CACHE_MAX = 300;

export function createSpeechifySynth(deps: SpeechifySynthDeps): SpeechifySynth {
  const { base, player } = deps;
  const cache = new Map<string, Promise<Blob>>();
  /** Bumped by cancel and every speak: a fetch that resolves for an older one is not played. */
  let token = 0;
  let current: DubUtterance | null = null;

  function get(text: string, voice: string): Promise<Blob> {
    const k = `${voice}\n${text}`;
    let p = cache.get(k);
    if (!p) {
      const started = performance.now();
      p = deps.fetchAudio(text, voice).then((r) => {
        if (!r.ok) throw new Error(r.error);
        deps.log?.(`speechify: fetched in ${Math.round(performance.now() - started)} ms: ${text.slice(0, 40)}`);
        return base64ToBlob(r.data, r.mime);
      });
      // A failed fetch is not kept: the next try may work (key added, network back).
      p.catch(() => cache.delete(k));
      cache.set(k, p);
      while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    }
    return p;
  }

  function stopOwn(): void {
    token++;
    const u = current;
    current = null;
    player.stop();
    // Like speechSynthesis.cancel(): the utterance that was stopped reports an error.
    if (u) queueMicrotask(() => u.onerror?.({ error: 'interrupted' }));
  }

  return {
    getVoices() {
      return [...(base?.getVoices() ?? []), ...speechifyVoices()];
    },
    addEventListener(type, fn) {
      base?.addEventListener(type, fn);
    },
    removeEventListener(type, fn) {
      base?.removeEventListener(type, fn);
    },
    cancel() {
      stopOwn();
      base?.cancel();
    },
    speak(u) {
      const voice = speechifyVoiceId(u.voice);
      if (!voice) {
        if (current) stopOwn();
        if (!deps.browserUtterance) return void base?.speak(u);
        const real = deps.browserUtterance(u.text);
        real.lang = u.lang;
        real.rate = u.rate;
        real.voice = u.voice;
        real.onstart = (e) => u.onstart?.(e);
        real.onend = (e) => u.onend?.(e);
        real.onerror = (e) => u.onerror?.(e);
        base?.speak(real);
        return;
      }
      if (current) stopOwn();
      const mine = ++token;
      current = u;
      const waitStart = performance.now();
      get(u.text, voice)
        .then(async (blob) => {
          if (mine !== token) return;
          const waited = performance.now() - waitStart;
          if (waited > 150) deps.log?.(`speechify: line waited ${Math.round(waited)} ms for audio (not prefetched)`);
          u.onstart?.({});
          await player.play(blob, u.rate);
          if (mine !== token) return;
          current = null;
          deps.log?.(`speechify: played: ${u.text.slice(0, 40)}`);
          u.onend?.({});
        })
        .catch((e: Error) => {
          if (mine !== token) return;
          current = null;
          deps.log?.(`speechify: ${e.name}: ${e.message}`);
          deps.onError?.(e.name === 'NotAllowedError' ? 'not-allowed' : e.message);
          u.onerror?.({ error: e.name === 'NotAllowedError' ? 'not-allowed' : 'speechify' });
        });
    },
    prefetch(texts, voice) {
      for (const text of texts) void get(text, voice).catch(() => {});
    },
  };
}
