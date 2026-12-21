// Subtitle files: export an episode's cues as SRT or WebVTT, and read SRT or WebVTT back into cues, so a translated
// episode is not locked inside the extension. Pure functions; the popup does the file picking and downloading.
//
// Writing aims at files every common player opens: LF line endings, a numbered SRT block per cue, a bare `WEBVTT`
// header, no styling. Reading is tolerant: BOM, CRLF, missing SRT indices, VTT NOTE/STYLE/REGION blocks, cue
// settings after the timing, and tags are all accepted.

import { episodeKey } from './store';
import { sanitizeOffsetMs } from './timing-offset';
import type { Cue, Episode } from './types';

export type SubtitleFormat = 'srt' | 'vtt';

/** What each exported cue carries: the translation, the scanned source text, or both (translation first). */
export type SubtitleContent = 'translation' | 'source' | 'both';

export const SUBTITLE_FORMATS: readonly SubtitleFormat[] = ['srt', 'vtt'];
export const SUBTITLE_CONTENTS: readonly SubtitleContent[] = ['translation', 'source', 'both'];

export const SUBTITLE_MIME: Record<SubtitleFormat, string> = {
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
};

/** Shortest cue written. A zero-length or reversed cue (end <= start) is stretched to this. */
export const MIN_CUE_MS = 500;

/** Provider label of an episode whose translation came from an imported file. */
export const IMPORT_PROVIDER = 'import';

/** Largest file the popup reads. A two-hour film is a few hundred KB, so this is generous. */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

// ---------- Timestamps ----------

