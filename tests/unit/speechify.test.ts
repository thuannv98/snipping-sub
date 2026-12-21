import { describe, expect, it, vi } from 'vitest';
import type { DubUtterance } from '../../lib/dub-driver';
import {
  createSpeechifySynth,
  fetchSpeechify,
  isSpeechifyTtsMsg,
  speechifyVoices,
  type ClipPlayer,
  type SpeechifyTtsReply,
} from '../../lib/speechify';

const flush = () => new Promise((r) => setTimeout(r, 0));

function utterance(text: string, voiceURI: string): DubUtterance & { events: string[] } {
  const events: string[] = [];
  return {
    text,
    lang: 'vi-VN',
    rate: 1.2,
    voice: { name: 'x', lang: 'vi-VN', voiceURI },
    onstart: () => events.push('start'),
    onend: () => events.push('end'),
    onerror: (e) => events.push(`error:${e.error}`),
    events,
  };
}

function fakePlayer() {
  let resolve: (() => void) | null = null;
  const played: { size: number; rate: number }[] = [];
  const player: ClipPlayer = {
    play: (blob, rate) =>
      new Promise<void>((r) => {
        played.push({ size: blob.size, rate });
        resolve = r;
      }),
    stop: () => {
      const r = resolve;
      resolve = null;
      r?.();
    },
  };
  return { player, played, finish: () => player.stop() };
}

const ok: SpeechifyTtsReply = { ok: true, data: btoa('abc'), mime: 'audio/mpeg' };

describe('Speechify synth (experiment)', () => {
  it('lists Speechify voices after the browser ones, as online Vietnamese voices', () => {
    const synth = createSpeechifySynth({ base: undefined, fetchAudio: vi.fn(), player: fakePlayer().player });
    const voices = synth.getVoices();
    expect(voices.map((v) => v.voiceURI)).toContain('speechify:thanh-diep');
    expect(voices.every((v) => v.lang === 'vi-VN' && v.localService === false)).toBe(true);
  });

  it('plays a line at the utterance rate, then reports start and end', async () => {
    const fetchAudio = vi.fn(async () => ok);
    const p = fakePlayer();
    const synth = createSpeechifySynth({ base: undefined, fetchAudio, player: p.player });
    const u = utterance('Xin chào', 'speechify:thanh-diep');
    synth.speak(u);
    await flush();
    expect(fetchAudio).toHaveBeenCalledWith('Xin chào', 'thanh-diep');
    expect(p.played).toEqual([{ size: 3, rate: 1.2 }]);
    expect(u.events).toEqual(['start']);
    p.finish();
    await flush();
    expect(u.events).toEqual(['start', 'end']);
  });

  it('cancel stops the line and reports it interrupted, never ended', async () => {
    const p = fakePlayer();
    const synth = createSpeechifySynth({ base: undefined, fetchAudio: async () => ok, player: p.player });
    const u = utterance('Một', 'speechify:lam');
    synth.speak(u);
    await flush();
    synth.cancel();
    await flush();
    expect(u.events).toEqual(['start', 'error:interrupted']);
  });

  it('a failed fetch is an error, and is not cached', async () => {
    const fetchAudio = vi.fn(async (): Promise<SpeechifyTtsReply> => ({ ok: false, error: 'no-key' }));
    const synth = createSpeechifySynth({ base: undefined, fetchAudio, player: fakePlayer().player });
    const u = utterance('Hai', 'speechify:lam');
    synth.speak(u);
    await flush();
    expect(u.events).toEqual(['error:speechify']);
    synth.speak(utterance('Hai', 'speechify:lam'));
    await flush();
    expect(fetchAudio).toHaveBeenCalledTimes(2);
  });

  it('prefetched lines are fetched once', async () => {
    const fetchAudio = vi.fn(async () => ok);
    const p = fakePlayer();
    const synth = createSpeechifySynth({ base: undefined, fetchAudio, player: p.player });
    synth.prefetch(['Ba', 'Bốn'], 'ngon');
    synth.prefetch(['Ba', 'Bốn'], 'ngon');
    synth.speak(utterance('Ba', 'speechify:ngon'));
    await flush();
    expect(fetchAudio).toHaveBeenCalledTimes(2);
  });

  it('browser voices still go to the browser', () => {
    const base = {
      speak: vi.fn(),
      cancel: vi.fn(),
      getVoices: () => [{ name: 'Linh', lang: 'vi-VN' }],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fetchAudio = vi.fn();
    const synth = createSpeechifySynth({ base, fetchAudio, player: fakePlayer().player });
    const u = utterance('Năm', 'Linh');
    synth.speak(u);
    expect(base.speak).toHaveBeenCalledWith(u);
    expect(fetchAudio).not.toHaveBeenCalled();
    expect(synth.getVoices()[0]!.name).toBe('Linh');
  });
});

describe('Speechify request (experiment)', () => {
  it('sends simba-3.5, vi-VN and the key as a bearer token; reads audio_data', async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ audio_data: 'QUJD', billable_characters_count: 3 }), { status: 200 }),
    );
    const r = await fetchSpeechify('sk_test', 'Câu', 'thanh-diep', fetchFn as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, data: 'QUJD', mime: 'audio/mpeg' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.speechify.ai/v1/audio/speech');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk_test');
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: 'simba-3.5',
      language: 'vi-VN',
      voice_id: 'thanh-diep',
    });
    expect(init.redirect).toBe('error');
  });

  it('reports the API error code', async () => {
    const fetchFn = async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Unauthorized' } }), { status: 401 });
    const r = await fetchSpeechify('sk_bad', 'Câu', 'lam', fetchFn as unknown as typeof fetch);
    expect(r).toEqual({ ok: false, error: 'HTTP 401 unauthorized: Unauthorized' });
  });

  it('accepts only known voices and short lines in the message', () => {
    expect(isSpeechifyTtsMsg({ to: 'bg', type: 'speechify-tts', text: 'a', voice: 'thanh-diep' })).toBe(true);
    expect(isSpeechifyTtsMsg({ to: 'bg', type: 'speechify-tts', text: 'a', voice: 'other' })).toBe(false);
    expect(isSpeechifyTtsMsg({ to: 'bg', type: 'speechify-tts', text: 'a'.repeat(2001), voice: 'lam' })).toBe(false);
    expect(speechifyVoices()[0]!.name).toBe('Speechify Thanh Diệp');
  });
});
