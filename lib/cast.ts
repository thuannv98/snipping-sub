// Character table (B-05, an experiment). Before translating, one call sends every source line of the episode and asks
// for a short JSON table of the characters and how each pair addresses each other in Vietnamese. The table is checked
// strictly here (unknown fields dropped, sizes capped, no line breaks inside a field) and then put at the start of
// every translation call, so a bad reply cannot reshape or blow up the translation prompt.
//
// Only subtitle text goes into the request, never timestamps or page addresses. Pure: no chrome, no fetch.

import type { Cast, CastAddress, CastMember } from './types';

/** Most characters kept from a reply. */
export const CAST_MAX_MEMBERS = 20;
/** Most pairs kept from a reply. */
export const CAST_MAX_ADDRESS = 40;
/** Longest name, in characters. Chinese names and titles are a few characters. */
const MAX_NAME = 16;
/** Longest role or relation, in characters. */
const MAX_NOTE = 40;
/** Longest Vietnamese form of address, in characters ("chị dâu", "sư phụ", "bản cung"). */
const MAX_PRONOUN = 16;
/**
 * Most source characters sent to the cast call. A 515-line episode is about 3,300; this leaves room for a long film
 * while keeping the call bounded. Lines past it are left out (the first part of an episode introduces most people).
 */
export const CAST_MAX_SOURCE_CHARS = 24_000;
/** Output budget for the cast call: the capped table is about 2,500 tokens, plus headroom for models that reason. */
export const CAST_MAX_TOKENS = 6000;

// Must stay free of examples taken from a specific film: no names, no lines, only generic placeholders and words.
export const CAST_SYSTEM = `You read the Chinese subtitles of one episode of a film or drama and list its characters, so that a later translation into Vietnamese can use the right forms of address. You receive every subtitle line of the episode in on-screen order, without speaker names; work out who speaks to whom from what they say.

Return only one JSON object and nothing else, in this shape:
{"characters":[{"name":"","gender":"","role":""}],"address":[{"from":"","to":"","relation":"","self":"","other":""}]}

- "characters": the characters who speak or are spoken to, most important first, at most ${CAST_MAX_MEMBERS}. "name" exactly as written in the subtitles; for someone never named, the title others call them by. "gender" is "male", "female", or "unknown" when the text does not show it. "role" is their age or standing in a few English words (for example: head of the family, young servant, old teacher), or "" when unclear.
- "address": pairs of characters who talk to each other, most frequent first, at most ${CAST_MAX_ADDRESS}. "from" and "to" are names from "characters". "relation" is who "to" is to "from" in a few English words (for example: father, younger sister, superior, rival). "self" is the Vietnamese word "from" uses for themself when speaking to "to", and "other" is the Vietnamese word "from" uses to address "to". Choose what natural Vietnamese subtitles of this genre would use, given age, rank, closeness and tone (for example tôi and anh, em and anh, con and cha, ta and ngươi, tao and mày). List each direction as its own entry: how A speaks to B often differs from how B speaks to A.
- Include only what the subtitles support, and leave out pairs you cannot judge. The lines were read by OCR and may hold misread characters, watermarks and channel names: ignore those. If nobody can be identified, return {"characters":[],"address":[]}.`;

/** User message for the cast call: every source line once, in order, consecutive repeats dropped, capped in size. */
export function buildCastMessage(sources: readonly string[]): string {
  const lines: string[] = [];
  let chars = 0;
  let last = '';
  for (const raw of sources) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line || line === last) continue;
    last = line;
    if (chars + line.length > CAST_MAX_SOURCE_CHARS) break;
    chars += line.length + 1;
    lines.push(line);
  }
  return `SUBTITLES OF THE EPISODE:\n${lines.join('\n')}`;
}

/** Why a cast reply was not usable. */
export type CastParseError = 'no-json' | 'bad-json' | 'empty';

/**
 * Reads the model's reply into a Cast. Tolerates code fences and text around the object; drops any entry that does
 * not fit (missing or overlong fields, unknown names, Chinese characters in a Vietnamese pronoun, duplicates) and
 * caps the counts. A reply with no usable character is `empty`.
 */
