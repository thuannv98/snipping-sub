import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BG_POLICY,
  checkBgSender,
  checkOffscreenSender,
  senderKind,
  type BgMessageType,
  type SenderLike,
} from '../../lib/sender-policy';
import { episodeKey } from '../../lib/store';

const SELF = { id: 'ext-id', base: 'chrome-extension://ext-id/' };
const PAGE = 'https://www.youtube.com/watch?v=abc';

/** Senders as Chrome reports them. */
const popup: SenderLike = { id: 'ext-id', url: 'chrome-extension://ext-id/popup.html' };
const worker: SenderLike = { id: 'ext-id', url: 'chrome-extension://ext-id/background.js' };
const workerNoUrl: SenderLike = { id: 'ext-id' };
const offscreen: SenderLike = { id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html' };
const importTab: SenderLike = {
  id: 'ext-id',
  url: 'chrome-extension://ext-id/import.html?tab=1',
  tab: { id: 9, url: 'chrome-extension://ext-id/import.html?tab=1' },
  frameId: 0,
};
const content: SenderLike = { id: 'ext-id', url: PAGE, tab: { id: 7, url: PAGE }, frameId: 0 };
const contentFrame: SenderLike = { id: 'ext-id', url: 'https://player.example/embed/1', tab: { id: 7 }, frameId: 3 };
const otherExt: SenderLike = { id: 'other-id', url: 'chrome-extension://other-id/popup.html' };
const otherExtTab: SenderLike = { id: 'other-id', url: PAGE, tab: { id: 7 }, frameId: 0 };

const ALL = { popup, worker, workerNoUrl, offscreen, importTab, content, contentFrame, otherExt, otherExtTab };
type Who = keyof typeof ALL;

/** A well-formed message of each type, from the sender it legitimately comes from. */
const SAMPLES: Record<BgMessageType, Record<string, unknown>> = {
  'job-get': { to: 'bg', type: 'job-get' },
  'episode-import': { to: 'bg', type: 'episode-import' },
  'episode-delete': { to: 'bg', type: 'episode-delete', key: 'k' },
  'episode-discard-draft': { to: 'bg', type: 'episode-discard-draft', key: 'k' },
  'episode-offset': { to: 'bg', type: 'episode-offset', key: 'k', offsetMs: 100 },
  'dub-options': { to: 'bg', type: 'dub-options', duck: 0.5, voice: null },
  'cloud-ocr': { to: 'bg', type: 'cloud-ocr', image: 'AAAA', count: 1 },
  'dub-rate': { to: 'bg', type: 'dub-rate', rate: 1.5, voice: 'Linh' },
  'autoshow-grant': { to: 'bg', type: 'autoshow-grant', origin: 'https://www.douyin.com' },
  'autoshow-revoke': { to: 'bg', type: 'autoshow-revoke', origin: 'https://www.douyin.com' },
  'job-start': { to: 'bg', type: 'job-start', tabId: 7, url: PAGE, mode: 'retranslate' },
  'job-stop': { to: 'bg', type: 'job-stop' },
  'dub-set': { to: 'bg', type: 'dub-set', tabId: 7, on: true },
  'caption-style-mode': { to: 'bg', type: 'caption-style-mode', tabId: 7, on: true },
  'overlay-show-saved': { to: 'bg', type: 'overlay-show-saved', tabId: 7 },
  'overlay-lookup': { to: 'bg', type: 'overlay-lookup', url: PAGE },
  'overlay-edit': {
    to: 'bg',
    type: 'overlay-edit',
    url: PAGE,
    episodeKey: episodeKey(PAGE),
    edit: { start: 1, end: 2, source: 'a', text: 'b' },
  },
  'caption-style-put': { to: 'bg', type: 'caption-style-put', url: PAGE, style: null },
  'overlay-diag': { to: 'bg', type: 'overlay-diag', line: 'x' },
  'dub-diag': { to: 'bg', type: 'dub-diag', line: 'x' },
  'dub-voice-told': { to: 'bg', type: 'dub-voice-told', voice: 'v' },
  'speechify-tts': { to: 'bg', type: 'speechify-tts', text: 'x', voice: 'thanh-diep' },
  'region-picked': { type: 'region-picked', result: { ok: true } },
  'region-get': { to: 'bg', type: 'region-get' },
  'region-put': { to: 'bg', type: 'region-put', region: { x: 0.1, y: 0.8, w: 0.8, h: 0.15 } },
  vt: { to: 'bg', type: 'vt', t: 1, rate: 8, req: 8, done: false },
};

/** Who may send each type: the expected policy, written out again so a change to the table shows here. */
const EXPECTED: Record<BgMessageType, Who[]> = {
  'job-get': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'episode-import': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'episode-delete': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'episode-discard-draft': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'episode-offset': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'dub-options': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'cloud-ocr': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'dub-rate': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'autoshow-grant': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'autoshow-revoke': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'job-start': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'job-stop': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'dub-set': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'caption-style-mode': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  'overlay-show-saved': ['popup', 'worker', 'workerNoUrl', 'offscreen', 'importTab'],
  // URL-bearing: only the frame whose page the URL names (contentFrame is another page).
  'overlay-lookup': ['content'],
  'overlay-edit': ['content'],
  'caption-style-put': ['content'],
  'overlay-diag': ['content', 'contentFrame'],
  'dub-diag': ['content', 'contentFrame'],
  'dub-voice-told': ['content', 'contentFrame'],
  'speechify-tts': ['content', 'contentFrame'],
  'region-picked': ['content', 'contentFrame'],
  'region-get': ['content', 'contentFrame'],
  'region-put': ['content', 'contentFrame'],
  vt: ['content', 'contentFrame'],
};

describe('senderKind', () => {
  it('tells our pages, our content scripts and strangers apart', () => {
    expect(senderKind(popup, SELF)).toBe('extension');
    expect(senderKind(worker, SELF)).toBe('extension');
    expect(senderKind(workerNoUrl, SELF)).toBe('extension');
    expect(senderKind(importTab, SELF)).toBe('extension');
    expect(senderKind(content, SELF)).toBe('content');
    expect(senderKind(contentFrame, SELF)).toBe('content');
    expect(senderKind(otherExt, SELF)).toBe('other');
    expect(senderKind(otherExtTab, SELF)).toBe('other');
    expect(senderKind(undefined, SELF)).toBe('other');
    // A web URL with no tab is no content script of ours.
    expect(senderKind({ id: 'ext-id', url: PAGE }, SELF)).toBe('other');
    // An origin that only starts like ours.
    expect(senderKind({ id: 'ext-id', url: 'chrome-extension://ext-id.evil/x', tab: { id: 1 } }, SELF)).toBe('content');
    // No id of our own to compare: refuse everything.
    expect(senderKind(popup, { id: '', base: SELF.base })).toBe('other');
  });
});

describe('checkBgSender', () => {
  for (const type of Object.keys(BG_POLICY) as BgMessageType[]) {
    it(`${type}: accepted only from ${EXPECTED[type].join(', ')}`, () => {
      for (const who of Object.keys(ALL) as Who[]) {
        expect([who, checkBgSender(SAMPLES[type], ALL[who], SELF)]).toEqual([who, EXPECTED[type].includes(who)]);
      }
    });
  }

  it('has a sample and an expectation for every type in the table', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(BG_POLICY).sort());
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(BG_POLICY).sort());
  });

  it('a content script cannot name another page in the message body', () => {
    const other = 'https://www.youtube.com/watch?v=zzz';
    expect(checkBgSender({ to: 'bg', type: 'overlay-lookup', url: other }, content, SELF)).toBe(false);
    expect(
      checkBgSender(
        {
          ...SAMPLES['overlay-edit'],
          url: PAGE,
          episodeKey: episodeKey('https://www.youtube.com/watch?v=zzz'),
        } as Record<string, unknown>,
        content,
        SELF,
      ),
    ).toBe(false);
    expect(
      checkBgSender({ to: 'bg', type: 'caption-style-put', url: 'https://evil.example/', style: null }, content, SELF),
    ).toBe(false);
    // The same page with noise in the query (episodeKey drops it), and the same origin for the style.
    expect(checkBgSender({ to: 'bg', type: 'overlay-lookup', url: PAGE + '&t=30' }, content, SELF)).toBe(true);
    expect(
      checkBgSender(
        { to: 'bg', type: 'caption-style-put', url: 'https://www.youtube.com/', style: null },
        content,
        SELF,
      ),
    ).toBe(true);
    // Not a string, or a URL that does not parse.
    expect(checkBgSender({ to: 'bg', type: 'overlay-lookup', url: 5 }, content, SELF)).toBe(false);
    expect(checkBgSender({ to: 'bg', type: 'overlay-lookup', url: 'nonsense' }, content, SELF)).toBe(false);
  });

  it('an unknown type is allowed from extension pages and refused from content scripts', () => {
    const msg = { to: 'bg', type: 'episode-delete-new' };
    expect(checkBgSender(msg, popup, SELF)).toBe(true);
    expect(checkBgSender(msg, importTab, SELF)).toBe(true);
    expect(checkBgSender(msg, content, SELF)).toBe(false);
    expect(checkBgSender(msg, otherExt, SELF)).toBe(false);
  });

  it('ignores messages for other contexts and malformed ones', () => {
    expect(checkBgSender({ to: 'offscreen', type: 'scan-state' }, worker, SELF)).toBe(false);
    expect(checkBgSender({ to: 'ui', type: 'job-state' }, worker, SELF)).toBe(false);
    expect(checkBgSender({ type: 'job-get' }, popup, SELF)).toBe(false);
    expect(checkBgSender(null, popup, SELF)).toBe(false);
    expect(checkBgSender('job-get', popup, SELF)).toBe(false);
    expect(checkBgSender({ to: 'bg' }, popup, SELF)).toBe(false);
  });
});

