import { describe, expect, it } from 'vitest';
import { EmptyReadWatch, SUSPICIOUS_EMPTY_READS, type EmptyWatchHooks } from '../../lib/ocr-backend';

/** A frame is its id; a reading is the text read ('' = nothing). */
type Frame = { id: number; changed: boolean };

/**
 * A fake reader whose WebGPU engine returns nothing (like ppu-paddle-ocr swallowing a detection error), and whose
 * WASM engine reads `T<id>`. `selfCheckFails` decides what the start-up check says when re-run.
 */
function fake(opts: { selfCheckFails?: boolean; switchFails?: boolean; gpuWorks?: boolean } = {}) {
  let gpu = true;
  const log: string[] = [];
  const hooks: EmptyWatchHooks<Frame, string> = {
    onGpu: () => gpu,
    isEmpty: (v) => v === '',
    selfCheck: async () => {
      log.push('selfCheck');
      return opts.selfCheckFails ? 'read "" where the image says "SUBTITLECHECK2468"' : undefined;
    },
    switchToWasm: async (reason) => {
      log.push(`switch: ${reason}`);
      if (opts.switchFails) return 'no WASM';
      gpu = false;
      return undefined;
    },
    reread: async (f) => {
      log.push(`reread ${f.id}`);
      return `T${f.id}`;
    },
  };
  const read = (f: Frame) => (gpu ? (opts.gpuWorks ? `T${f.id}` : '') : `T${f.id}`);
  return { hooks, log, read, onGpu: () => gpu };
}

async function run(n: number, f: ReturnType<typeof fake>, changed: (i: number) => boolean = () => true) {
  const watch = new EmptyReadWatch<Frame, string>();
  const used: Array<[number, string]> = [];
  const fatal: string[] = [];
  for (let i = 1; i <= n; i++) {
    const frame = { id: i, changed: changed(i) };
    const out = await watch.take(frame, f.read(frame), frame.changed, f.hooks);
    if (!out.ok) fatal.push(out.error);
    else for (const r of out.readings) used.push([r.frame.id, r.value]);
  }
  for (const r of watch.flush()) used.push([r.frame.id, r.value]);
  return { used, fatal };
}

describe('EmptyReadWatch: WebGPU reading nothing while the region keeps changing', () => {
  it('re-runs the self-check after N empty reads of changed frames; on failure moves to WASM and re-reads them', async () => {
    const f = fake({ selfCheckFails: true });
    const { used, fatal } = await run(SUSPICIOUS_EMPTY_READS + 3, f);
    expect(fatal).toEqual([]);
    expect(f.log.filter((l) => l === 'selfCheck')).toHaveLength(1);
    expect(f.log.find((l) => l.startsWith('switch'))).toMatch(
      new RegExp(`WebGPU read nothing on ${SUSPICIOUS_EMPTY_READS} changed frames in a row and failed the self-check`),
    );
    // Every frame is used exactly once, in order, and none with the empty GPU reading.
    expect(used.map(([id]) => id)).toEqual([...Array(SUSPICIOUS_EMPTY_READS + 3).keys()].map((i) => i + 1));
    expect(used.every(([id, v]) => v === `T${id}`)).toBe(true);
    expect(f.log.filter((l) => l.startsWith('reread'))).toHaveLength(SUSPICIOUS_EMPTY_READS);
  });

  it('a passing self-check keeps WebGPU and lets the empty readings through, in order', async () => {
    const f = fake();
    const { used } = await run(SUSPICIOUS_EMPTY_READS + 2, f);
    expect(f.onGpu()).toBe(true);
    expect(f.log).toEqual(['selfCheck']);
    expect(used.map(([id]) => id)).toEqual([...Array(SUSPICIOUS_EMPTY_READS + 2).keys()].map((i) => i + 1));
    expect(used.every(([, v]) => v === '')).toBe(true);
  });

  it('after a pass it waits for twice as many before checking again (a long stretch with no subtitles)', async () => {
    const f = fake();
    await run(SUSPICIOUS_EMPTY_READS * 3, f);
    expect(f.log).toEqual(['selfCheck', 'selfCheck']);
  });

  it('empty reads of unchanged (cadence) frames do not count; a reading with text resets the count', async () => {
    const f = fake();
    const { used } = await run(SUSPICIOUS_EMPTY_READS * 2, f, (i) => i % 4 === 0);
    expect(f.log).toEqual([]);
    expect(used).toHaveLength(SUSPICIOUS_EMPTY_READS * 2);

    const g = fake();
    const watch = new EmptyReadWatch<Frame, string>();
    for (let i = 1; i < SUSPICIOUS_EMPTY_READS * 3; i++) {
      const text = i % SUSPICIOUS_EMPTY_READS === 0 ? 'x' : '';
      await watch.take({ id: i, changed: true }, text, true, g.hooks);
    }
    expect(g.log).toEqual([]);
  });

  it('a WASM engine is never watched', async () => {
    const f = fake();
    f.hooks.onGpu = () => false;
    const { used } = await run(SUSPICIOUS_EMPTY_READS * 2, f);
    expect(f.log).toEqual([]);
    expect(used).toHaveLength(SUSPICIOUS_EMPTY_READS * 2);
  });

  it('a WASM rebuild that fails ends the scan like a thrown error', async () => {
    const f = fake({ selfCheckFails: true, switchFails: true });
    const { fatal } = await run(SUSPICIOUS_EMPTY_READS, f);
    expect(fatal).toHaveLength(1);
    expect(fatal[0]).toMatch(/could not restart on WASM: no WASM/);
  });

  it('a frame that cannot be read again on WASM is dropped, the others are kept', async () => {
    const f = fake({ selfCheckFails: true });
    f.hooks.reread = async (fr) => (fr.id === 2 ? undefined : `T${fr.id}`);
    const { used } = await run(SUSPICIOUS_EMPTY_READS, f);
    expect(used.map(([id]) => id)).toEqual(
      [...Array(SUSPICIOUS_EMPTY_READS).keys()].map((i) => i + 1).filter((i) => i !== 2),
    );
  });
});