export function parseCast(text: string): Cast | CastParseError {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from < 0 || to <= from) return 'no-json';
  let json: unknown;
  try {
    json = JSON.parse(text.slice(from, to + 1));
  } catch {
    return 'bad-json';
  }
  if (!isObject(json)) return 'bad-json';

  const members: CastMember[] = [];
  const names = new Set<string>();
  for (const m of asArray(json.characters ?? json.members)) {
    if (members.length >= CAST_MAX_MEMBERS) break;
    if (!isObject(m)) continue;
    const name = field(m.name, MAX_NAME);
    if (!name || names.has(name)) continue;
    const member: CastMember = { name };
    const gender = typeof m.gender === 'string' ? m.gender.trim().toLowerCase() : '';
    if (gender === 'male' || gender === 'female' || gender === 'unknown') member.gender = gender;
    const role = field(m.role, MAX_NOTE);
    if (role) member.role = role;
    names.add(name);
    members.push(member);
  }
  if (!members.length) return 'empty';

  const address: CastAddress[] = [];
  const pairs = new Set<string>();
  for (const a of asArray(json.address)) {
    if (address.length >= CAST_MAX_ADDRESS) break;
    if (!isObject(a)) continue;
    const who = field(a.from, MAX_NAME);
    const whom = field(a.to, MAX_NAME);
    const self = pronoun(a.self);
    const other = pronoun(a.other);
    if (!who || !whom || who === whom || !names.has(who) || !names.has(whom) || !self || !other) continue;
    const pair = `${who}\u0000${whom}`;
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    const entry: CastAddress = { from: who, to: whom, self, other };
    const relation = field(a.relation, MAX_NOTE);
    if (relation) entry.relation = relation;
    address.push(entry);
  }
  return { members, address };
}

/**
 * The block put at the start of every translation call. It says the table is a guess, so the dialogue wins when the
 * two disagree. Fields are re-checked on the way out, so a cast edited in storage cannot reshape the prompt either.
 */
export function formatCast(cast: Cast): string {
  const members = cast.members
    .slice(0, CAST_MAX_MEMBERS)
    .map((m) => ({ name: field(m.name, MAX_NAME), gender: m.gender, role: field(m.role, MAX_NOTE) }))
    .filter((m) => m.name);
  const address = cast.address
    .slice(0, CAST_MAX_ADDRESS)
    .map((a) => ({
      from: field(a.from, MAX_NAME),
      to: field(a.to, MAX_NAME),
      relation: field(a.relation, MAX_NOTE),
      self: pronoun(a.self),
      other: pronoun(a.other),
    }))
    .filter((a) => a.from && a.to && a.self && a.other);
  const parts = [
    'CHARACTERS (guessed from the whole episode beforehand; follow the dialogue where it disagrees):',
    ...members.map((m) => {
      const notes = [m.gender && m.gender !== 'unknown' ? m.gender : '', m.role].filter(Boolean).join(', ');
      return `- ${m.name}${notes ? ` (${notes})` : ''}`;
    }),
  ];
  if (address.length)
    parts.push(
      'FORMS OF ADDRESS (speaker -> listener: what the speaker calls themself / what the speaker calls the listener):',
      ...address.map((a) => `- ${a.from} -> ${a.to}${a.relation ? ` (${a.relation})` : ''}: ${a.self} / ${a.other}`),
    );
  return parts.join('\n');
}

/** `user` with the cast block in front, or `user` unchanged without a cast. */
export function withCast(cast: Cast | undefined, user: string): string {
  return cast && cast.members.length ? `${formatCast(cast)}\n\n${user}` : user;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** A one-line string field of at most `max` characters, or '' when absent, blank, overlong or not a string. */
function field(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return s.length <= max ? s : '';
}

/** A Vietnamese form of address: a short field with no Chinese characters and none of the block's separators. */
function pronoun(v: unknown): string {
  const s = field(v, MAX_PRONOUN);
  return s && !/[㐀-鿿/>]/.test(s) ? s : '';
}
