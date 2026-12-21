// Show the saved translation by itself after a page reload (B-07).
//
// Without this the overlay only reaches a tab through the `activeTab` grant of a click ("Show translation"). Here the
// user grants one origin at a time (https only, from the popup, never at install), and the overlay content script is
// registered for that origin with `chrome.scripting.registerContentScripts`. On every page load the script asks the
// service worker for the page's saved translation and draws nothing when there is none.
//
// The origins the user turned on are kept in `chrome.storage.local` under AUTOSHOW_ITEM. That list, not the granted
// permissions, says where the overlay runs: optional host permissions are also granted for a custom API base URL, and
// the overlay must never be registered there. A registration is kept only while both hold:
//   origin in the list  AND  host permission `<origin>/*` granted
// `reconcile` restores that after a browser start or an extension update (registrations may not survive one), and
// `permissionsRemoved` follows a permission taken away outside the extension (chrome://extensions).
//
// No `chrome` here: permissions, scripting and storage come in through AutoshowDeps, so it is unit-tested with fakes.

import type { StorageArea } from './store';

/** Storage item holding the origins the user turned auto-show on for, e.g. `["https://www.douyin.com"]`. */
export const AUTOSHOW_ITEM = 'autoshow.origins';

/** The built overlay content script (`entrypoints/overlay.content/`), as registered. */
export const OVERLAY_SCRIPT = 'content-scripts/overlay.js';

/** Prefix of the registration ids this module owns. One registration per origin: `autoshow:https://www.douyin.com`. */
export const SCRIPT_ID_PREFIX = 'autoshow:';

/** The subset of chrome.permissions used. `browser.permissions` satisfies it. */
export interface PermissionsApi {
  request(p: { origins: string[] }): Promise<boolean>;
  contains(p: { origins: string[] }): Promise<boolean>;
  remove(p: { origins: string[] }): Promise<boolean>;
}

/** A registration, as passed to and read back from chrome.scripting. */
export interface ScriptRegistration {
  id: string;
  matches?: string[];
  js?: string[];
  runAt?: 'document_start' | 'document_end' | 'document_idle';
  allFrames?: boolean;
  persistAcrossSessions?: boolean;
}

/** The subset of chrome.scripting used. `browser.scripting` satisfies it. */
export interface ScriptingApi {
  registerContentScripts(scripts: ScriptRegistration[]): Promise<unknown>;
  getRegisteredContentScripts(filter?: { ids?: string[] }): Promise<ScriptRegistration[]>;
  unregisterContentScripts(filter?: { ids?: string[] }): Promise<unknown>;
}

export interface AutoshowDeps {
  permissions: PermissionsApi;
  scripting: ScriptingApi;
  storage: StorageArea;
}

export interface Autoshow {
  /** Origins auto-show is on for, sorted. */
  list(): Promise<string[]>;
  /**
   * Asks for the host permission of `origin` and, if granted, registers the overlay there. Resolves with whether
   * auto-show is now on. A refusal resolves false and registers nothing. Must be called straight from a click handler,
   * with nothing awaited before it: the permission prompt needs the user gesture, and the request is its first step.
   */
  grant(origin: string): Promise<boolean>;
  /**
   * The service worker's half of a grant made in the popup (`createAutoshowClient`): the popup asked for the permission
   * in its click, and this registers the overlay and adds `origin` to the list, in this module's queue. Resolves false
   * when the permission is not held (refused, or taken back since), and changes nothing then.
   */
  add(origin: string): Promise<boolean>;
  /** Unregisters the overlay for `origin`, forgets it and gives its host permission back. Safe to call twice. */
  revoke(origin: string): Promise<void>;
  /** `chrome.permissions.onRemoved`: drops auto-show for every origin whose permission is gone. */
  permissionsRemoved(patterns: readonly string[]): Promise<void>;
  /** Brings registrations in line with the stored list and the granted permissions. Browser start, extension update. */
  reconcile(): Promise<void>;
}

/** The match pattern (and permission) for an origin: `https://www.douyin.com/*`. */
export function originPattern(origin: string): string {
  return `${origin}/*`;
}

