import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { refineByBand } from '../../lib/band';
import { CaptionBuilder, readingText } from '../../lib/captions';
import { compareToBaseline } from '../../lib/recall';
import { WatermarkFilter } from '../../lib/watermark';
import { loadScanFixture } from '../support/fixtures';
import { syntheticReadings, type SyntheticReading } from '../support/synthetic-readings';

/*
 * No behaviour change in A-02: the golden files were produced by a verbatim copy of the pre-A-02 code
 * (closeCaption, sameCaption, feedReading and refineByBand from entrypoints/offscreen/main.ts at d596d6e, and the
 * matching in describeScan from entrypoints/popup/main.ts), run on the same synthetic readings. Captions are stored
 * as a hash of their JSON to keep the files small; counts and band values are kept in clear for debugging.
 *
 * A-09 changed one rule on purpose: on a vote tie, a shorter reading wins when it is the longer one with characters
 * deleted (voteText in lib/captions.ts). That changed the text of some captions in 14 scan cases, so their caption
 * hashes were regenerated. Counts, band values and segments dropped by the band did not change, nor did the recall
 * cases. The A-09 noise filter (lib/denoise.ts) is a separate step and is not applied here.
 *
 * After the first Douyin run, the vote tie rule was narrowed (the shorter reading wins only when the longer has
 * characters inserted in the middle). Text changed in some scan cases, so their hashes were regenerated; counts did
 * not change.
 *
 * Then the watermarks learned over the scan were dropped from the readings before the band filter rebuilds the lines
 * (WatermarkFilter.isWatermark). In the cases with the watermark filter on, the final line count fell (152 to 105 in
 * the worst case, mostly stray characters and watermark text glued to lines) while every line of the baseline was
 * still found, checked with compareToBaseline at the time. First-pass counts did not change.
 *
 * To regenerate after another deliberate change: UPDATE_GOLDEN=1 npx vitest run tests/unit/legacy-equivalence.test.ts
 */

interface ScanCase {
  input: {
    file: string;
    rate: number;
    seed: number;
    step: number;
    watermark: boolean;
    dropWatermark: boolean;
    firstCaptions?: number;
  };
  firstPass: { count: number; sha: string };
  final: { count: number; sha: string };
  droppedByBand: number;
  band: { centre: number; tol: number } | null;
  full?: unknown;
}

interface RecallCase {
  file: string;
  baselineRate: number;
  rate: number;
  found: number;
  missed: string[];
  extra: string[];
}

const golden = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./golden/${name}`, import.meta.url), 'utf8')) as T;
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);

/** Same steps as scanOcrLoop in entrypoints/offscreen/main.ts, without OCR and without the noise filter. */
function runScan(readings: SyntheticReading[], videoEnd: number, dropWatermark: boolean) {
  const lines = new CaptionBuilder();
  const watermark = new WatermarkFilter();
  for (const r of readings) {
    const kept = dropWatermark ? watermark.filter(r.items).kept : r.items;
    lines.feed(readingText(kept), r.vt);
  }
  const firstPass = lines.close(videoEnd);
  const clean = dropWatermark
    ? readings.map((r) => ({ ...r, items: r.items.filter((it) => !watermark.isWatermark(it.text)) }))
    : readings;
  const band = refineByBand(clean, videoEnd);
  return { firstPass, captions: band ? band.captions : firstPass, dropped: band?.dropped ?? 0, band };
}

describe('same output as the pre-A-02 code', () => {
  const cases = golden<ScanCase[]>('legacy-scan.json');
  const update = !!process.env.UPDATE_GOLDEN;
  afterAll(() => {
    if (update)
      writeFileSync(new URL('./golden/legacy-scan.json', import.meta.url), JSON.stringify(cases, null, 2) + '\n');
  });

  it.each(cases.map((c) => [JSON.stringify(c.input), c] as const))('scan %s', (_name, c) => {
    const { file, rate, firstCaptions, ...p } = c.input;
    const run = loadScanFixture(file).find((r) => r.rate === rate)!;
    const readings = syntheticReadings(firstCaptions ? run.captions.slice(0, firstCaptions) : run.captions, p);
    const videoEnd = firstCaptions ? readings[readings.length - 1]!.vt : readings[readings.length - 1]!.vt + 0.05;
    const out = runScan(readings, videoEnd, p.dropWatermark);
    if (update) {
      const counts = [c.firstPass.count, c.final.count];
      c.firstPass = { count: out.firstPass.length, sha: hash(out.firstPass) };
      c.final = { count: out.captions.length, sha: hash(out.captions) };
      c.droppedByBand = out.dropped;
      c.band = out.band && { centre: out.band.centre, tol: out.band.tolerance };
      if (c.full) c.full = out.captions;
      // Counts are reported, not silently rewritten: a change in count is worth a look.
      if (counts[0] !== c.firstPass.count || counts[1] !== c.final.count)
        console.warn(`count changed for ${_name}: ${counts.join('/')} -> ${c.firstPass.count}/${c.final.count}`);
      return;
    }
    expect({ count: out.firstPass.length, sha: hash(out.firstPass) }).toEqual(c.firstPass);
    expect({ count: out.captions.length, sha: hash(out.captions) }).toEqual(c.final);
    expect(out.dropped).toBe(c.droppedByBand);
    expect(out.band && { centre: out.band.centre, tol: out.band.tolerance }).toEqual(c.band);
    if (c.full) expect(out.captions).toEqual(c.full);
  });

  it.each(golden<RecallCase[]>('legacy-recall.json').map((c) => [c.file, c.baselineRate, c.rate, c] as const))(
    'recall %s, baseline %dx, scan %dx',
    (file, baselineRate, rate, c) => {
      const runs = loadScanFixture(file);
      const baseline = runs.find((r) => r.rate === baselineRate)!.captions;
      const scan = runs.find((r) => r.rate === rate)!.captions;
      const got = compareToBaseline(baseline, scan);
      expect({ found: got.found, missed: got.missed.map((m) => m.text), extra: got.extra.map((m) => m.text) }).toEqual({
        found: c.found,
        missed: c.missed,
        extra: c.extra,
      });
    },
  );
});
