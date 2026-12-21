import type { OverlayShowSavedReply, OverlayToggleMsg, OverlayToggleReply } from './overlay-protocol';

/**
 * Keyboard shortcuts (manifest `commands` in wxt.config.ts). Chrome owns the keys: the user rebinds or clears them at
 * chrome://extensions/shortcuts, and a suggested key that clashes with another extension is left empty at install.
 * Chrome fires `chrome.commands.onCommand` in the service worker, which calls `routeCommand`; `_execute_action` opens
 * the popup and never reaches the worker.
 *
 * Suggested keys: at most 4 per extension (Chrome ignores the manifest beyond that), so `_execute_action` has none.
 * Alt+Shift+T, the old overlay toggle, is Chrome's own "focus the toolbar" on Windows and Linux, so the overlay uses
 * Alt+Shift+V.
 */
export const COMMANDS = {
  pickRegion: 'pick-region',
  toggleOverlay: 'toggle-overlay',
  toggleDub: 'toggle-dub',
  captionStyle: 'caption-style',
  openPopup: '_execute_action',
} as const;

export type CommandName = (typeof COMMANDS)[keyof typeof COMMANDS];

/** Where Chrome lets the user change the keys. An extension may open it with `tabs.create`, no permission needed. */
export const SHORTCUTS_PAGE = 'chrome://extensions/shortcuts';

/** What each command does in the service worker, on the tab it was pressed in. */
export interface CommandHandlers {
  pickRegion(tabId: number): Promise<unknown>;
  toggleOverlay(tabId: number): Promise<unknown>;
  toggleDub(tabId: number): Promise<unknown>;
  captionStyle(tabId: number): Promise<unknown>;
}

/**
 * Runs the handler of `command` on `tab`. Returns false (and does nothing) for an unknown command or a press with no
 * tab (a command bound as global, or pressed in a window with no tab). One call per press, so one toggle per press.
 * Never throws: a failed handler is swallowed, there is no one to tell.
 */
export async function routeCommand(
  command: string,
  tab: { id?: number } | undefined,
  handlers: CommandHandlers,
): Promise<boolean> {
  const tabId = tab?.id;
  if (tabId === undefined || tabId < 0) return false;
  const run = commandHandler(command, handlers);
  if (!run) return false;
  try {
    await run(tabId);
  } catch {
    // The tab refused (a chrome:// page, the Web Store) or closed: nothing to do.
  }
  return true;
}

function commandHandler(command: string, h: CommandHandlers): ((tabId: number) => Promise<unknown>) | undefined {
  switch (command) {
    case COMMANDS.pickRegion:
      return (id) => h.pickRegion(id);
    case COMMANDS.toggleOverlay:
      return (id) => h.toggleOverlay(id);
    case COMMANDS.toggleDub:
      return (id) => h.toggleDub(id);
    case COMMANDS.captionStyle:
      return (id) => h.captionStyle(id);
    default:
      return undefined;
  }
}

/** What `toggleOverlay` needs from the service worker. */
export interface ToggleOverlayDeps {
  /** `chrome.tabs.sendMessage`; undefined when no overlay script answers in the tab. */
  send(tabId: number, msg: OverlayToggleMsg): Promise<OverlayToggleReply | undefined>;
  /** The popup's show-saved path: inject the overlay and send it the tab's saved translation. */
  showSaved(tabId: number): Promise<OverlayShowSavedReply>;
}

export type ToggleOverlayResult = 'shown' | 'hidden' | OverlayShowSavedReply['result'];

/**
 * The `toggle-overlay` command: hide or show the translation already on the page. With nothing on the page yet (no
 * overlay script, or one with no translation, as after the caption style mode alone), show the saved translation of
 * the tab's video instead, the way the popup's show-saved button does. Never throws.
 */
export async function toggleOverlay(tabId: number, deps: ToggleOverlayDeps): Promise<ToggleOverlayResult> {
  const reply = await deps.send(tabId, { type: 'overlay-toggle' }).catch(() => undefined);
  if (reply?.ok) return reply.visible ? 'shown' : 'hidden';
  const saved = await deps.showSaved(tabId).catch((): OverlayShowSavedReply => ({ result: 'unavailable' }));
  return saved.result;
}

/** One row of the popup's shortcut list. `keys` is undefined when the command has no key (cleared, or a clash). */
export interface ShortcutRow {
  name: CommandName;
  keys: string | undefined;
}

/** The order the popup lists the commands in. */
export const SHORTCUT_ORDER: readonly CommandName[] = [
  COMMANDS.toggleOverlay,
  COMMANDS.toggleDub,
  COMMANDS.pickRegion,
  COMMANDS.captionStyle,
  COMMANDS.openPopup,
];

/**
 * Rows for the popup from `chrome.commands.getAll()`. Chrome reports an unbound command with an empty `shortcut`
 * (the user cleared it, or the suggested key was taken by another extension at install): that becomes undefined.
 * Commands Chrome did not list (an older manifest) are left out.
 */
export function shortcutRows(all: ReadonlyArray<{ name?: string; shortcut?: string }>): ShortcutRow[] {
  const rows: ShortcutRow[] = [];
  for (const name of SHORTCUT_ORDER) {
    const found = all.find((c) => c.name === name);
    if (!found) continue;
    rows.push({ name, keys: found.shortcut || undefined });
  }
  return rows;
}
