// The fleet's six agents on the factory, and where each one's GitHub App is added on GitHub. Kept from the last time someone
// read them who may, such as a fleet admin in fleet setup. A product's team may not read the factory's agent list or its
// GitHub Apps, and still needs these names (docs/github-repo-setup.md). No key and no permission is in it.

import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { parseDataFile } from '../kept-file.ts';

export interface KnownFleet {
  /** Role to agent id. */
  agents: Record<string, string>;
  /** Organization in lower case, then role, to GitHub's page where the app is added to repos. */
  links: Record<string, Record<string, string>>;
}

const strings = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(v && typeof v === 'object' && !Array.isArray(v) ? v : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));

/** The kept id of one agent, if there is one. */
export const keptAgent = async (known: KnownFleetStore | undefined, role: string): Promise<string | undefined> => (await known?.get().catch(() => null))?.agents[role];

export class KnownFleetStore {
  private known: Promise<KnownFleet> | null = null;
  private readonly changes = new ChangeQueue();
  private readonly file?: string;
  /** Without a folder it is kept in memory. */
  constructor(dir?: string) { if (dir) this.file = join(dir, 'known-fleet.json'); }

  get(): Promise<KnownFleet> {
    this.known ??= this.read().catch((err) => { this.known = null; throw err; });
    return this.known;
  }

  private async read(): Promise<KnownFleet> {
    if (!this.file) return { agents: {}, links: {} };
    try {
      const raw = (parseDataFile(await readFile(this.file, 'utf8'), this.file) ?? {}) as Record<string, unknown>;
      return { agents: strings(raw.agents), links: Object.fromEntries(Object.entries((raw.links ?? {}) as object).map(([org, v]) => [org, strings(v)])) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { agents: {}, links: {} };
      throw err;
    }
  }

  /** Adds what was read now. Never fails the read it came from. */
  async note(now: Partial<KnownFleet>): Promise<void> {
    try {
      const known = await this.get();
      const before = JSON.stringify(known);
      Object.assign(known.agents, now.agents);
      for (const [org, links] of Object.entries(now.links ?? {})) known.links[org] = { ...known.links[org], ...links };
      const file = this.file;
      if (!file || JSON.stringify(known) === before) return;
      await mkdir(dirname(file), { recursive: true });
      await this.changes.run(() => writeDataFile(file, JSON.stringify(known, null, 2)));
    } catch {
      // Read again next time, so that what was not written is tried again.
      this.known = null;
      console.warn('[known-fleet] the names of the fleet\'s agents could not be kept');
    }
  }
}
