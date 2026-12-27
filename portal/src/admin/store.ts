// Fleet admin settings store: in-memory and JSON-file implementations.
// One record for the fleet. Writes refuse secrets and invalid names/rules.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { checkedSettings, EMPTY_SETTINGS, fillSettings, type FleetAdminSettings } from './schema.ts';

/** A write that leaves out the DRAFT answer keeps the saved one, so older settings clients do not erase it. */
function keepDraft(input: unknown, current: FleetAdminSettings): unknown {
  if (input && typeof input === 'object' && !Array.isArray(input) && !('draft' in input)) {
    return { ...(input as Record<string, unknown>), draft: { ...current.draft } };
  }
  return input;
}

export interface AdminSettingsRecord extends FleetAdminSettings {
  updated: { by: string; at: string } | null;
}

export interface AdminSettingsStore {
  get(): Promise<AdminSettingsRecord>;
  put(settings: unknown, updatedBy: string): Promise<AdminSettingsRecord>;
}

function record(settings: FleetAdminSettings, updated: AdminSettingsRecord['updated']): AdminSettingsRecord {
  return { ...structuredClone(settings), updated };
}

export class InMemoryAdminSettingsStore implements AdminSettingsStore {
  private current: AdminSettingsRecord = record(EMPTY_SETTINGS, null);
  async get() { return structuredClone(this.current); }
  async put(settings: unknown, updatedBy: string) {
    const clean = checkedSettings(keepDraft(settings, this.current));
    this.current = record(clean, { by: updatedBy, at: new Date().toISOString() });
    return structuredClone(this.current);
  }
}

/** One JSON file holding the fleet admin settings. Suitable for local and single-node use. */
export class FileAdminSettingsStore implements AdminSettingsStore {
  private readonly dir: string;
  private readonly file: string;
  private readonly changes = new ChangeQueue();
  constructor(dir: string) {
    this.dir = dir;
    this.file = join(dir, 'fleet-settings.json');
  }

  async get(): Promise<AdminSettingsRecord> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as AdminSettingsRecord;
      return record(fillSettings(raw), raw.updated ?? null);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return record(EMPTY_SETTINGS, null);
      throw err;
    }
  }

  async put(settings: unknown, updatedBy: string): Promise<AdminSettingsRecord> {
    return this.changes.run(() => this.putNow(settings, updatedBy));
  }

  private async putNow(settings: unknown, updatedBy: string): Promise<AdminSettingsRecord> {
    const clean = checkedSettings(keepDraft(settings, await this.get()));
    await mkdir(this.dir, { recursive: true });
    const next = record(clean, { by: updatedBy, at: new Date().toISOString() });
    await writeDataFile(this.file, JSON.stringify(next, null, 2));
    return next;
  }
}
