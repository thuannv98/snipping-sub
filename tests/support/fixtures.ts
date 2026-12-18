import { readFileSync } from 'node:fs';

/**
 * Reader for the scan reports in `fixtures/scan-*.txt`, as copied from the M0 popup ("Chép kết quả quét").
 *
 * A file holds several runs separated by a line of `=`. Each run starts with a header block (rate, timing, the
 * comparison against the baseline run), then one tab-separated line per caption: start, end, read count, text.
 * Times are written as `m:ss.s`.
 */

export interface FixtureCaption {
  start: number;
  end: number;
  reads: number;
  text: string;
}

export interface FixtureLine {
  start: number;
  text: string;
}

/** The comparison block the popup printed for this run ("SO VỚI LẦN QUÉT ..."). */
export interface FixtureComparison {
  baselineRate: number;
  found: number;
  total: number;
  /** Count from the "Bị sót N câu" line; the list below it was cut to the first 15. */
  missedCount: number;
  missed: FixtureLine[];
  /** Count from the "Có thêm N câu" line; the list below it was cut to the first 8. */
  extraCount: number;
  extra: FixtureLine[];
}

export interface FixtureRun {
  rate: number;
  /** Caption count stated in the header. */
  declaredCount: number;
  videoSeconds: number;
  header: string[];
  comparison?: FixtureComparison;
  captions: FixtureCaption[];
}

const TIME = String.raw`(\d+):(\d+(?:\.\d+)?)`;
const CAPTION_LINE = new RegExp(`^${TIME}\\t${TIME}\\t(\\d+)\\t(.*)$`);
const RUN_HEADER = /^QUÉT XONG ở (\d+(?:\.\d+)?)x.*: (\d+) câu trong (\d+) giây video$/;
const COMPARISON = /^SO VỚI LẦN QUÉT (\d+(?:\.\d+)?)x \((\d+) câu\): bắt được (\d+)\/(\d+)/;
const LISTED_LINE = /^ {2}(\d+(?:\.\d+)?)s (.*)$/;

const seconds = (m: string, s: string) => Number(m) * 60 + Number(s);

export function parseScanFixture(content: string): FixtureRun[] {
  const runs: FixtureRun[] = [];
  for (const block of content.split(/^=+$/m)) {
    const lines = block.split('\n').map((l) => l.replace(/\r$/, ''));
    const header: string[] = [];
    const captions: FixtureCaption[] = [];
    let comparison: FixtureComparison | undefined;
    let list: FixtureLine[] | null = null;
    for (const line of lines) {
      const c = CAPTION_LINE.exec(line);
      if (c) {
        captions.push({ start: seconds(c[1]!, c[2]!), end: seconds(c[3]!, c[4]!), reads: Number(c[5]), text: c[6]! });
        continue;
      }
      if (!line.trim()) continue;
      header.push(line);
      const cmp = COMPARISON.exec(line);
      if (cmp) {
        comparison = {
          baselineRate: Number(cmp[1]),
          found: Number(cmp[3]),
          total: Number(cmp[4]),
          missedCount: 0,
          missed: [],
          extraCount: 0,
          extra: [],
        };
        continue;
      }
      const missed = /^Bị sót (\d+) câu:$/.exec(line);
      if (missed && comparison) {
        comparison.missedCount = Number(missed[1]);
        list = comparison.missed;
        continue;
      }
      const extra = /^Có thêm (\d+) câu/.exec(line);
      if (extra && comparison) {
        comparison.extraCount = Number(extra[1]);
        list = comparison.extra;
        continue;
      }
      const listed = LISTED_LINE.exec(line);
      if (listed && list) list.push({ start: Number(listed[1]), text: listed[2]! });
      else list = null;
    }
    const top = RUN_HEADER.exec(header[0] ?? '');
    if (!top) {
      if (captions.length) throw new Error(`Run without a "QUÉT XONG" header: ${header[0] ?? captions[0]!.text}`);
      continue;
    }
    runs.push({
      rate: Number(top[1]),
      declaredCount: Number(top[2]),
      videoSeconds: Number(top[3]),
      header,
      comparison,
      captions,
    });
  }
  return runs;
}

/** Read and parse a file in `fixtures/` by name. */
export function loadScanFixture(name: string): FixtureRun[] {
  return parseScanFixture(readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8'));
}

/** The run scanned at `rate`; throws if the file has none or several. */
export function runAt(runs: FixtureRun[], rate: number): FixtureRun {
  const found = runs.filter((r) => r.rate === rate);
  if (found.length !== 1) throw new Error(`Expected one run at ${rate}x, found ${found.length}`);
  return found[0]!;
}
