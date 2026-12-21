// Control scan (B-01): a slow, exhaustive scan used only to count the lines a normal scan misses.
//
// It plays the video at 1x and snaps the subtitle region every CONTROL_SNAP_MS whether or not it changed, so it
// should catch every line the region shows. Its result is kept apart from the episodes:
//
//   control:<episodeKey>   ControlScan
//
// The `control:` prefix is not `episode:`, so the store's listing, eviction and the overlay never see it, and nothing
// here is ever sent for translation. At most MAX_CONTROL_SCANS are kept (the oldest goes first).
//
// `controlReport` compares a normal episode against the control scan of the same video with `compareTimed` from
// lib/recall.ts. Pure apart from the store, which goes through the StorageArea interface so tests use MemoryStorage.

import type { MessageKey } from './i18n';
import { compareTimed, shortCount, type TimedLine } from './recall';
import type { StorageArea } from './store';
import type { Cue, Episode } from './types';

/** Snap interval of a control scan, in ms (1x, so also video ms). */
export const CONTROL_SNAP_MS = 100;
/** Default length of a control scan, in video seconds. The human test asks for a 3 to 5 minute stretch. */
export const CONTROL_DEFAULT_SECONDS = 240;
export const CONTROL_MIN_SECONDS = 10;
export const CONTROL_MAX_SECONDS = 1800;
/** Control scans kept, one per video. */
export const MAX_CONTROL_SCANS = 5;

const PREFIX = 'control:';

export interface ControlScan {
  /** Episode key of the video (`episodeKey(url)`). */
  key: string;
  url: string;
  scannedAt: number;
  /** Video clock at the first and last report of the scan (seconds). */
  videoStart: number;
  videoEnd: number;
  /** Measured real rate (about 1). */
  scanRate: number;
  snapMs: number;
  /** Frames sent to OCR. */
  frames?: number;
  /** Logos learned during the control scan, stripped out of its lines when comparing (C-05). */
  logos?: string[];
  cues: Cue[];
}

/** Clamp a requested control scan length to CONTROL_MIN_SECONDS..CONTROL_MAX_SECONDS. Bad input gives the default. */
export function controlSeconds(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return CONTROL_DEFAULT_SECONDS;
  return Math.round(Math.min(CONTROL_MAX_SECONDS, Math.max(CONTROL_MIN_SECONDS, n)));
}

export interface ControlStore {
  get(key: string): Promise<ControlScan | undefined>;
  /** Saves under `scan.key`, replacing an earlier control scan of the same video, then evicts beyond the cap. */
  put(scan: ControlScan): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createControlStore(area: StorageArea, max = MAX_CONTROL_SCANS): ControlStore {
  return {
    async get(key) {
      const item = PREFIX + key;
      return (await area.get(item))[item] as ControlScan | undefined;
    },
    async put(scan) {
      if (!scan.key) throw new Error('Control scan has no key');
      await area.set({ [PREFIX + scan.key]: scan });
      const all = await area.get(null);
      const others = Object.entries(all)
        .filter(([k]) => k.startsWith(PREFIX) && k !== PREFIX + scan.key)
        .map(([k, v]) => ({ k, at: (v as ControlScan).scannedAt ?? 0 }))
        .sort((a, b) => a.at - b.at);
      const excess = others.length + 1 - max;
      if (excess > 0) await area.remove(others.slice(0, excess).map((o) => o.k));
    },
    async delete(key) {
      await area.remove(PREFIX + key);
    },
  };
}

/** A missed line, with its time in the video. */
export interface MissedLine {
  start: number;
  text: string;
}

export interface ControlReport {
  /** Video span compared, from the control scan [from, to] (seconds). */
  window: [number, number];
  found: number;
  total: number;
  /** found / total, 0..100 rounded to 0.1. 100 when the control scan has no line. */
  percent: number;
  missed: MissedLine[];
  /** Missed lines 1 to 2 characters long. */
  missedShort: number;
  /** Lines of the episode in the window that the control scan does not have (noise, or misreadings). */
  extra: MissedLine[];
  /**
   * The episode's lines do not reach one end of the window: its scan probably started later or stopped earlier than
   * the control scan, so lines missed near that end may only be outside its span.
   */
  partialCoverage: boolean;
}

/** Slack (seconds) before the coverage of the episode is flagged as partial. */
const COVERAGE_SLACK = 10;

const timed = (cues: readonly Cue[]): TimedLine[] => cues.map((c) => ({ start: c.start, end: c.end, text: c.source }));

/** Compares the episode's scanned lines with the control scan of the same video, over the control scan's span. */
export function controlReport(control: ControlScan, episode: Episode): ControlReport {
  const window: [number, number] = [control.videoStart, control.videoEnd];
  const r = compareTimed(timed(control.cues), timed(episode.cues), { window, logos: control.logos });
  const line = (x: TimedLine): MissedLine => ({ start: x.start, text: x.text });
  const starts = episode.cues.map((c) => c.start);
  const ends = episode.cues.map((c) => c.end);
  const first = starts.length ? Math.min(...starts) : Infinity;
  const last = ends.length ? Math.max(...ends) : -Infinity;
  const firstControl = control.cues.length ? Math.min(...control.cues.map((c) => c.start)) : window[0];
  const lastControl = control.cues.length ? Math.max(...control.cues.map((c) => c.end)) : window[1];
  return {
    window,
    found: r.found,
    total: r.total,
    percent: r.total ? Math.round((r.found / r.total) * 1000) / 10 : 100,
    missed: r.missed.map(line),
    missedShort: shortCount(r.missed),
    extra: r.extra.map(line),
    partialCoverage: first > firstControl + COVERAGE_SLACK || last < lastControl - COVERAGE_SLACK,
  };
}

/** `m:ss.s`, the format of the scan reports in `fixtures/`. */
export function formatVideoTime(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  const m = Math.floor(tenths / 600);
  return `${m}:${((tenths - m * 600) / 10).toFixed(1).padStart(4, '0')}`;
}

/** The comparison as text lines for the popup, through `tr` (`t` from lib/i18n.ts). Missed and extra lines are listed in full. */
export function formatControlReport(r: ControlReport, tr: (key: MessageKey, ...subs: string[]) => string): string {
  const item = (x: MissedLine) => `  ${formatVideoTime(x.start)} ${x.text}`;
  const lines = [
    tr(
      'controlSummary',
      formatVideoTime(r.window[0]),
      formatVideoTime(r.window[1]),
      String(r.found),
      String(r.total),
      String(r.percent),
    ),
  ];
  if (r.missed.length)
    lines.push(tr('controlMissed', String(r.missed.length), String(r.missedShort)), ...r.missed.map(item));
  if (r.extra.length) lines.push(tr('controlExtra', String(r.extra.length)), ...r.extra.map(item));
  if (r.partialCoverage) lines.push(tr('controlPartial'));
  return lines.join('\n');
}
