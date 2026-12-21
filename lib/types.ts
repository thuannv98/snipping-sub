// Shared data contract (M1, extended in M2 with Cue.edited and Episode.cast, in M3 with CaptionStyle,
// Episode.retranslation and Episode.offsetMs). Declarations match "Hợp đồng dữ liệu dùng chung" in
// docs/HANDOFF.md exactly; only the comments are translated. Change it in a separate PR and notify the open tasks.

/** One subtitle line. Times are in seconds on the video's own clock (currentTime). */
export interface Cue {
  start: number;
  end: number;
  source: string; // original text read by OCR
  text?: string; // translation, absent right after scanning
  edited?: boolean; // the user corrected `text` by hand (B-06); translating again keeps it
}

/** One character of the episode, guessed by the model from the source text before translating (B-05). */
export interface CastMember {
  name: string; // as written in the source text
  gender?: 'male' | 'female' | 'unknown';
  role?: string; // rank or standing, e.g. elder, disciple, servant
}

/** How one character addresses another in Vietnamese, e.g. from "A" to "B": self "ta", other "ngươi". */
export interface CastAddress {
  from: string;
  to: string;
  relation?: string; // e.g. master and disciple
  self: string; // pronoun `from` uses for themself
  other: string; // pronoun `from` uses for `to`
}

/** Character table generated before translating, sent with every batch (B-05). */
export interface Cast {
  members: CastMember[];
  address: CastAddress[];
}

/** Subtitle region, as fractions 0..1 of the video element's box (not of the window). */
export interface RegionFrac {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** System font families the caption may use (C-11). Never a downloaded font: each maps to local font stacks. */
export type CaptionFont = 'system' | 'sans' | 'serif' | 'rounded' | 'mono';

/**
 * Position and look of the translated caption (C-11), stored per site like the region, with a built-in default.
 * Every size is a fraction of the video frame (the picture, not the window or the screen), so a small window,
 * fullscreen and an exported file give the same layout. Layout maths: lib/caption-layout.ts.
 */
export interface CaptionStyle {
  /**
   * Anchor of the caption block, as fractions 0..1 of the frame: `x` is the block's horizontal centre, `y` its bottom
   * edge (more lines grow upwards). Absent: just above the subtitle region (below it when there is no room), as before
   * C-11.
   */
  position?: { x: number; y: number };
  maxWidth: number; // widest line, as a fraction of the frame width
  fontSize: number; // as a fraction of the frame height
  font: CaptionFont;
  bold: boolean;
  color: string; // text colour, #rrggbb
  outlineColor: string; // #rrggbb
  outline: number; // outline thickness as a fraction of the font size; 0 = no outline
  background: string; // box colour, #rrggbb
  backgroundOpacity: number; // 0..1; 0 = no box
  align: 'left' | 'center' | 'right';
}

export interface Episode {
  key: string; // derived from the video URL, see A-03
  url: string;
  site: string; // origin, e.g. https://www.douyin.com
  /**
   * The page's title when the episode was scanned or imported (lib/episode-title.ts), shown in the popup's saved list.
   * Absent: the list shows the address. Stays on this machine: never sent to a provider, exported or logged.
   */
  title?: string;
  scannedAt: number; // ms
  videoSeconds: number; // span of video scanned
  scanRate: number; // measured real rate
  holes: Array<[number, number]>; // spans that were never painted on screen
  cues: Cue[];
  translation?: { provider: string; model: string; at: number; complete: boolean };
  cast?: Cast; // character table used by the last translation (B-05)
  /**
   * A retranslation still in progress or cut short (lib/job.ts). `cues`, `translation` and `cast` above stay the live
   * translation the overlay shows until this one finishes; then it replaces them and is removed.
   */
  retranslation?: { cues: Cue[]; translation?: Episode['translation']; cast?: Cast };
  /**
   * Timing offset in milliseconds, set by the user in the popup (lib/timing-offset.ts). Positive: every cue shows that
   * much later on the video clock; negative: earlier. Absent means 0. `cues` keep their own times: the offset is
   * applied when looking up the cue for the video time (overlay, dubbing) and when exporting a file. A rescan or an
   * import replaces the episode and with it the offset.
   */
  offsetMs?: number;
  /**
   * Video seconds the scan covered, from the first to the last clock report, and the video's length then (absent when
   * unknown). Absent on episodes scanned before these were recorded and on imported subtitle files. A scan starts
   * where the video is, and can end early (the clock jumped back, the page moved on): the popup says so once
   * (`isPartialScan` in lib/job.ts).
   */
  scanStart?: number;
  scanEnd?: number;
  duration?: number;
}

export type JobPhase = 'idle' | 'scanning' | 'translating' | 'ready' | 'error';

export interface JobState {
  phase: JobPhase;
  tabId?: number;
  episodeKey?: string;
  progress: number; // 0..1 within the current phase
  error?: { code: string; message: string };
}

export interface Settings {
  provider: 'gemini' | 'anthropic' | 'openai-compatible';
  model: string;
  baseUrl?: string;
  scanRate: 4 | 8; // default 8
  sourceLang: 'zh-Hans' | 'en';
  targetLang: 'vi';
  cueLeadSeconds: number; // show this much earlier than the scanned time, default 0.2
}
