// The page title kept with a saved episode (`Episode.title`), so the popup's saved video list shows a name rather
// than an address. It comes from the tab's title (`tab.title`), read by the service worker under the same activeTab
// grant that gives it the tab's URL, or, for an import, read by the popup next to the URL it sends.
//
// Rule 4 (docs/HANDOFF.md): the title stays on this machine. It is shown in the popup and nowhere else: never in an
// LLM prompt (the translation is given cues only), an exported file's contents, or a diagnostic line. No `chrome`
// here, so it is unit-tested.

/** Longest title kept, in characters (code points). Longer ones are cut and end with an ellipsis. */
export const MAX_TITLE_CHARS = 120;

/**
 * Site names a page title commonly ends with (" - YouTube", " - 抖音"). Only these, or the site's own host name, are
 * stripped: a title such as "Phần 2 - Kết thúc" keeps its second half.
 */
const SITE_NAMES = ['youtube', 'douyin', '抖音', 'bilibili', '哔哩哔哩', 'tiktok', 'iqiyi', '爱奇艺', 'youku', '优酷'];

/** Separators before a site suffix: " - ", " | ", " _ ", " – ", " — ", and the full-width forms. */
const SUFFIX = /\s*(?:\s[-|_–—]\s|[｜—–]|_)\s*([^-|_–—｜]+?)\s*$/u;

function siteNames(url: string | undefined): string[] {
  const names = [...SITE_NAMES];
  try {
    const host = new URL(url ?? '').hostname.replace(/^www\./, '');
    names.push(host.toLowerCase());
    const label = host.split('.').at(-2);
    if (label) names.push(label.toLowerCase());
  } catch {
    // No host to add.
  }
  return names;
}

/** Whether `part` names the site (a known name, the host, or the host's main label), ignoring case and a tagline. */
function isSiteName(part: string, names: readonly string[]): boolean {
  const p = part.trim().toLowerCase();
  // "抖音-记录美好生活", "bilibili 哔哩哔哩": a known name followed by the site's slogan counts as the site name.
  return names.some((n) => p === n || p.startsWith(`${n}-`) || p.startsWith(`${n} `) || p.startsWith(`${n}_`));
}

/**
 * The title to store for a page, or undefined when there is nothing worth keeping: missing, empty, only the site's
 * name, or the page's address (Chrome shows the URL as the title of a page without one). Whitespace is collapsed, a
 * trailing site suffix is dropped, and the result is capped at MAX_TITLE_CHARS.
 */
export function cleanTitle(raw: unknown, url?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Control characters out, runs of whitespace to one space.
  let title = raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!title) return undefined;
  const names = siteNames(url);
  // Twice at most: Bilibili ends its titles with "_哔哩哔哩_bilibili".
  for (let i = 0; i < 2; i++) {
    const m = SUFFIX.exec(title);
    if (!m || m.index === 0 || !isSiteName(m[1]!, names)) break;
    title = title.slice(0, m.index).trim();
  }
  if (!title || isSiteName(title, names)) return undefined;
  if (url && (title === url || title === url.replace(/^https?:\/\//, ''))) return undefined;
  if (/^https?:\/\//i.test(title)) return undefined;
  const chars = [...title];
  if (chars.length <= MAX_TITLE_CHARS) return title;
  const cut = chars.slice(0, MAX_TITLE_CHARS - 1).join('');
  return `${cut.trimEnd()}…`;
}