/** Whole milliseconds of `seconds`, never negative. NaN and infinities read as 0. */
function toMs(seconds: number): number {
  return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

/** `HH:MM:SS` plus `sep` and milliseconds. Rounding happens once, on the total, so ms never reads 1000. */
function formatMs(totalMs: number, sep: ',' | '.'): string {
  const ms = totalMs % 1000;
  const s = Math.floor(totalMs / 1000);
  return `${pad(Math.floor(s / 3600), 2)}:${pad(Math.floor(s / 60) % 60, 2)}:${pad(s % 60, 2)}${sep}${pad(ms, 3)}`;
}

/** SRT timestamp, `HH:MM:SS,mmm`. */
export function formatSrtTime(seconds: number): string {
  return formatMs(toMs(seconds), ',');
}

/** WebVTT timestamp, `HH:MM:SS.mmm` (hours always written, which every reader accepts). */
export function formatVttTime(seconds: number): string {
  return formatMs(toMs(seconds), '.');
}

/**
 * Seconds of a timestamp in either format: `HH:MM:SS,mmm`, `HH:MM:SS.mmm`, `MM:SS.mmm`, with one to three
 * fraction digits or none. Undefined when it is not a timestamp.
 */
export function parseTimestamp(raw: string): number | undefined {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
  if (!m) return undefined;
  const [, h = '0', min, sec, frac = '0'] = m;
  if (Number(min) > 59 || Number(sec) > 59) return undefined;
  const ms = Number(frac.padEnd(3, '0'));
  return Number(h) * 3600 + Number(min) * 60 + Number(sec) + ms / 1000;
}

// ---------- Writing ----------

export interface SerializeOptions {
  format: SubtitleFormat;
  content: SubtitleContent;
  /** The episode's timing offset (`Episode.offsetMs`, lib/timing-offset.ts), added to every time. Default 0. */
  offsetMs?: number;
}

/**
 * One cue's text made safe for the file: no blank lines (a blank line ends a cue in both formats), no `-->` (it
 * would read as a timing line; it becomes an arrow character), and no markup. VTT gets HTML entities; SRT has no
 * escape, so angle brackets and the `{\...}` override braces some players honour become look-alike characters.
 * SRT text that the reader would decode as an entity ("&amp;", "&lt;3", "&#39;") gets its `&` written as `&amp;`,
 * so it reads back unchanged; a bare `&` ("Tom & Jerry"), the usual case, is written as is.
 */
export function safeCueText(text: string, format: SubtitleFormat): string {
  let out = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l)
    .join('\n')
    .replace(/-->/g, '→');
  if (format === 'vtt') out = out.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  else
    out = out
      .replace(/</g, '‹')
      .replace(/>/g, '›')
      .replace(/\{\\/g, '{ \\')
      .replace(ENTITY, (whole) => (decodeEntity(whole) === whole ? whole : `&amp;${whole.slice(1)}`));
  return out;
}

function cueBody(cue: Cue, content: SubtitleContent): string {
  const text = cue.text?.trim() ?? '';
  const source = cue.source?.trim() ?? '';
  if (content === 'translation') return text;
  if (content === 'source') return source;
  return [text, source].filter((s) => s).join('\n');
}

interface TimedText {
  startMs: number;
  endMs: number;
  body: string;
}

/**
 * The cues to write, in time order, with sane times. A cue with nothing to show for `content` is skipped (in
 * translation mode: no translation yet, or '' for a line that is not dialogue). A cue that ends before it starts is
 * stretched to MIN_CUE_MS. A cue that runs into the next one is cut back to where the next starts, so OCR timing
 * jitter does not stack two lines on screen, unless that would leave it shorter than MIN_CUE_MS.
 *
 * `offsetMs` (the episode's timing offset) is added to both times after that stretch. A start pushed below 0 is
 * clamped to 0; a cue that then ends at or before 0 is left out, as it would never show.
 */
export function timedCues(
  cues: readonly Cue[],
  content: SubtitleContent,
  format: SubtitleFormat,
  offsetMs = 0,
): TimedText[] {
  const shift = sanitizeOffsetMs(offsetMs);
  const out = cues
    .map((cue, i) => ({ cue, i, body: safeCueText(cueBody(cue, content), format) }))
    .filter((x) => x.body)
    .map(({ cue, i, body }) => {
      const startMs = toMs(cue.start);
      const endMs = toMs(cue.end);
      const end = (endMs > startMs ? endMs : startMs + MIN_CUE_MS) + shift;
      return { i, startMs: Math.max(0, startMs + shift), endMs: end, body };
    })
    .filter((x) => x.endMs > 0)
    .sort((a, b) => a.startMs - b.startMs || a.i - b.i);
  for (let k = 0; k + 1 < out.length; k++) {
    const cur = out[k]!;
    const nextStart = out[k + 1]!.startMs;
    if (cur.endMs > nextStart && nextStart - cur.startMs >= MIN_CUE_MS) cur.endMs = nextStart;
  }
  return out.map(({ startMs, endMs, body }) => ({ startMs, endMs, body }));
}

/** The whole file as text: LF line endings, ending in one newline. A file with no cue is still valid. */
export function serializeCues(cues: readonly Cue[], opts: SerializeOptions): string {
  const items = timedCues(cues, opts.content, opts.format, opts.offsetMs);
  if (opts.format === 'vtt') {
    const blocks = items.map((c) => `${formatMs(c.startMs, '.')} --> ${formatMs(c.endMs, '.')}\n${c.body}`);
    return ['WEBVTT', ...blocks].join('\n\n') + '\n';
  }
  const blocks = items.map((c, k) => `${k + 1}\n${formatMs(c.startMs, ',')} --> ${formatMs(c.endMs, ',')}\n${c.body}`);
  return blocks.length ? blocks.join('\n\n') + '\n' : '';
}

/** How many cues `serializeCues` would write. A negative `offsetMs` may leave out cues it pushes before 0. */
export function exportableCount(cues: readonly Cue[], content: SubtitleContent, offsetMs = 0): number {
  if (sanitizeOffsetMs(offsetMs) < 0) return timedCues(cues, content, 'srt', offsetMs).length;
  return cues.filter((c) => cueBody(c, content)).length;
}

// ---------- Reading ----------

export interface ParsedCue {
  start: number;
  end: number;
  text: string;
}

export interface ParsedSubtitles {
  format: SubtitleFormat;
  cues: ParsedCue[];
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lrm: '',
  rlm: '',
};

const ENTITY = /&(?:#x[0-9a-f]+|#\d+|[a-z]+);/gi;

/** The character an entity (`&amp;`, `&#39;`, `&#x42;`) stands for, or the entity itself when it is unknown. */
function decodeEntity(whole: string): string {
  const name = whole.slice(1, -1);
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  }
  return ENTITIES[name.toLowerCase()] ?? whole;
}

/**
 * Cue text without tags (`<i>`, `<c.x>`, `<00:01.000>`, `<font ...>`) or entities, and in SRT without ASS override
 * blocks (`{\an8}`). Overrides are an SRT convention only; WebVTT has no such markup, so there `{\...}` is text.
 * Entities are decoded in both: converted SRT files often carry `&amp;`, and safeCueText writes SRT to match.
 */
export function stripCueMarkup(text: string, format: SubtitleFormat = 'srt'): string {
  const out = text.replace(/<[^>\n]*>/g, '');
  return (format === 'srt' ? out.replace(/\{\\[^}\n]*\}/g, '') : out).replace(ENTITY, decodeEntity);
}

// Spaces around the arrow are required by both formats, but some SRT writers leave them out.
const TIMING = /^\s*(\S+?)\s*-->\s*(\S+)/;

/** Start and end of a timing line, or undefined when the line is not one or a timestamp is unreadable. */
function readTiming(line: string): { start: number; end: number } | undefined {
  const m = TIMING.exec(line);
  const start = m ? parseTimestamp(m[1]!) : undefined;
  const end = m ? parseTimestamp(m[2]!) : undefined;
  return start === undefined || end === undefined ? undefined : { start, end };
}