describe('checkOffscreenSender', () => {
  const types = ['ocr-init', 'ocr-state', 'scan-start', 'scan-state', 'stop', 'last-ocr-image', 'vt'];
  it('takes offscreen messages from our tabless contexts only', () => {
    for (const type of types) {
      const msg = { to: 'offscreen', type };
      expect(checkOffscreenSender(msg, worker, SELF)).toBe(true);
      expect(checkOffscreenSender(msg, workerNoUrl, SELF)).toBe(true);
      expect(checkOffscreenSender(msg, popup, SELF)).toBe(true);
      expect(checkOffscreenSender(msg, importTab, SELF)).toBe(false);
      expect(checkOffscreenSender(msg, content, SELF)).toBe(false);
      expect(checkOffscreenSender(msg, contentFrame, SELF)).toBe(false);
      expect(checkOffscreenSender(msg, otherExt, SELF)).toBe(false);
      expect(checkOffscreenSender(msg, otherExtTab, SELF)).toBe(false);
    }
  });

  it('ignores messages for other contexts', () => {
    expect(checkOffscreenSender({ to: 'bg', type: 'vt' }, worker, SELF)).toBe(false);
    expect(checkOffscreenSender({ to: 'ui', type: 'job-state' }, worker, SELF)).toBe(false);
    expect(checkOffscreenSender({ type: 'region-picked' }, content, SELF)).toBe(false);
  });
});

