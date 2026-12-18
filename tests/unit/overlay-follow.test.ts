import { describe, expect, it } from 'vitest';
import { createEpisodeFollower, NO_VIDEO_RETRIES } from '../../lib/overlay-follow';
import type { OverlayCuesMsg, OverlayMsg, OverlayReply } from '../../lib/overlay-protocol';

const URL_A = 'https://www.douyin.com/video/7300000000000000001';
const URL_B = 'https://www.douyin.com/video/7300000000000000002';
const KEY_A = 'douyin:7300000000000000001';
const KEY_B = 'douyin:7300000000000000002';

const cues = (episodeKey: string | undefined, text: string): OverlayCuesMsg => ({
  type: 'overlay-cues',
  cues: [{ start: 0, end: 1, source: 'x', text }],
  region: { x: 0, y: 0.8, w: 1, h: 0.1 },
  cueLeadSeconds: 0.2,
  episodeKey,
});

function harness(saved: Record<string, OverlayCuesMsg> = {}) {
  const h = {
    url: URL_A,
    handled: [] as OverlayMsg[],
    lookups: [] as string[],
    /** What `handle` answers to overlay-cues. */
    video: true,
    lost: false,
    /** Holds lookups until released, to test a page left mid-lookup. */
    hold: null as Promise<void> | null,
  };
  const follower = createEpisodeFollower({
    currentUrl: () => h.url,
    lookup: async (url) => {
      h.lookups.push(url);
      if (h.hold) await h.hold;
      return saved[url] ?? null;
    },
    handle: (msg): OverlayReply => {
      h.handled.push(msg);
      if (msg.type === 'overlay-cues' && !h.video) return { ok: false, reason: 'no-video' };
      return { ok: true };
    },
    overlayLost: () => h.lost,
  });
  const shown = () => h.handled.map((m) => (m.type === 'overlay-cues' ? m.cues[0]!.text : 'remove'));
  return { h, follower, shown };
}

describe('episode follower', () => {
  it('does nothing before the first cues arrive', async () => {
    const { h, follower } = harness();
    h.url = URL_B;
    await follower.tick();
    expect(h.handled).toEqual([]);
    expect(h.lookups).toEqual([]);
  });

  it('hides the cues when the page moves to another video, and shows its saved translation', async () => {
    const { h, follower, shown } = harness({ [URL_B]: cues(KEY_B, 'B') });
    expect(follower.show(cues(KEY_A, 'A'))).toEqual({ ok: true });
    await follower.tick();
    h.url = URL_B;
    await follower.tick();
    expect(shown()).toEqual(['A', 'remove', 'B']);
  });

  it('brings the first video back when the page returns to it', async () => {
    const { h, follower, shown } = harness({ [URL_A + '?from=feed']: cues(KEY_A, 'A again') });
    follower.show(cues(KEY_A, 'A'));
    h.url = URL_B;
    await follower.tick();
    h.url = URL_A + '?from=feed';
    await follower.tick();
    expect(shown()).toEqual(['A', 'remove', 'A again']);
    expect(h.lookups).toEqual([URL_B, URL_A + '?from=feed']);
  });

  it('ignores URL changes that keep the same video', async () => {
    const { h, follower, shown } = harness();
    follower.show(cues(KEY_A, 'A'));
    h.url = URL_A + '?t=12#comments';
    await follower.tick();
    expect(shown()).toEqual(['A']);
    expect(h.lookups).toEqual([]);
  });

  it('keeps cues of a video the page has already left off the screen', () => {
    const { h, follower, shown } = harness();
    h.url = URL_B;
    expect(follower.show(cues(KEY_A, 'A'))).toEqual({ ok: true });
    expect(shown()).toEqual([]);
  });

  it('drops a lookup that comes back after the page moved on again', async () => {
    let release = () => {};
    const { h, follower, shown } = harness({ [URL_B]: cues(KEY_B, 'B') });
    follower.show(cues(KEY_A, 'A'));
    h.hold = new Promise((r) => (release = r));
    h.url = URL_B;
    const slow = follower.tick();
    h.url = 'https://www.douyin.com/video/7300000000000000003';
    const next = follower.tick();
    release();
    await Promise.all([slow, next]);
    expect(shown()).toEqual(['A', 'remove']);
  });

  it('retries cues that found no video yet, then gives up', async () => {
    const { h, follower } = harness();
    h.video = false;
    expect(follower.show(cues(KEY_A, 'A'))).toEqual({ ok: false, reason: 'no-video' });
    for (let i = 0; i < NO_VIDEO_RETRIES + 5; i++) await follower.tick();
    expect(h.handled).toHaveLength(1 + NO_VIDEO_RETRIES);
  });

  it('draws again once the video shows up', async () => {
    const { h, follower, shown } = harness();
    h.video = false;
    follower.show(cues(KEY_A, 'A'));
    await follower.tick();
    h.video = true;
    await follower.tick();
    await follower.tick();
    expect(shown()).toEqual(['A', 'A', 'A']);
  });

  it('draws again on a new video element for the same episode', async () => {
    const { h, follower, shown } = harness();
    follower.show(cues(KEY_A, 'A'));
    h.lost = true;
    await follower.tick();
    expect(shown()).toEqual(['A', 'A']);
  });

  it('stops following after a remove', async () => {
    const { h, follower } = harness({ [URL_B]: cues(KEY_B, 'B') });
    follower.show(cues(KEY_A, 'A'));
    follower.removed();
    h.url = URL_B;
    await follower.tick();
    expect(h.lookups).toEqual([]);
  });

  it('takes cues without an episode key as the page episode', async () => {
    const { follower, shown } = harness();
    follower.show(cues(undefined, 'A'));
    expect(shown()).toEqual(['A']);
  });

  it('keeps an edited line for later redraws, and names the episode for the save', async () => {
    const { h, follower } = harness();
    expect(follower.episodeKey).toBe(KEY_A); // from the page URL before any cues
    follower.show(cues(KEY_A, 'A'));
    expect(follower.episodeKey).toBe(KEY_A);
    follower.edited({ start: 0, end: 1, source: 'x', text: 'sửa' });
    follower.edited({ start: 5, end: 6, source: 'nope', text: 'ignored' });
    h.lost = true;
    await follower.tick();
    const last = h.handled.at(-1) as OverlayCuesMsg;
    expect(last.cues).toEqual([{ start: 0, end: 1, source: 'x', text: 'sửa', edited: true }]);
  });
});

