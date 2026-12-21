// What the popup's glossary section ("Bảng thuật ngữ") shows. Pure, like lib/popup-view.ts: message keys and their
// substitutions; the popup turns them into text with t().

import {
  checkGlossary,
  GLOSSARY_MAX_CHARS,
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_MAX_NOTE,
  GLOSSARY_MAX_SOURCE,
  GLOSSARY_MAX_TARGET,
  parseGlossary,
  type GlossaryEntry,
  type GlossaryIssue,
  type GlossaryIssueKind,
} from './glossary';
import type { MessageKey } from './i18n';
import { isImported } from './subtitle-file';
import type { Episode } from './types';

export interface ViewMessage {
  key: MessageKey;
  subs: string[];
}

/** Problems listed under the text box; past this many, one line says how many more. */
export const GLOSSARY_ISSUES_SHOWN = 5;

/** Examples of lines missing a rendering named by the check. */
export const GLOSSARY_CHECK_EXAMPLES = 3;

const ISSUE_MESSAGES: Record<GlossaryIssueKind, { key: MessageKey; limit?: number }> = {
  'no-separator': { key: 'glossaryIssueNoSeparator' },
  'empty-source': { key: 'glossaryIssueEmptySource' },
  'empty-target': { key: 'glossaryIssueEmptyTarget' },
  'long-source': { key: 'glossaryIssueLongSource', limit: GLOSSARY_MAX_SOURCE },
  'long-target': { key: 'glossaryIssueLongTarget', limit: GLOSSARY_MAX_TARGET },
  'long-note': { key: 'glossaryIssueLongNote', limit: GLOSSARY_MAX_NOTE },
  'han-target': { key: 'glossaryIssueHanTarget' },
  duplicate: { key: 'glossaryIssueDuplicate' },
  'too-many': { key: 'glossaryIssueTooMany', limit: GLOSSARY_MAX_ENTRIES },
  'too-long': { key: 'glossaryIssueTooLong', limit: GLOSSARY_MAX_CHARS },
};

/** One problem as a message: `[line]` for a line, `[limit]` for the whole text, `[line, limit]` for a length. */
export function issueMessage(issue: GlossaryIssue): ViewMessage {
  const m = ISSUE_MESSAGES[issue.kind];
  const subs = issue.line ? [String(issue.line)] : [];
  if (m.limit !== undefined) subs.push(String(m.limit));
  return { key: m.key, subs };
}

export interface GlossaryEditorView {
  /** Count, or why it cannot be saved. */
  status: ViewMessage;
  /** Problems to list, errors and warnings, at most GLOSSARY_ISSUES_SHOWN plus one "more" line. */
  issues: ViewMessage[];
  /** There is a change and no error. */
  canSave: boolean;
  /** What saving would store. */
  entries: GlossaryEntry[];
}

/** The editor for `text`, given `savedText` (the text form of what is stored) to tell whether it changed. */
export function glossaryEditorView(text: string, savedText: string): GlossaryEditorView {
  const parsed = parseGlossary(text);
  const dirty = text.trim() !== savedText.trim();
  const errorLines = new Set(parsed.issues.filter((i) => i.severity === 'error').map((i) => i.line));
  const n = String(parsed.entries.length);
  const status: ViewMessage = !parsed.ok
    ? { key: 'glossaryHasErrors', subs: [String(errorLines.size)] }
    : !parsed.entries.length
      ? { key: dirty ? 'glossaryUnsavedEmpty' : 'glossaryEmpty', subs: [] }
      : { key: dirty ? 'glossaryUnsaved' : 'glossaryCount', subs: [n] };
  const issues = parsed.issues.slice(0, GLOSSARY_ISSUES_SHOWN).map(issueMessage);
  const more = parsed.issues.length - GLOSSARY_ISSUES_SHOWN;
  if (more > 0) issues.push({ key: 'glossaryIssuesMore', subs: [String(more)] });
  return { status, issues, canSave: parsed.ok && dirty, entries: parsed.entries };
}

/** Which glossary a tab can edit: its site's (an http or https page) and the shared one. */
export function glossarySite(tabUrl: string | undefined): string | undefined {
  if (!tabUrl) return undefined;
  try {
    const u = new URL(tabUrl);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * "Kiểm tra các câu đã dịch": the saved translation of the tab's video against the glossary a translation there uses
 * (`entries`), with no API call and no change. Lines edited by hand are left out: the user chose their text, and
 * "Dịch lại" keeps it anyway. Examples read `#line source → rendering`.
 */
export function glossaryCheckView(episode: Episode | undefined, entries: readonly GlossaryEntry[]): ViewMessage {
  if (!episode?.cues.some((c) => c.text)) return { key: 'glossaryCheckNoEpisode', subs: [] };
  // A subtitle file has no source text to look terms up in.
  if (isImported(episode)) return { key: 'glossaryCheckImported', subs: [] };
  if (!entries.length) return { key: 'glossaryCheckEmpty', subs: [] };
  const check = checkGlossary(episode.cues, entries, (i) => !episode.cues[i]!.edited);
  if (!check.misses.length) return { key: 'glossaryCheckOk', subs: [String(check.withTerms)] };
  const examples = check.misses
    .slice(0, GLOSSARY_CHECK_EXAMPLES)
    .map((m) => `#${m.index + 1} ${m.missing.map((e) => `${e.source} → ${e.target}`).join(', ')}`)
    .join('; ');
  return { key: 'glossaryCheckMisses', subs: [String(check.misses.length), examples] };
}
