// User glossary: fixed Vietnamese renderings for names and recurring terms, so they come out the same in every batch
// and every episode of a series. Deterministic and in the user's hands, unlike the guessed character table (B-05).
//
// Text form, one entry per line, as the user types or pastes it in the popup:
//
//   云梦 = Vân Mộng
//   云梦 = Vân Mộng # tên nam chính
//
// The separator may be `=`, `＝`, `=>`, `->`, `→`, `⇒` or a tab (the first one on the line counts); `#` or `＃` starts a
// note. Blank lines and lines starting with `#` are skipped. A source term given twice keeps its last line.
//
// Each translation call gets only the entries whose source term occurs in the lines it asks to translate (`selectGlossary`),
// so the prompt stays small whatever the glossary's size. After the run, `checkGlossary` lists the lines whose source
// holds a term but whose translation lacks its rendering.
//
// Matching. Source side: NFKC (full-width Latin and digits become ASCII), lower case, spaces between Han characters
// dropped (OCR sometimes reads a gap). Translation side: NFC and lower case only. Case is ignored because a rendering
// may open a sentence or not ("sư phụ", "Sư phụ"). Diacritics are not ignored: in Vietnamese they tell words apart
// (Mộng and Mong are different names), so a rendering written without them is a miss. A rendering must stand as whole
// words: "Lan" is not found inside "Lang". When two terms overlap in a line (云梦 inside 云梦泽), the longer one claims
// the place and the shorter is not required there.
//
// Pure: no chrome, no fetch.

/** One glossary entry: the source term as it appears in the subtitles, and the Vietnamese to use for it. */
export interface GlossaryEntry {
  source: string;
  target: string;
  /** The user's own note (e.g. "tên nam chính"), sent along to help the model. */
  note?: string;
}

/** Most entries in one glossary. */
export const GLOSSARY_MAX_ENTRIES = 300;
/** Longest text form of one glossary, in characters (about 300 entries of a name, a rendering and a short note). */
export const GLOSSARY_MAX_CHARS = 20_000;
/** Longest source term. Names and terms are a few characters; this leaves room for a short phrase. */
export const GLOSSARY_MAX_SOURCE = 32;
/** Longest rendering. */
export const GLOSSARY_MAX_TARGET = 64;
/** Longest note. */
export const GLOSSARY_MAX_NOTE = 80;
/** Most entries sent with one call; the most frequent in the call's lines win. */
export const GLOSSARY_MAX_PER_CALL = 60;

/** Fixed text in front of the entries in every call that carries some. Tests pin it. */
export const GLOSSARY_HEADER =
  'GLOSSARY (set by the user): wherever a source term on the left appears in a line, translate it exactly as the ' +
  'Vietnamese on the right, with the same spelling and diacritics. These renderings override every other rule in ' +
  'this message, including the character table above if there is one. A note in brackets is only a hint. If a term ' +
  'is part of a longer word whose meaning is different, translate the longer word.';

export type GlossaryIssueKind =
  | 'no-separator'
  | 'empty-source'
  | 'empty-target'
  | 'long-source'
  | 'long-target'
  | 'long-note'
  | 'han-target'
  | 'duplicate'
  | 'too-many'
  | 'too-long';

export interface GlossaryIssue {
  /** 1-based line of the text form; 0 for the text as a whole (`too-many`, `too-long`). */
  line: number;
  kind: GlossaryIssueKind;
  /** Errors block saving; a warning (`duplicate`) does not. */
  severity: 'error' | 'warning';
}

export interface ParsedGlossary {
  /** The valid entries, a repeated source term keeping its last line, in order of first appearance. */
  entries: GlossaryEntry[];
  issues: GlossaryIssue[];
  /** No error: the entries may be saved. */
  ok: boolean;
}

