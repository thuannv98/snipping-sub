// @vitest-environment happy-dom
// Keyboard shortcut routing (lib/commands.ts), the manifest `commands` block, and the popup's shortcut list.

import '../support/overlay-test-hooks';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountPopup, type PopupDeps } from '../../entrypoints/popup/app';
import {
  COMMANDS,
  routeCommand,
  SHORTCUT_ORDER,
  shortcutRows,
  SHORTCUTS_PAGE,
  toggleOverlay,
  type CommandHandlers,
} from '../../lib/commands';
import { createAutoshow } from '../../lib/autoshow';
import { createOverlay, createOverlayController, OVERLAY_HOST_ATTR } from '../../lib/overlay';
import type { OverlayToggleReply } from '../../lib/overlay-protocol';
import { createStore, MemoryStorage } from '../../lib/store';
import wxtConfig from '../../wxt.config';
import { FakePermissions, FakeScripting } from '../support/fake-autoshow';

function handlers() {
  const calls: string[] = [];
  const h: CommandHandlers = {
    pickRegion: vi.fn(async (id: number) => void calls.push(`pick-region:${id}`)),
    toggleOverlay: vi.fn(async (id: number) => void calls.push(`toggle-overlay:${id}`)),
    toggleDub: vi.fn(async (id: number) => void calls.push(`toggle-dub:${id}`)),
    captionStyle: vi.fn(async (id: number) => void calls.push(`caption-style:${id}`)),
  };
  return { h, calls };
}

