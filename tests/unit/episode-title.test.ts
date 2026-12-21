// The page title kept with an episode (Episode.title, lib/episode-title.ts): cleaned, stored by a scan and by an
// import, shown by the popup's list, and never sent to the translation provider (rule 4).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEpisodeWrite } from '../../lib/episode-write';
import { cleanTitle, MAX_TITLE_CHARS } from '../../lib/episode-title';
import { createJob, type JobDeps } from '../../lib/job';
import type { JobStatus } from '../../lib/job-protocol';
import { episodeName } from '../../lib/popup-view';
import { createStore, MemoryStorage, type Store } from '../../lib/store';
import type { ParsedSubtitles } from '../../lib/subtitle-file';
import { saveImported } from '../../lib/subtitle-import';
import { translateCues } from '../../lib/translate';
import type { Cue } from '../../lib/types';

const URL_A = 'https://www.douyin.com/video/7300000000000000001';
const KEY_A = 'douyin:7300000000000000001';
const TITLE = 'Tiên Nghịch tập 5 TITLE-MARKER';

describe('cleanTitle', () => {
  it('trims, collapses whitespace and drops control characters', () => {
    expect(cleanTitle('  Tập\n\t5   hay \u0007 ', URL_A)).toBe('Tập 5 hay');
  });
  it('strips a trailing site name, and only a site name', () => {
    expect(cleanTitle('Bài hát - YouTube', 'https://www.youtube.com/watch?v=1')).toBe('Bài hát');
    expect(cleanTitle('仙逆 第5集 - 抖音', URL_A)).toBe('仙逆 第5集');
    expect(cleanTitle('标题_哔哩哔哩_bilibili', 'https://www.bilibili.com/video/BV1')).toBe('标题');
    expect(cleanTitle('Phim hay | example', 'https://example.com/v/1')).toBe('Phim hay');
    expect(cleanTitle('Phần 2 - Kết thúc', 'https://example.com/v/1')).toBe('Phần 2 - Kết thúc');
    expect(cleanTitle('my_video_name', 'https://example.com/v/1')).toBe('my_video_name');
  });
  it('keeps nothing for a missing title, the site name alone, or the address', () => {
    expect(cleanTitle(undefined, URL_A)).toBeUndefined();
    expect(cleanTitle(42, URL_A)).toBeUndefined();
    expect(cleanTitle('   ', URL_A)).toBeUndefined();
    expect(cleanTitle('抖音-记录美好生活', URL_A)).toBeUndefined();
    expect(cleanTitle('YouTube', 'https://www.youtube.com/')).toBeUndefined();
    expect(cleanTitle(URL_A, URL_A)).toBeUndefined();
    expect(cleanTitle('www.douyin.com/video/7300000000000000001', URL_A)).toBeUndefined();
  });
  it('caps the length at MAX_TITLE_CHARS characters, counting code points', () => {
    const long = cleanTitle('仙'.repeat(300), URL_A)!;
    expect([...long]).toHaveLength(MAX_TITLE_CHARS);
    expect(long.endsWith('…')).toBe(true);
    const emoji = cleanTitle('😀'.repeat(MAX_TITLE_CHARS), URL_A)!;
    expect(emoji).toBe('😀'.repeat(MAX_TITLE_CHARS));
  });
});

describe('episodeName (popup list)', () => {
  it('shows the title with the readable address beside it', () => {
    expect(episodeName({ key: KEY_A, url: URL_A, title: TITLE })).toEqual({
      name: TITLE,
      address: 'douyin.com/video/7300000000000000001',
    });
  });
  it('falls back to the address for an episode saved without a title', () => {
    expect(episodeName({ key: KEY_A, url: URL_A })).toEqual({ name: 'douyin.com/video/7300000000000000001' });
    expect(episodeName({ key: KEY_A, url: URL_A, title: '  ' })).toEqual({
      name: 'douyin.com/video/7300000000000000001',
    });
  });
});