describe('episode follower started on page load (auto-show, B-07)', () => {
  it('shows the saved translation of the page without any cues pushed', async () => {
    const { follower, shown } = harness({ [URL_A]: cues(KEY_A, 'A') });
    await follower.start();
    expect(shown()).toEqual(['A']);
  });

  it('draws nothing when nothing is saved, then follows the URL to a translated video and away again', async () => {
    const { h, follower, shown } = harness({ [URL_B]: cues(KEY_B, 'B') });
    await follower.start();
    expect(h.handled).toEqual([]);
    await follower.tick();
    expect(h.lookups).toEqual([URL_A]); // no lookup again while the URL stays
    h.url = URL_B;
    await follower.tick();
    expect(shown()).toEqual(['B']);
    h.url = 'https://www.douyin.com/video/7300000000000000009';
    await follower.tick();
    expect(shown()).toEqual(['B', 'remove']);
  });

  it('waits for a video that is not on the page yet', async () => {
    const { h, follower, shown } = harness({ [URL_A]: cues(KEY_A, 'A') });
    h.video = false;
    await follower.start();
    await follower.tick();
    h.video = true;
    await follower.tick();
    expect(shown()).toEqual(['A', 'A', 'A']);
    await follower.tick();
    expect(shown()).toHaveLength(3);
  });

  it('cues pushed by a click while the lookup is out win over its answer', async () => {
    const { h, follower, shown } = harness({ [URL_A]: cues(KEY_A, 'saved') });
    let release!: () => void;
    h.hold = new Promise((r) => (release = r));
    const started = follower.start();
    follower.show(cues(KEY_A, 'pushed'));
    release();
    await started;
    expect(shown()).toEqual(['pushed']);
  });

  it('removed while the lookup is out: nothing drawn', async () => {
    const { h, follower } = harness({ [URL_A]: cues(KEY_A, 'saved') });
    let release!: () => void;
    h.hold = new Promise((r) => (release = r));
    const started = follower.start();
    follower.removed();
    release();
    await started;
    expect(h.handled).toEqual([]);
  });
});
