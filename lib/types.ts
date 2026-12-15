// Shared data contract for M1. Declarations match "Hợp đồng dữ liệu dùng chung" in docs/HANDOFF.md exactly;
// only the comments are translated. Change it in a separate PR and notify the open tasks.

/** One subtitle line. Times are in seconds on the video's own clock (currentTime). */
export interface Cue {
  start: number;
  end: number;
  source: string; // original text read by OCR
  text?: string; // translation, absent right after scanning
}

/** Subtitle region, as fractions 0..1 of the video element's box (not of the window). */
export interface RegionFrac {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Episode {
  key: string; // derived from the video URL, see A-03
  url: string;
  site: string; // origin, e.g. https://www.douyin.com
  scannedAt: number; // ms
  videoSeconds: number; // span of video scanned
  scanRate: number; // measured real rate
  holes: Array<[number, number]>; // spans that were never painted on screen
  cues: Cue[];
  translation?: { provider: string; model: string; at: number; complete: boolean };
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