/** Every `.ts` file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

describe('policy coverage', () => {
  it('every message type addressed to the service worker in the code has a row in BG_POLICY', () => {
    const found = new Set<string>();
    // Object literals and interface members: `to: 'bg', type: 'x'` or `to: 'bg';\n  type: 'x';`.
    const re = /to: 'bg'[,;]\s*type: '([a-z0-9-]+)'/g;
    for (const file of [...sources('lib'), ...sources('entrypoints')]) {
      for (const m of readFileSync(file, 'utf8').matchAll(re)) found.add(m[1]!);
    }
    // The scan finds the job, overlay and dub messages; region-picked has no `to`.
    expect(found.size).toBeGreaterThan(10);
    const missing = [...found].filter((t) => !(t in BG_POLICY));
    expect(missing).toEqual([]);
  });
});

describe('an edit saved after the page moved to another video', () => {
  const old = 'https://www.youtube.com/watch?v=old';
  const edit = { start: 1, end: 2, source: 'a', text: 'b' };
  const msg = (url: string, key: string) => ({ to: 'bg', type: 'overlay-edit', url, episodeKey: key, edit });

  it('is accepted for the previous video of the same site', () => {
    expect(checkBgSender(msg(old, episodeKey(old)), content, SELF)).toBe(true);
  });

  it('is refused for another site, and for a key that is not the key of the URL it names', () => {
    const evil = 'https://evil.example/watch?v=old';
    expect(checkBgSender(msg(evil, episodeKey(evil)), content, SELF)).toBe(false);
    expect(checkBgSender(msg(old, episodeKey(PAGE)), content, SELF)).toBe(false);
    expect(checkBgSender(msg(old, 'some-other-key'), content, SELF)).toBe(false);
  });
});