const PARSED: ParsedSubtitles = { format: 'srt', cues: [{ start: 1, end: 2, text: 'Xin chào' }] };
const idle = async (): Promise<JobStatus> => ({ phase: 'idle', progress: 0 });

describe('import', () => {
  it('stores the cleaned title the import page sends', async () => {
    const store = createStore(new MemoryStorage());
    const write = (msg: Parameters<typeof applyEpisodeWrite>[1]) => applyEpisodeWrite({ store, jobState: idle }, msg);
    expect(await saveImported(write, URL_A, PARSED, 5, `  ${TITLE} - 抖音 `)).toBe('ok');
    expect((await store.getEpisode(KEY_A))?.title).toBe(TITLE);
  });
  it('stores no title when none came', async () => {
    const store = createStore(new MemoryStorage());
    const write = (msg: Parameters<typeof applyEpisodeWrite>[1]) => applyEpisodeWrite({ store, jobState: idle }, msg);
    expect(await saveImported(write, URL_A, PARSED, 5)).toBe('ok');
    const ep = (await store.getEpisode(KEY_A))!;
    expect('title' in ep).toBe(false);
  });
});

describe('scan', () => {
  const SCANNED: Cue[] = [
    { start: 1, end: 2, source: '你好' },
    { start: 3, end: 4, source: '再见' },
  ];
  let store: Store;
  let bodies: string[];

  beforeEach(async () => {
    store = createStore(new MemoryStorage());
    await store.putRegion(URL_A, { x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
    await store.putKey('gemini', 'sk-test');
    bodies = [];
    // The provider: a Gemini stream that translates every numbered line. Records each request as sent.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      bodies.push(`${url}\n${JSON.stringify(init.headers ?? {})}\n${String(init.body)}`);
      const user = JSON.parse(String(init.body)).contents[0].parts[0].text as string;
      const lines = user
        .split('\n')
        .map((l) => /^(\d+)\. /.exec(l)?.[1])
        .filter(Boolean)
        .map((n) => `${n}. V${n}`)
        .join('\n');
      const ev = { candidates: [{ content: { parts: [{ text: lines }] }, finishReason: 'STOP' }], usageMetadata: {} };
      return new Response(`data: ${JSON.stringify(ev)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    });
  });
  afterEach(() => void vi.unstubAllGlobals());

  function deps(diag: string[]): JobDeps {
    let saved: JobStatus | undefined;
    return {
      store,
      session: { load: async () => saved, save: async (s) => void (saved = s) },
      broadcast: () => {},
      scan: async () => ({ cues: SCANNED.map((c) => ({ ...c })), videoSeconds: 10, scanRate: 8, holes: [] }),
      cleanupScan: async () => {},
      translate: async (cues, s, o) => {
        const r = await translateCues(cues, s, o);
        diag.push(r.diag);
        return r;
      },
      showOverlay: async () => {},
      now: () => 1_000,
    };
  }

  it('keeps the title on the scanned episode and sends it in no translate request or diagnostic', async () => {
    const diag: string[] = [];
    const job = createJob(deps(diag));
    await job.start({ tabId: 3, url: URL_A, title: TITLE });
    await job.settled();
    expect((await job.get()).phase).toBe('ready');
    const ep = (await store.getEpisode(KEY_A))!;
    expect(ep.title).toBe(TITLE);
    expect(ep.cues.map((c) => c.text)).toEqual(['V1', 'V2']);
    expect(bodies.length).toBeGreaterThan(0);
    // The request carries the subtitle text, and nothing of the title.
    expect(bodies.join('\n')).toContain('你好');
    for (const b of bodies) expect(b).not.toContain('TITLE-MARKER');
    for (const d of diag) expect(d).not.toContain('TITLE-MARKER');
  });

  it('stores no title when the tab gave none', async () => {
    const job = createJob(deps([]));
    await job.start({ tabId: 3, url: URL_A });
    await job.settled();
    expect('title' in (await store.getEpisode(KEY_A))!).toBe(false);
  });
});