/** Separators between source and rendering, longest first so `=>` is not read as `=`. */
const SEPARATOR = /\t|=>|->|→|⇒|＝|=/;
const NOTE = /[#＃]/;
const HAN = /[㐀-鿿豈-﫿]/;
/** Control characters and line breaks inside a field become a space. */
const CONTROL = /[\p{Cc}\u2028\u2029]+/gu;

/** One-line field: control characters and runs of spaces become one space, trimmed, NFC. */
function clean(s: string): string {
  return s.normalize('NFC').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** Reads the text form. Never throws. */
export function parseGlossary(text: string): ParsedGlossary {
  const issues: GlossaryIssue[] = [];
  const error = (line: number, kind: GlossaryIssueKind) => issues.push({ line, kind, severity: 'error' });
  if (text.length > GLOSSARY_MAX_CHARS) error(0, 'too-long');
  const byKey = new Map<string, { entry: GlossaryEntry; line: number }>();
  const lines = text.split(/\r\n|\r|\n/);
  for (let k = 0; k < lines.length; k++) {
    const n = k + 1;
    const raw = lines[k]!.trim();
    if (!raw || NOTE.test(raw[0]!)) continue;
    // The note starts at the first `#`, so neither side can hold one.
    const hash = NOTE.exec(raw);
    const body = hash ? raw.slice(0, hash.index) : raw;
    const note = hash ? clean(raw.slice(hash.index + 1)) : '';
    const sep = SEPARATOR.exec(body);
    if (!sep) {
      error(n, 'no-separator');
      continue;
    }
    const source = clean(body.slice(0, sep.index));
    const target = clean(body.slice(sep.index + sep[0].length));
    if (!source) error(n, 'empty-source');
    else if (source.length > GLOSSARY_MAX_SOURCE) error(n, 'long-source');
    if (!target) error(n, 'empty-target');
    else if (target.length > GLOSSARY_MAX_TARGET) error(n, 'long-target');
    else if (HAN.test(target)) error(n, 'han-target');
    if (note.length > GLOSSARY_MAX_NOTE) error(n, 'long-note');
    if (issues.some((i) => i.line === n)) continue;
    const key = sourceKey(source);
    if (!key) {
      error(n, 'empty-source');
      continue;
    }
    const before = byKey.get(key);
    if (before) issues.push({ line: n, kind: 'duplicate', severity: 'warning' });
    const entry: GlossaryEntry = note ? { source, target, note } : { source, target };
    // Last wins, at the place of the first.
    byKey.set(key, { entry, line: before?.line ?? n });
  }
  const entries = [...byKey.values()].map((v) => v.entry);
  if (entries.length > GLOSSARY_MAX_ENTRIES) error(0, 'too-many');
  issues.sort((a, z) => a.line - z.line);
  return { entries, issues, ok: !issues.some((i) => i.severity === 'error') };
}

/** The text form of `entries`, one per line (`source = target # note`). parseGlossary reads it back unchanged. */
export function serializeGlossary(entries: readonly GlossaryEntry[]): string {
  return entries.map((e) => `${e.source} = ${e.target}${e.note ? ` # ${e.note}` : ''}`).join('\n');
}

/**
 * Entries read from storage, checked like typed ones: anything malformed is dropped, a repeated source term keeps its
 * last entry, at most GLOSSARY_MAX_ENTRIES. Storage edited by hand can therefore never reshape the prompt.
 */
export function sanitizeGlossary(value: unknown): GlossaryEntry[] {
  if (!Array.isArray(value)) return [];
  const byKey = new Map<string, GlossaryEntry>();
  for (const v of value) {
    if (typeof v !== 'object' || v === null) continue;
    const o = v as Record<string, unknown>;
    const source = typeof o.source === 'string' ? clean(o.source) : '';
    const target = typeof o.target === 'string' ? clean(o.target) : '';
    const note = typeof o.note === 'string' ? clean(o.note) : '';
    if (!source || source.length > GLOSSARY_MAX_SOURCE || NOTE.test(source) || SEPARATOR.test(source)) continue;
    if (!target || target.length > GLOSSARY_MAX_TARGET || HAN.test(target) || NOTE.test(target)) continue;
    const key = sourceKey(source);
    if (!key) continue;
    const entry: GlossaryEntry = { source, target };
    if (note && note.length <= GLOSSARY_MAX_NOTE) entry.note = note;
    // Keep the first place, like parseGlossary.
    if (byKey.has(key)) byKey.set(key, entry);
    else if (byKey.size < GLOSSARY_MAX_ENTRIES) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

/**
 * The shared glossary with the site's on top: a source term in both takes the site's rendering, in the shared
 * table's place. Under the GLOSSARY_MAX_ENTRIES cap the site's terms come first: shared-only terms are dropped from
 * the end of the shared table to make room for them.
 */
export function mergeGlossaries(shared: readonly GlossaryEntry[], site: readonly GlossaryEntry[]): GlossaryEntry[] {
  const siteByKey = new Map<string, GlossaryEntry>();
  for (const e of site) siteByKey.set(sourceKey(e.source), e);
  const byKey = new Map<string, GlossaryEntry>();
  let room = Math.max(0, GLOSSARY_MAX_ENTRIES - siteByKey.size);
  for (const e of shared) {
    const key = sourceKey(e.source);
    if (byKey.has(key)) {
      // A repeated shared term keeps its first place and its last rendering, unless the site overrides it.
      if (!siteByKey.has(key)) byKey.set(key, e);
      continue;
    }
    const own = siteByKey.get(key);
    if (own) byKey.set(key, own);
    else if (room > 0) {
      byKey.set(key, e);
      room--;
    }
  }
  for (const [key, e] of siteByKey) if (!byKey.has(key)) byKey.set(key, e);
  return [...byKey.values()].slice(0, GLOSSARY_MAX_ENTRIES);
}

// ---------- Matching ----------

/** Source-side form for matching: NFKC, lower case, no spaces between Han characters, other spaces single. */
function sourceKey(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/(?<=[㐀-鿿豈-﫿]) (?=[㐀-鿿豈-﫿])/g, '')
    .trim();
}

/** Translation-side form for matching: NFC, lower case, single spaces. Diacritics kept (see the file comment). */
function targetKey(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** A compiled glossary: entries with their matching forms, longest source first (overlaps go to the longer term). */
interface Compiled {
  entry: GlossaryEntry;
  /** Position in the glossary, to give results in glossary order. */
  order: number;
  key: string;
  target: string;
}

function compile(entries: readonly GlossaryEntry[]): Compiled[] {
  return entries
    .map((entry, order) => ({ entry, order, key: sourceKey(entry.source), target: targetKey(entry.target) }))
    .filter((c) => c.key && c.target)
    .sort((a, z) => z.key.length - a.key.length || a.order - z.order);
}

/**
 * How many times each entry's term occurs in `line` (already in source form), longer terms first: a place claimed by
 * a longer term does not count for a shorter one inside it.
 */
function occurrences(compiled: readonly Compiled[], line: string): Map<Compiled, number> {
  const out = new Map<Compiled, number>();
  const taken: boolean[] = new Array(line.length).fill(false);
  for (const c of compiled) {
    let count = 0;
    for (let at = line.indexOf(c.key); at >= 0; at = line.indexOf(c.key, at + 1)) {
      let free = true;
      for (let k = at; k < at + c.key.length; k++) if (taken[k]) free = false;
      if (!free) continue;
      for (let k = at; k < at + c.key.length; k++) taken[k] = true;
      count++;
    }
    if (count) out.set(c, count);
  }
  return out;
}

/**
 * The entries to send with a call whose lines to translate are `sources`: those whose term occurs in them, in glossary
 * order. Above `max`, the most frequent in these lines are kept (longer terms first on a tie).
 */
export function selectGlossary(
  entries: readonly GlossaryEntry[] | undefined,
  sources: readonly string[],
  max = GLOSSARY_MAX_PER_CALL,
): GlossaryEntry[] {
  if (!entries?.length || !sources.length) return [];
  const compiled = compile(entries);
  const counts = new Map<Compiled, number>();
  for (const s of sources) {
    for (const [c, n] of occurrences(compiled, sourceKey(s))) counts.set(c, (counts.get(c) ?? 0) + n);
  }
  const picked = [...counts.entries()]
    .sort(([a, x], [z, y]) => y - x || z.key.length - a.key.length || a.order - z.order)
    .slice(0, Math.max(0, max))
    .map(([c]) => c);
  return picked.sort((a, z) => a.order - z.order).map((c) => c.entry);
}

/** The glossary block put in front of a call's lines. Fields are cleaned again on the way out. */
export function formatGlossary(entries: readonly GlossaryEntry[]): string {
  const lines = entries.map((e) => {
    const note = e.note ? clean(e.note) : '';
    return `- ${clean(e.source)} = ${clean(e.target)}${note ? ` (${note})` : ''}`;
  });
  return `${GLOSSARY_HEADER}\n${lines.join('\n')}`;
}

/** `user` with the glossary block in front, or `user` unchanged without entries. */
export function withGlossary(entries: readonly GlossaryEntry[], user: string): string {
  return entries.length ? `${formatGlossary(entries)}\n\n${user}` : user;
}

/** Whether `needle` occurs in `hay` as whole words (no letter or digit right before or after). */
function hasWords(hay: string, needle: string): boolean {
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = hay[at - 1];
    const after = hay[at + needle.length];
    const word = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}\p{M}]/u.test(ch);
    if (!word(before) && !word(after)) return true;
  }
  return false;
}

/** A translated line whose source holds glossary terms whose renderings it lacks. */
export interface GlossaryMiss {
  /** Index into the cues checked. */
  index: number;
  /** The entries whose term is in the source but whose rendering is not in the translation, in glossary order. */
  missing: GlossaryEntry[];
}

export interface GlossaryCheck {
  /** Lines checked that hold at least one glossary term. */
  withTerms: number;
  misses: GlossaryMiss[];
}

/**
 * Checks translated lines against the glossary. Only lines with a translation are looked at, and `include` (when given)
 * narrows them further (the lines a run translated, or lines not edited by hand); a line answered as not dialogue ('')
 * is skipped, since the model dropped it on purpose.
 */
export function checkGlossary(
  cues: ReadonlyArray<{ source: string; text?: string }>,
  entries: readonly GlossaryEntry[] | undefined,
  include?: (index: number) => boolean,
): GlossaryCheck {
  const result: GlossaryCheck = { withTerms: 0, misses: [] };
  if (!entries?.length) return result;
  const compiled = compile(entries);
  cues.forEach((cue, index) => {
    if (!cue.text || (include && !include(index))) return;
    const found = occurrences(compiled, sourceKey(cue.source));
    if (!found.size) return;
    result.withTerms++;
    const text = targetKey(cue.text);
    const missing = [...found.keys()]
      .filter((c) => !hasWords(text, c.target))
      .sort((a, z) => a.order - z.order)
      .map((c) => c.entry);
    if (missing.length) result.misses.push({ index, missing });
  });
  return result;
}