/** The registration id for an origin. */
export function scriptId(origin: string): string {
  return SCRIPT_ID_PREFIX + origin;
}

/**
 * The origin auto-show can be offered for on the page at `url`, or undefined. Only https pages on the default port:
 * the manifest's `optional_host_permissions` is `https://*\/*`, so nothing else could be granted, and a match pattern
 * cannot name a port.
 */
export function autoshowOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    // No wildcard host: the URL parser lets `*` through, and `https://*` would grant every site.
    const plainHost = /^[a-z0-9.-]+$/i.test(u.hostname);
    return u.protocol === 'https:' && plainHost && !u.port ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The https origin a host permission pattern covers (`https://www.douyin.com/*`, `*://www.douyin.com/*`), or undefined
 * for a wildcard host.
 */
function patternOrigin(pattern: string): string | undefined {
  const m = /^(?:https|\*):\/\/([^/*]+)\//.exec(pattern);
  return m ? `https://${m[1]}` : undefined;
}

export function createAutoshow(deps: AutoshowDeps): Autoshow {
  const { permissions, scripting, storage } = deps;
  /** Operations run one after another, so two clicks (or a click and an event) cannot interleave their writes. */
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(op: () => Promise<T>): Promise<T> {
    const next = queue.then(op, op);
    queue = next.catch(() => {});
    return next;
  }

  async function readList(): Promise<string[]> {
    const v = (await storage.get(AUTOSHOW_ITEM))[AUTOSHOW_ITEM];
    return Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string' && !!autoshowOrigin(o)) : [];
  }

  async function writeList(origins: Iterable<string>): Promise<void> {
    await storage.set({ [AUTOSHOW_ITEM]: [...new Set(origins)].sort() });
  }

  async function registeredIds(): Promise<Set<string>> {
    const all = await scripting.getRegisteredContentScripts();
    return new Set(all.map((s) => s.id).filter((id) => id.startsWith(SCRIPT_ID_PREFIX)));
  }

  /** Registers the overlay for `origin` unless it already is. Never registers twice. */
  async function ensureRegistered(origin: string): Promise<void> {
    const id = scriptId(origin);
    if ((await scripting.getRegisteredContentScripts({ ids: [id] })).some((s) => s.id === id)) return;
    try {
      await scripting.registerContentScripts([
        {
          id,
          matches: [originPattern(origin)],
          js: [OVERLAY_SCRIPT],
          runAt: 'document_idle',
          allFrames: false,
          persistAcrossSessions: true,
        },
      ]);
    } catch (e) {
      // Registered meanwhile by another context (popup and service worker share registrations): that is the goal.
      if ((await scripting.getRegisteredContentScripts({ ids: [id] })).some((s) => s.id === id)) return;
      throw e;
    }
  }

  async function ensureUnregistered(origin: string): Promise<void> {
    const id = scriptId(origin);
    if (!(await scripting.getRegisteredContentScripts({ ids: [id] })).some((s) => s.id === id)) return;
    await scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
  }

  async function forget(origin: string): Promise<void> {
    await ensureUnregistered(origin);
    const list = await readList();
    if (list.includes(origin)) await writeList(list.filter((o) => o !== origin));
  }

  return {
    list: () => serial(readList),

    grant(origin) {
      if (autoshowOrigin(origin) !== origin) return Promise.resolve(false);
      // First, and not queued: the permission prompt must open inside the click.
      const asked = permissions.request({ origins: [originPattern(origin)] }).catch(() => false);
      return serial(async () => {
        if (!(await asked)) return false;
        await ensureRegistered(origin);
        await writeList([...(await readList()), origin]);
        return true;
      });
    },

    add(origin) {
      if (autoshowOrigin(origin) !== origin) return Promise.resolve(false);
      return serial(async () => {
        if (!(await permissions.contains({ origins: [originPattern(origin)] }).catch(() => false))) return false;
        await ensureRegistered(origin);
        await writeList([...(await readList()), origin]);
        return true;
      });
    },

    revoke(origin) {
      return serial(async () => {
        await forget(origin);
        await permissions.remove({ origins: [originPattern(origin)] }).catch(() => false);
      });
    },

    permissionsRemoved(patterns) {
      return serial(async () => {
        for (const p of patterns) {
          const origin = patternOrigin(p);
          if (origin) await forget(origin);
        }
      });
    },

    reconcile() {
      return serial(async () => {
        const list = await readList();
        const keep: string[] = [];
        for (const origin of list) {
          const granted = await permissions.contains({ origins: [originPattern(origin)] }).catch(() => false);
          if (granted) {
            keep.push(origin);
            await ensureRegistered(origin);
          } else await ensureUnregistered(origin);
        }
        const wanted = new Set(keep.map(scriptId));
        const stray = [...(await registeredIds())].filter((id) => !wanted.has(id));
        if (stray.length) await scripting.unregisterContentScripts({ ids: stray }).catch(() => {});
        // Also rewrites a stored list that held junk.
        await writeList(keep);
      });
    },
  };
}

/**
 * Auto-show as the popup uses it. The service worker is the only writer of the list (lib/popup-write.ts): it reconciles
 * at startup and follows removed permissions in its own queue, so a popup writing the list itself could interleave with
 * it and lose a site. The popup asks for the permission (it needs the click) and sends the rest to the worker.
 */
export interface AutoshowClientDeps {
  permissions: Pick<PermissionsApi, 'request'>;
  /** Read only. */
  storage: Pick<StorageArea, 'get'>;
  /** Sends an auto-show write to the service worker; undefined when it did not answer. */
  send(msg: AutoshowWriteMsg): Promise<AutoshowWriteReply | undefined>;
}

/** Auto-show writes the popup asks the service worker for. Policy rows: lib/sender-policy.ts. */
export type AutoshowWriteMsg = { to: 'bg'; type: 'autoshow-grant' | 'autoshow-revoke'; origin: string };

/** `on`: whether auto-show is on for the origin once the write is applied. */
export type AutoshowWriteReply = { ok: true; on: boolean } | { ok: false };

export function isAutoshowWriteMsg(m: unknown): m is AutoshowWriteMsg {
  const o = m as { to?: unknown; type?: unknown } | null;
  return o?.to === 'bg' && (o.type === 'autoshow-grant' || o.type === 'autoshow-revoke');
}

/** Applies a popup's auto-show write in the worker's `autoshow` queue. Never throws. */
export async function applyAutoshowWrite(
  autoshow: Pick<Autoshow, 'add' | 'revoke'>,
  msg: AutoshowWriteMsg,
): Promise<AutoshowWriteReply> {
  if (typeof msg.origin !== 'string' || autoshowOrigin(msg.origin) !== msg.origin) return { ok: false };
  try {
    if (msg.type === 'autoshow-grant') return { ok: true, on: await autoshow.add(msg.origin) };
    await autoshow.revoke(msg.origin);
    return { ok: true, on: false };
  } catch {
    return { ok: false };
  }
}

export function createAutoshowClient(deps: AutoshowClientDeps): Pick<Autoshow, 'list' | 'grant' | 'revoke'> {
  return {
    async list() {
      const v = (await deps.storage.get(AUTOSHOW_ITEM))[AUTOSHOW_ITEM];
      return Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string' && !!autoshowOrigin(o)).sort() : [];
    },

    async grant(origin) {
      if (autoshowOrigin(origin) !== origin) return false;
      // First, with nothing awaited before it: the permission prompt must open inside the click.
      if (!(await deps.permissions.request({ origins: [originPattern(origin)] }).catch(() => false))) return false;
      const reply = await deps.send({ to: 'bg', type: 'autoshow-grant', origin });
      if (!reply?.ok) throw new Error('Auto-show could not be turned on');
      return reply.on;
    },

    async revoke(origin) {
      const reply = await deps.send({ to: 'bg', type: 'autoshow-revoke', origin });
      if (!reply?.ok) throw new Error('Auto-show could not be turned off');
    },
  };
}
