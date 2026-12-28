// People the portal has seen sign in (#103). Guided setup offers them as structured picks for the
// tech lead and product manager, so team members are recorded by their factory identity
// (for example user:dale.sackrider), which approvals and product access compare exactly.
// Only the factory actor is kept: no token, no email.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { parseDataFile } from '../kept-file.ts';

export interface KnownPeopleStore {
  add(principal: string): Promise<void>;
  list(): Promise<string[]>;
}

export class InMemoryKnownPeopleStore implements KnownPeopleStore {
  protected people = new Set<string>();
  async add(principal: string) { if (principal) this.people.add(principal); }
  async list() { return [...this.people].sort((a, b) => a.localeCompare(b)); }
}

/** One JSON file of factory actors that have signed in to the portal. */
export class FileKnownPeopleStore extends InMemoryKnownPeopleStore {
  private readonly dir: string;
  private readonly file: string;
  private readonly changes = new ChangeQueue();
  private loaded: Promise<void> | null = null;
  constructor(dir: string) {
    super();
    this.dir = dir;
    this.file = join(dir, 'known-people.json');
  }
  private load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = parseDataFile(await readFile(this.file, 'utf8'), this.file) as unknown;
        if (Array.isArray(raw)) raw.forEach((p) => { if (typeof p === 'string' && p) this.people.add(p); });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    })();
    return this.loaded;
  }
  override async list() { await this.load(); return super.list(); }
  override async add(principal: string) {
    await this.load();
    if (!principal || this.people.has(principal)) return;
    this.people.add(principal);
    await mkdir(this.dir, { recursive: true });
    await this.changes.run(() => writeDataFile(this.file, JSON.stringify([...this.people].sort(), null, 2)));
  }
}
