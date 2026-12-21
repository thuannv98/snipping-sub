import { describe, expect, it, vi } from 'vitest';
import { fetchCloudOcr, isCloudOcrMsg, parseCloudOcrReply } from '../../lib/cloud-ocr';

const TARGET = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/', model: 'gemini-x', apiKey: 'KEY123' };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('parseCloudOcrReply', () => {
  it('reads a JSON array of one string per strip, trimmed and on one line', () => {
    expect(parseCloudOcrReply('["你好 ", "", "第二\\n行"]', 3)).toEqual(['你好', '', '第二 行']);
  });

  it('finds the array inside a fenced or chatty reply, and turns non-strings into empty strings', () => {
    expect(parseCloudOcrReply('```json\n["一", null]\n```', 2)).toEqual(['一', '']);
  });

  it('refuses a reply of the wrong length or shape, so strips are never matched to the wrong frames', () => {
    expect(() => parseCloudOcrReply('["一"]', 2)).toThrow(/1 strips, expected 2/);
    expect(() => parseCloudOcrReply('{"a":1}', 1)).toThrow(/not a JSON array/);
  });
});

describe('isCloudOcrMsg', () => {
  it('accepts a well-formed message only', () => {
    expect(isCloudOcrMsg({ to: 'bg', type: 'cloud-ocr', image: 'AA', count: 3 })).toBe(true);
    expect(isCloudOcrMsg({ to: 'bg', type: 'cloud-ocr', image: 'AA', count: 0 })).toBe(false);
    expect(isCloudOcrMsg({ to: 'bg', type: 'cloud-ocr', image: 'AA', count: 1.5 })).toBe(false);
    expect(isCloudOcrMsg({ to: 'bg', type: 'cloud-ocr', count: 3 })).toBe(false);
  });
});

describe('fetchCloudOcr', () => {
  it('sends the image inline with the strip count, and returns the texts and token counts', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({
        candidates: [{ content: { parts: [{ text: '["你好","" ]' }] } }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 12 },
      }),
    );
    let t = 0;
    const r = await fetchCloudOcr(TARGET, 'IMG64', 2, fetchFn as unknown as typeof fetch, () => (t += 500));
    expect(r).toEqual({ ok: true, texts: ['你好', ''], inTokens: 900, outTokens: 12, ms: 500 });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
    expect(init!.redirect).toBe('error');
    expect((init!.headers as Record<string, string>)['x-goog-api-key']).toBe('KEY123');
    const body = JSON.parse(init!.body as string);
    expect(body.contents[0].parts[0]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: 'IMG64' } });
    expect(body.contents[0].parts[1].text).toContain('N = 2');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
  });

  it('reports an HTTP error with its status and Retry-After, never the key', async () => {
    const fetchFn = async () =>
      json({ error: { status: 'RESOURCE_EXHAUSTED', message: 'quota for KEY123' } }, 429, { 'retry-after': '7' });
    const r = await fetchCloudOcr(TARGET, 'IMG', 1, fetchFn as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: false, status: 429, retryAfterMs: 7000 });
    expect(r.ok ? '' : r.error).toContain('RESOURCE_EXHAUSTED');
    expect(r.ok ? '' : r.error).not.toContain('KEY123');
  });

  it('reports a reply that does not match the strips as an error', async () => {
    const fetchFn = async () => json({ candidates: [{ content: { parts: [{ text: '["一"]' }] } }] });
    const r = await fetchCloudOcr(TARGET, 'IMG', 3, fetchFn as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: false });
  });

  it('skips thought parts', async () => {
    const fetchFn = async () =>
      json({ candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: '["一"]' }] } }] });
    const r = await fetchCloudOcr(TARGET, 'IMG', 1, fetchFn as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: true, texts: ['一'] });
  });
});