/**
 * Cues of an SRT or WebVTT file, in time order. The format is WebVTT when the text starts with `WEBVTT`, SRT
 * otherwise; both are read the same tolerant way. Blocks without a timing line (headers, NOTE, STYLE, REGION, stray
 * text) are skipped, as are cues with an unreadable timing or no text left after removing markup. A cue that ends
 * at or before its start is shown for MIN_CUE_MS from its start, as export writes it (the overlay drops cues of zero
 * length, so it would never show). Cues missing the blank line between them are still split at each
 * timing line.
 */
export function parseSubtitles(raw: string): ParsedSubtitles {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const format: SubtitleFormat = /^WEBVTT(?:[ \t\n]|$)/.test(text) ? 'vtt' : 'srt';
  const cues: ParsedCue[] = [];
  for (const block of text.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0]?.trim() ?? '')) continue;
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    // A file missing the blank line between cues runs them together: every later line that is a readable timing
    // starts another cue.
    const starts = [at];
    for (let i = at + 1; i < lines.length; i++) if (readTiming(lines[i]!)) starts.push(i);
    for (let k = 0; k < starts.length; k++) {
      const timing = readTiming(lines[starts[k]!]!);
      if (!timing) continue;
      let stop = starts[k + 1] ?? lines.length;
      // The line before the next timing is that cue's index (SRT) or identifier (VTT, any text), unless it is the only
      // text this cue has.
      if (stop < lines.length && stop - 1 > starts[k]! + 1) {
        if (format === 'vtt' || /^\s*\d+\s*$/.test(lines[stop - 1]!)) stop--;
      }
      const body = stripCueMarkup(lines.slice(starts[k]! + 1, stop).join('\n'), format)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l)
        .join('\n');
      if (!body) continue;
      const end = timing.end > timing.start ? timing.end : timing.start + MIN_CUE_MS / 1000;
      cues.push({ start: timing.start, end, text: body });
    }
  }
  cues.sort((a, b) => a.start - b.start);
  return { format, cues };
}

// ---------- Episodes ----------

/**
 * The episode for `url` holding the imported cues as a complete translation: `text` from the file, `source` empty,
 * provider IMPORT_PROVIDER and the file format as the model. The job reads it as fully translated, so the main
 * button shows it without scanning. Throws TypeError for a URL that is not absolute.
 */
export function importedEpisode(url: string, parsed: ParsedSubtitles, now: number, title?: string): Episode {
  const cues: Cue[] = parsed.cues.map((c) => ({ start: c.start, end: c.end, source: '', text: c.text }));
  return {
    key: episodeKey(url),
    url,
    site: new URL(url).origin,
    ...(title ? { title } : {}),
    scannedAt: now,
    videoSeconds: cues.reduce((m, c) => Math.max(m, c.end), 0),
    scanRate: 0,
    holes: [],
    cues,
    translation: { provider: IMPORT_PROVIDER, model: parsed.format, at: now, complete: true },
  };
}

/** Whether the episode's translation came from an imported file. */
export function isImported(episode: Episode | undefined): boolean {
  return episode?.translation?.provider === IMPORT_PROVIDER;
}

// ---------- File name ----------

const SUFFIX: Record<SubtitleContent, string> = {
  translation: 'vi',
  source: 'source',
  both: 'bilingual',
};

/** Most code points kept from the title or host. */
const MAX_NAME_LENGTH = 60;

/** Windows device names that cannot be a file name, whatever the extension. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

/** `name` reduced to characters every file system accepts: no path separators, controls or `<>:"|?*`. */
function cleanNamePart(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ');
  return [...cleaned.trim()]
    .slice(0, MAX_NAME_LENGTH)
    .join('')
    .replace(/^[\s.]+|[\s.]+$/g, '');
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

export interface FileNameInput {
  /** Page title, when known. */
  title?: string;
  /** Page URL, used when there is no usable title. */
  url?: string;
  format: SubtitleFormat;
  content: SubtitleContent;
  /** The date written into the name (local time). */
  date: Date;
}

/**
 * A download name such as `Tên phim 2026-12-19.vi.srt`: the page title (or the URL's host, or `subtitles`), the
 * date, what the file holds and the format. Never contains a path character.
 */
export function subtitleFileName({ title, url, format, content, date }: FileNameInput): string {
  let base = cleanNamePart(title ?? '') || cleanNamePart(hostOf(url)) || 'subtitles';
  if (RESERVED.test(base)) base = `_${base}`;
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)}`;
  return `${base} ${day}.${SUFFIX[content]}.${format}`;
}
