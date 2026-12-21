import { describe, expect, it } from 'vitest';
import { ScanGenerations, releaseCapture } from '../../lib/messages';

describe('ScanGenerations', () => {
  it('a scan goes on while current and capturing or with frames left', () => {
    const g = new ScanGenerations();
    const a = g.begin();
    expect(g.isCurrent(a)).toBe(true);
    expect(g.goesOn(a, true, 0)).toBe(true);
    expect(g.goesOn(a, false, 3)).toBe(true);
    expect(g.goesOn(a, false, 0)).toBe(false);
  });

  it('stop ends the current scan, even with frames left', () => {
    const g = new ScanGenerations();
    const a = g.begin();
    g.end();
    expect(g.isCurrent(a)).toBe(false);
    expect(g.goesOn(a, true, 5)).toBe(false);
  });

  it('a new scan ends the old one', () => {
    const g = new ScanGenerations();
    const a = g.begin();
    const b = g.begin();
    expect(b).not.toBe(a);
    expect(g.goesOn(a, true, 5)).toBe(false);
    expect(g.goesOn(b, true, 0)).toBe(true);
  });

  /**
   * The offscreen loop's shape (entrypoints/offscreen/main.ts `scanOcrLoop`): read a frame, check the generation, keep
   * the reading, and run the end-of-scan step only while still current. A stop, then a new scan while the old loop is
   * in a read, must leave exactly one loop reading and one end-of-scan step, the new scan's.
   */
  it('a stopped loop stops reading and never runs the end-of-scan step of the next scan', async () => {
    const g = new ScanGenerations();
    const shared = { active: false, queue: [] as string[], read: [] as string[], ends: [] as number[] };
    let reading = 0;
    let overlap = false;
    const tick = () => new Promise<void>((r) => setTimeout(r, 1));
    async function loop(gen: number): Promise<void> {
      while (g.goesOn(gen, shared.active, shared.queue.length)) {
        const frame = shared.queue.shift();
        if (!frame) {
          await tick();
          continue;
        }
        reading++;
        if (reading > 1) overlap = true;
        await tick();
        reading--;
        if (!g.isCurrent(gen)) return;
        shared.read.push(frame);
      }
      if (!g.isCurrent(gen)) return;
      shared.ends.push(gen);
    }
    function stop() {
      shared.active = false;
      g.end();
      shared.queue = [];
    }

    // Scan 1 starts with frames queued, and is stopped while its loop reads the first one.
    Object.assign(shared, { active: true, queue: ['a1', 'a2', 'a3'] });
    const first = g.begin();
    const done1 = loop(first);
    await Promise.resolve();
    stop();
    // Scan 2 waits for the old loop (as `scan-start` does), then starts its own.
    await done1;
    Object.assign(shared, { active: true, queue: ['b1', 'b2'] });
    const second = g.begin();
    const done2 = loop(second);
    shared.active = false;
    await done2;

    expect(shared.read).toEqual(['b1', 'b2']);
    expect(shared.ends).toEqual([second]);
    expect(overlap).toBe(false);
  });
});

describe('releaseCapture', () => {
  const fakeStream = () => {
    const tracks = [{ stopped: 0 }, { stopped: 0 }].map((t) => ({ ...t, stop: () => void t.stopped++, t }));
    return { tracks, stream: { getTracks: () => tracks } };
  };

  it('stops every track once and says so', () => {
    const { tracks, stream } = fakeStream();
    expect(releaseCapture(stream)).toBe(true);
    expect(tracks.map((t) => t.t.stopped)).toEqual([1, 1]);
  });

  it('does nothing without a stream, so a later release after an early one is harmless', () => {
    expect(releaseCapture(null)).toBe(false);
    expect(releaseCapture(undefined)).toBe(false);
  });
});
