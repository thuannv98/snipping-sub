import { episodeKey } from './store';

/**
 * Who may send which runtime message (security audit, 20/12/2026). `runtime.sendMessage` reaches every extension
 * context, including content scripts running inside web pages, so a compromised page renderer can send anything a
 * content script can. The listeners check the sender with the functions here before they look at the message.
 *
 * Senders, as the browser reports them in `runtime.MessageSender` (a page cannot forge `id` or `url`):
 * - `extension`: our own pages and workers. `id` is ours and `url` starts with our origin (`runtime.getURL('')`):
 *   popup, import page, welcome page, bench page, offscreen document, service worker. A sender with our `id`, no
 *   `url` and no `tab` is taken as ours too (the service worker, should a browser leave `url` out).
 * - `content`: our content scripts (overlay, region picker, the scan's injected page script). `id` is ours, `tab` is
 *   set and `url` is the web page's frame.
 * - `other`: anything else (another extension, a web page through `externally_connectable`, which we do not declare).
 */
export type SenderKind = 'extension' | 'content' | 'other';

/** The part of `runtime.MessageSender` the checks read. */
export interface SenderLike {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: { id?: number; url?: string };
}

/** This extension: `runtime.id` and `runtime.getURL('')`. */
export interface Self {
  id: string;
  base: string;
}

export function senderKind(sender: SenderLike | undefined, self: Self): SenderKind {
  if (!sender || !self.id || sender.id !== self.id) return 'other';
  if (sender.url !== undefined) {
    if (sender.url.startsWith(self.base)) return 'extension';
    return sender.tab?.id !== undefined ? 'content' : 'other';
  }
  return sender.tab ? 'content' : 'extension';
}

/**
 * - `popup`: an extension page with no tab of its own: the toolbar popup (and the service worker or offscreen
 *   document, which never send these). Carries a `tabId` chosen by the user's click.
 * - `extension`: any extension page, tab or not (the import page runs in a tab).
 * - `own-tab`: a content script, and only about its own tab: the handler takes the tab from `sender.tab.id`, and a
 *   page URL in the message (`url`, `episodeKey`) must name the sender's own page (`urlCheck`).
 */
export type Audience = 'popup' | 'extension' | 'own-tab';

/** How a URL in the message body is held against the sender's frame URL. */
export type UrlCheck = 'episode' | 'origin';

export interface Rule {
  from: Audience;
  urlCheck?: UrlCheck;
}

/**
 * Every message type the service worker handles. A type missing here is refused from content scripts and allowed from
 * extension pages (`checkBgSender`); tests/unit/sender-policy.test.ts fails when a `to: 'bg'` type in the code has no
 * row, so add one with every new type.
 */
export const BG_POLICY = {
  // Popup (job-get also from the import page, which asks whether a run is busy).
  'job-get': { from: 'extension' },
  // Episode writes: the import page runs in a tab, so these accept any extension page, never a content script.
  'episode-import': { from: 'extension' },
  'episode-delete': { from: 'extension' },
  'episode-discard-draft': { from: 'extension' },
  'episode-offset': { from: 'extension' },
  // Dubbing option and auto-show list writes from the popup: the worker is their only writer (lib/popup-write.ts,
  // lib/autoshow.ts). Extension pages only, never a content script.
  'dub-options': { from: 'extension' },
  'dub-rate': { from: 'extension' },
  'autoshow-grant': { from: 'extension' },
  'autoshow-revoke': { from: 'extension' },
  'job-start': { from: 'popup' },
  'job-stop': { from: 'popup' },
  'dub-set': { from: 'popup' },
  'caption-style-mode': { from: 'popup' },
  'overlay-show-saved': { from: 'popup' },
  // Overlay content script.
  'overlay-lookup': { from: 'own-tab', urlCheck: 'episode' },
  // Same origin, not same episode: an edit left open is saved after a single-page app moved to the next video, so
  // the sender's URL is already the new page. The key it names must still be the key of the URL it names.
  'overlay-edit': { from: 'own-tab', urlCheck: 'origin' },
  'caption-style-put': { from: 'own-tab', urlCheck: 'origin' },
  'overlay-diag': { from: 'own-tab' },
  'dub-diag': { from: 'own-tab' },
  'dub-voice-told': { from: 'own-tab' },
  // EXPERIMENT: one line of Speechify audio for the overlay's dub (lib/speechify.ts).
  'speechify-tts': { from: 'own-tab' },
  // Region picker content script (no `to` field).
  'region-picked': { from: 'own-tab' },
  // The worker takes the page from the sender, never from the message.
  'region-get': { from: 'own-tab' },
  'region-put': { from: 'own-tab' },
  // Scan page script (lib/page-scan.ts), any frame of the scanned tab; the scan driver also checks the tab and frame.
  vt: { from: 'own-tab' },
  // Offscreen document (no tab): cloud OCR experiment, lib/cloud-ocr.ts.
  'cloud-ocr': { from: 'extension' },
} as const satisfies Record<string, Rule>;

export type BgMessageType = keyof typeof BG_POLICY;

/** Message types sent without `to: 'bg'` that are still for the service worker. */
const BG_WITHOUT_TO = new Set<string>(['region-picked']);

/**
 * Whether the service worker should handle `msg` from `sender`. False means: ignore it and send no reply (it may be
 * for another context, as every `runtime.sendMessage` is a broadcast, or it is refused).
 */
export function checkBgSender(msg: unknown, sender: SenderLike | undefined, self: Self): boolean {
  const m = msg as { to?: unknown; type?: unknown; url?: unknown; episodeKey?: unknown } | null;
  if (!m || typeof m !== 'object' || typeof m.type !== 'string') return false;
  if (m.to !== 'bg' && !BG_WITHOUT_TO.has(m.type)) return false;
  const kind = senderKind(sender, self);
  const rule = (BG_POLICY as Record<string, Rule>)[m.type];
  if (!rule) return kind === 'extension';
  switch (rule.from) {
    case 'popup':
      // Any page of ours, in the popup or in a tab: both are extension-origin and a web page cannot fake either.
      // What this refuses is a content script.
      return kind === 'extension';
    case 'extension':
      return kind === 'extension';
    case 'own-tab': {
      if (kind !== 'content') return false;
      if (!rule.urlCheck) return true;
      const page = sender?.url;
      if (!page) return false;
      if (m.url !== undefined && (typeof m.url !== 'string' || !samePage(m.url, page, rule.urlCheck))) return false;
      const named = rule.urlCheck === 'origin' && typeof m.url === 'string' ? m.url : page;
      if (m.episodeKey !== undefined && m.episodeKey !== safeKey(named)) return false;
      return true;
    }
  }
}

/**
 * Whether the offscreen document should handle `msg` from `sender`: addressed to it, and from our own extension
 * context with no tab (in practice the service worker). Content scripts and extension pages in tabs are refused.
 */
export function checkOffscreenSender(msg: unknown, sender: SenderLike | undefined, self: Self): boolean {
  if ((msg as { to?: unknown } | null)?.to !== 'offscreen') return false;
  return senderKind(sender, self) === 'extension' && !sender?.tab;
}

function safeKey(url: string): string | undefined {
  try {
    return episodeKey(url);
  } catch {
    return undefined;
  }
}

function samePage(a: string, b: string, check: UrlCheck): boolean {
  if (check === 'origin') {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  }
  const ka = safeKey(a);
  return ka !== undefined && ka === safeKey(b);
}