describe('routeCommand', () => {
  it('runs exactly one handler per command, on the tab it was pressed in', async () => {
    for (const name of ['pick-region', 'toggle-overlay', 'toggle-dub', 'caption-style']) {
      const { h, calls } = handlers();
      expect(await routeCommand(name, { id: 4 }, h)).toBe(true);
      expect(calls).toEqual([`${name}:4`]);
    }
  });

  it('ignores unknown commands, `_execute_action`, and presses without a tab', async () => {
    const { h, calls } = handlers();
    expect(await routeCommand('nope', { id: 4 }, h)).toBe(false);
    expect(await routeCommand(COMMANDS.openPopup, { id: 4 }, h)).toBe(false);
    expect(await routeCommand('toggle-overlay', undefined, h)).toBe(false);
    expect(await routeCommand('toggle-overlay', {}, h)).toBe(false);
    // chrome.tabs.TAB_ID_NONE
    expect(await routeCommand('toggle-overlay', { id: -1 }, h)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('never throws when a handler fails (a tab extensions cannot run on)', async () => {
    const { h } = handlers();
    h.toggleDub = async () => {
      throw new Error('Cannot access a chrome:// URL');
    };
    await expect(routeCommand('toggle-dub', { id: 1 }, h)).resolves.toBe(true);
  });
});

describe('toggleOverlay', () => {
  it('toggles the overlay on the page and does not touch the saved translation', async () => {
    const showSaved = vi.fn(async () => ({ result: 'shown' as const }));
    const send = vi.fn(async (): Promise<OverlayToggleReply> => ({ ok: true, visible: false }));
    expect(await toggleOverlay(3, { send, showSaved })).toBe('hidden');
    expect(send).toHaveBeenCalledWith(3, { type: 'overlay-toggle' });
    expect(showSaved).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ ok: true, visible: true });
    expect(await toggleOverlay(3, { send, showSaved })).toBe('shown');
    expect(showSaved).not.toHaveBeenCalled();
  });

  it('shows the saved translation when the page has no overlay script or no translation drawn', async () => {
    const showSaved = vi.fn(async () => ({ result: 'no-episode' as const }));
    // No content script: sendMessage rejects ("Receiving end does not exist").
    const none = async (): Promise<OverlayToggleReply | undefined> => {
      throw new Error('Receiving end does not exist');
    };
    expect(await toggleOverlay(5, { send: none, showSaved })).toBe('no-episode');
    // A script with nothing drawn (the caption style mode alone).
    const empty = async (): Promise<OverlayToggleReply> => ({ ok: false, reason: 'no-overlay' });
    showSaved.mockResolvedValueOnce({ result: 'shown' } as never);
    expect(await toggleOverlay(5, { send: empty, showSaved })).toBe('shown');
    expect(showSaved).toHaveBeenCalledTimes(2);
    expect(showSaved).toHaveBeenLastCalledWith(5);
  });

  it('never throws', async () => {
    const send = async () => undefined;
    const showSaved = async () => {
      throw new Error('gone');
    };
    expect(await toggleOverlay(5, { send, showSaved })).toBe('unavailable');
  });
});

describe('overlay toggle on the page', () => {
  it('the controller says no-overlay while nothing is drawn', () => {
    document.body.innerHTML = '<video></video>';
    const c = createOverlayController(document);
    expect(c.toggle()).toEqual({ ok: false, reason: 'no-overlay' });
    c.dispose();
  });

  it('Alt+Shift+T on the page no longer toggles, and the page keeps the key (Chrome owns the shortcut now)', () => {
    document.body.innerHTML = '<video id=v></video>';
    const video = document.getElementById('v') as HTMLVideoElement;
    const o = createOverlay(video, {
      cues: [{ start: 0, end: 5, source: 's', text: 'dòng một' }],
      region: { x: 0.1, y: 0.8, w: 0.8, h: 0.12 },
      cueLeadSeconds: 0,
    });
    const host = () => document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
    const text = () =>
      host().style.display === 'none' ? '' : (host().shadowRoot!.querySelector('.box')!.textContent ?? '');
    expect(text()).toBe('dòng một');
    const key = new KeyboardEvent('keydown', {
      code: 'KeyT',
      key: 'T',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.body.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(text()).toBe('dòng một');
    // One toggle per call, as one command press sends one `overlay-toggle`.
    expect(o.toggle()).toBe(false);
    expect(text()).toBe('');
    expect(o.toggle()).toBe(true);
    expect(text()).toBe('dòng một');
    o.destroy();
  });
});

describe('manifest commands', () => {
  const manifest = (wxtConfig as { manifest: { commands: Record<string, { suggested_key?: { default: string } }> } })
    .manifest;
  const commands = manifest.commands;

  it('declares every routed command and the popup command', () => {
    expect(Object.keys(commands).sort()).toEqual([...SHORTCUT_ORDER].sort());
  });

  it('suggests at most 4 keys, all different, none of them Chrome reserved', () => {
    const keys = Object.values(commands)
      .map((c) => c.suggested_key?.default)
      .filter((k): k is string => !!k);
    expect(keys.length).toBeLessThanOrEqual(4);
    expect(new Set(keys).size).toBe(keys.length);
    // Chrome's own: focus the toolbar (Windows, Linux), feedback form, bookmarks bar, focus a dialog.
    for (const reserved of ['Alt+Shift+T', 'Alt+Shift+I', 'Alt+Shift+B', 'Alt+Shift+A'])
      expect(keys).not.toContain(reserved);
    expect(commands[COMMANDS.toggleOverlay]!.suggested_key?.default).toBe('Alt+Shift+V');
    expect(commands[COMMANDS.openPopup]!.suggested_key).toBeUndefined();
  });

  it('has a Vietnamese description for every command', () => {
    const messages = JSON.parse(readFileSync(resolve('public/_locales/vi/messages.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    for (const c of Object.values(commands) as Array<{ description?: string }>) {
      const key = /^__MSG_(\w+)__$/.exec(c.description ?? '')?.[1];
      expect(key, c.description).toBeDefined();
      expect(messages[key!], key).toBeDefined();
    }
  });
});

describe('shortcutRows', () => {
  it('lists the commands in order, an empty binding as undefined, unknown commands left out', () => {
    expect(
      shortcutRows([
        { name: '_execute_action', shortcut: '' },
        { name: 'toggle-dub', shortcut: 'Alt+Shift+D' },
        { name: 'toggle-overlay', shortcut: '' },
        { name: 'something-else', shortcut: 'Ctrl+K' },
      ]),
    ).toEqual([
      { name: 'toggle-overlay', keys: undefined },
      { name: 'toggle-dub', keys: 'Alt+Shift+D' },
      { name: '_execute_action', keys: undefined },
    ]);
  });
});

describe('popup shortcut list', () => {
  async function mount(all: Array<{ name: string; shortcut: string }>, openShortcuts = vi.fn()) {
    document.body.innerHTML = '<div id="app"></div>';
    const storage = new MemoryStorage();
    const deps = {
      store: createStore(storage),
      activeTab: async () => ({ id: 7, url: 'https://example.com/v' }),
      sendJob: async () => ({ ok: true, data: { phase: 'idle', progress: 0 } }),
      onJobState: () => {},
      pickRegion: vi.fn(),
      requestOrigin: vi.fn(async () => true),
      readDiag: async () => undefined,
      copyText: vi.fn(async () => {}),
      openBench: vi.fn(),
      testKey: vi.fn(),
      shortcut: async (name: string) => all.find((c) => c.name === name)?.shortcut || undefined,
      shortcuts: async () => all,
      openShortcuts,
      setDub: vi.fn(),
      autoshow: createAutoshow({ permissions: new FakePermissions(), scripting: new FakeScripting(), storage }),
    } as unknown as PopupDeps;
    await mountPopup(document.getElementById('app')!, deps);
    const rows = [...document.querySelectorAll('#shortcuts li')].map(
      (li) => `${(li as HTMLElement).dataset.command}=${li.querySelector('.keys')!.textContent}`,
    );
    return { rows, openShortcuts };
  }

  it('shows each key, and nothing about a clash when all are bound', async () => {
    const { rows, openShortcuts } = await mount([
      { name: 'toggle-overlay', shortcut: 'Alt+Shift+V' },
      { name: 'toggle-dub', shortcut: 'Alt+Shift+D' },
      { name: 'pick-region', shortcut: 'Alt+Shift+R' },
      { name: 'caption-style', shortcut: 'Alt+Shift+C' },
      { name: '_execute_action', shortcut: '' },
    ]);
    expect(rows).toEqual([
      'toggle-overlay=Alt+Shift+V',
      'toggle-dub=Alt+Shift+D',
      'pick-region=Alt+Shift+R',
      'caption-style=Alt+Shift+C',
      '_execute_action=shortcutUnset',
    ]);
    expect((document.querySelector('#shortcuts-box') as HTMLElement).hidden).toBe(false);
    // The popup command has no suggested key: unbound is normal, not a clash.
    expect((document.querySelector('#shortcuts-unset') as HTMLElement).hidden).toBe(true);
    (document.querySelector('#shortcuts-open') as HTMLButtonElement).click();
    expect(openShortcuts).toHaveBeenCalledTimes(1);
    expect(SHORTCUTS_PAGE).toBe('chrome://extensions/shortcuts');
  });

  it('says where to fix a key left empty by a clash', async () => {
    const { rows } = await mount([
      { name: 'toggle-overlay', shortcut: '' },
      { name: 'toggle-dub', shortcut: 'Alt+Shift+D' },
    ]);
    expect(rows).toEqual(['toggle-overlay=shortcutUnset', 'toggle-dub=Alt+Shift+D']);
    expect((document.querySelector('#shortcuts-unset') as HTMLElement).hidden).toBe(false);
  });
});
