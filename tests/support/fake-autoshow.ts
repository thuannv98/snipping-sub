import type { PermissionsApi, ScriptRegistration, ScriptingApi } from '../../lib/autoshow';

/**
 * In-memory chrome.permissions. `answer` decides what the next `request` does for a pattern not granted yet; a granted
 * pattern answers true at once, like Chrome.
 */
export class FakePermissions implements PermissionsApi {
  readonly granted = new Set<string>();
  answer: 'grant' | 'deny' | 'throw' = 'grant';
  readonly requests: string[][] = [];

  async request(p: { origins: string[] }): Promise<boolean> {
    this.requests.push([...p.origins]);
    if (p.origins.every((o) => this.granted.has(o))) return true;
    if (this.answer === 'throw') throw new Error('Could not request permissions: no user gesture');
    if (this.answer === 'deny') return false;
    for (const o of p.origins) this.granted.add(o);
    return true;
  }

  async contains(p: { origins: string[] }): Promise<boolean> {
    return p.origins.every((o) => this.granted.has(o));
  }

  async remove(p: { origins: string[] }): Promise<boolean> {
    for (const o of p.origins) this.granted.delete(o);
    return true;
  }
}

/** In-memory chrome.scripting registrations. Like Chrome, a duplicate id or an unknown id to unregister throws. */
export class FakeScripting implements ScriptingApi {
  readonly scripts = new Map<string, ScriptRegistration>();

  async registerContentScripts(scripts: ScriptRegistration[]): Promise<void> {
    for (const s of scripts) if (this.scripts.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
    for (const s of scripts) this.scripts.set(s.id, structuredClone(s));
  }

  async getRegisteredContentScripts(filter?: { ids?: string[] }): Promise<ScriptRegistration[]> {
    const all = [...this.scripts.values()];
    return (filter?.ids ? all.filter((s) => filter.ids!.includes(s.id)) : all).map((s) => structuredClone(s));
  }

  async unregisterContentScripts(filter?: { ids?: string[] }): Promise<void> {
    const ids = filter?.ids ?? [...this.scripts.keys()];
    for (const id of ids) if (!this.scripts.has(id)) throw new Error(`Nonexistent script ID '${id}'`);
    for (const id of ids) this.scripts.delete(id);
  }
}
