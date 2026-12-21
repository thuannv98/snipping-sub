import { describe, expect, it } from 'vitest';
import {
  accountWait,
  createEpisodeFollower,
  HIDDEN_TICKS,
  NO_VIDEO_WAIT_MAX_MS,
  NO_VIDEO_WAIT_MS,
  startWait,
  waitLine,
  waitVerdict,
} from '../../lib/overlay-follow';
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
    /** What `overlayHidden` answers: the overlay's video is hidden and another one is shown. */
    hidden: false,
    /** Holds lookups until released, to test a page left mid-lookup. */
    hold: null as Promise<void> | null,
    clock: 0,
    visible: true,
    /** The retry callback installed by `watch`, while a wait is on. */
    watcher: null as (() => void) | null,
    watches: 0,
    reports: [] as string[],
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
    overlayHidden: () => h.hidden,
    now: () => h.clock,
    visible: () => h.visible,
    census: () => (h.video ? '1 video' : '0 videos'),
    watch(retry) {
      h.watches++;
      h.watcher = retry;
      return () => (h.watcher = null);
    },
    report: (line) => void h.reports.push(line),
  });
  const shown = () => h.handled.map((m) => (m.type === 'overlay-cues' ? m.cues[0]!.text : 'remove'));
  return { h, follower, shown };
}

describe('episode follower', () => {
  it('takes the old overlay down before drawing cues of another episode that arrive before the tick', () => {
    const { h, follower, shown } = harness();
    expect(follower.show(cues(KEY_A, 'a'))).toEqual({ ok: true });
    h.url = URL_B; // the page moved on; no tick yet
    expect(follower.show(cues(KEY_B, 'b'))).toEqual({ ok: true });
    expect(shown()).toEqual(['a', 'remove', 'b']);
    expect(follower.episodeKey).toBe(KEY_B);
    // Cues of the same episode again update in place, without a remove.
    expect(follower.show(cues(KEY_B, 'b2'))).toEqual({ ok: true });
    expect(shown()).toEqual(['a', 'remove', 'b', 'b2']);
  });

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

  it('cues that found no video reply pending, retry on ticks, then give up after the visible bound', async () => {
    const { h, follower } = harness();
    h.video = false;
    expect(follower.show(cues(KEY_A, 'A'))).toEqual({ ok: true, pending: true, videos: '0 videos' });
    expect(follower.waiting).toBe(true);
    expect(h.watcher).not.toBeNull();
    for (let i = 0; i < 10; i++) {
      h.clock += 5_000;
      await follower.tick();
    }
    expect(h.handled).toHaveLength(11);
    expect(follower.waiting).toBe(true);
    h.clock = NO_VIDEO_WAIT_MS;
    await follower.tick();
    expect(follower.waiting).toBe(false);
    expect(h.watcher).toBeNull(); // the watch is undone
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]).toMatch(/^Overlay: no video qualified when the cues came \(0 videos\); gave up after 60\.0 s/);
    const after = h.handled.length;
    for (let i = 0; i < 5; i++) await follower.tick();
    expect(h.handled).toHaveLength(after);
  });

  it('attaches when the video shows up, by tick or at once on a page event, and reports it', async () => {
    const { h, follower, shown } = harness();
    h.video = false;
    follower.show(cues(KEY_A, 'A'));
    h.clock = 3_000;
    h.video = true;
    h.watcher!(); // e.g. loadedmetadata on the page, before the next tick
    expect(shown()).toEqual(['A', 'A']);
    expect(follower.waiting).toBe(false);
    expect(h.watcher).toBeNull();
    expect(h.reports).toEqual([
      'Overlay: no video qualified when the cues came (0 videos); attached after 3.0 s (3.0 s visible, 2 tries).',
    ]);
    await follower.tick();
    expect(shown()).toEqual(['A', 'A']); // drawn: no more tries
  });

  it('hidden time does not count toward the bound, but the hard cap does', async () => {
    const { h, follower } = harness();
    h.video = false;
    h.visible = false;
    follower.show(cues(KEY_A, 'A'));
    h.clock = NO_VIDEO_WAIT_MS * 3;
    await follower.tick();
    expect(follower.waiting).toBe(true);
    h.clock = NO_VIDEO_WAIT_MAX_MS;
    await follower.tick();
    expect(follower.waiting).toBe(false);
    expect(h.reports[0]).toMatch(/gave up after 600\.0 s \(0\.0 s visible/);
  });

  it('a newer cues message or a remove ends the wait, unreported', async () => {
    const { h, follower } = harness();
    h.video = false;
    follower.show(cues(KEY_A, 'A'));
    follower.show(cues(KEY_A, 'A2'));
    expect(h.watches).toBe(2);
    expect(follower.waiting).toBe(true);
    follower.removed();
    expect(follower.waiting).toBe(false);
    expect(h.watcher).toBeNull();
    h.video = true;
    h.clock = 1_000;
    await follower.tick();
    expect(h.handled.filter((m) => m.type === 'overlay-cues')).toHaveLength(2);
    expect(h.reports).toEqual([]);
  });

  it('the page moving to another episode ends the wait and says so', async () => {
    const { h, follower } = harness();
    h.video = false;
    follower.show(cues(KEY_A, 'A'));
    h.clock = 2_000;
    h.url = URL_B;
    await follower.tick();
    expect(follower.waiting).toBe(false);
    expect(h.watcher).toBeNull();
    expect(h.reports).toEqual([
      'Overlay: no video qualified when the cues came (0 videos); stopped waiting after 2.0 s (2.0 s visible, 1 tries): the page moved to another video.',
    ]);
  });

  it('a page that looked its translation up reports only a give-up', async () => {
    const { h, follower } = harness({ [URL_A]: cues(KEY_A, 'A') });
    h.video = false;
    await follower.start();
    expect(follower.waiting).toBe(true);
    h.video = true;
    await follower.tick();
    expect(follower.waiting).toBe(false);
    expect(h.reports).toEqual([]);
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

  it('draws again when its video stays hidden with another shown, after HIDDEN_TICKS ticks only', async () => {
    const { h, follower, shown } = harness();
    follower.show(cues(KEY_A, 'A'));
    expect(HIDDEN_TICKS).toBeGreaterThan(1);
    h.hidden = true;
    for (let i = 1; i < HIDDEN_TICKS; i++) await follower.tick();
    expect(shown()).toEqual(['A']); // not yet: a player may hide its video for a moment
    await follower.tick();
    expect(shown()).toEqual(['A', 'A']); // drawn again: the controller moves it to the shown video
    // Hidden for a moment only: the count starts again.
    h.hidden = false;
    await follower.tick();
    h.hidden = true;
    for (let i = 1; i < HIDDEN_TICKS; i++) await follower.tick();
    h.hidden = false;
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

describe('the wait for a video (pure parts)', () => {
  it('counts only the time the page was visible since the last account', () => {
    let w = startWait(1_000, true, 'c', true);
    w = accountWait(w, 6_000, false); // visible from 1 s to 6 s
    expect(w.visibleMs).toBe(5_000);
    w = accountWait(w, 100_000, true); // hidden from 6 s to 100 s
    expect(w.visibleMs).toBe(5_000);
    w = accountWait(w, 101_000, true);
    expect(w.visibleMs).toBe(6_000);
    expect(accountWait(w, 50, true).visibleMs).toBe(6_000); // a clock going back adds nothing
  });

  it('gives up at the visible bound or the hard cap', () => {
    const w = startWait(0, true, 'c', true);
    expect(waitVerdict(accountWait(w, NO_VIDEO_WAIT_MS - 1, true))).toBe('wait');
    expect(waitVerdict(accountWait(w, NO_VIDEO_WAIT_MS, true))).toBe('give-up');
    const hidden = startWait(0, false, 'c', true);
    expect(waitVerdict(accountWait(hidden, NO_VIDEO_WAIT_MAX_MS - 1, false))).toBe('wait');
    expect(waitVerdict(accountWait(hidden, NO_VIDEO_WAIT_MAX_MS, false))).toBe('give-up');
  });

  it('writes one line per outcome', () => {
    const w = { ...accountWait(startWait(0, true, '2 video elements', true), 1_500, true), tries: 3 };
    expect(waitLine(w, 'attached')).toBe(
      'Overlay: no video qualified when the cues came (2 video elements); attached after 1.5 s (1.5 s visible, 3 tries).',
    );
    expect(waitLine(w, 'gave-up', 'now 0')).toMatch(/gave up after 1\.5 s .*; at the end: now 0\.$/);
  });
});
