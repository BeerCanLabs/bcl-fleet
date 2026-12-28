// Fleet admin settings store: in-memory and JSON-file implementations.
// One record for the fleet. Writes refuse secrets and invalid names/rules.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { checkedSettings, EMPTY_SETTINGS, fillSettings, type FleetAdminSettings } from './schema.ts';
import { parseDataFile } from '../kept-file.ts';

/** A write that leaves out the DRAFT answer, who may create repos or whether Thanos may deploy keeps the saved one, so older clients do not erase it. */
function keepAnswers(input: unknown, current: FleetAdminSettings): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  return { draft: { ...current.draft }, repo_creation: { ...current.repo_creation }, thanos: { ...current.thanos }, ...(input as Record<string, unknown>) };
}

/** Who answered and when come from the portal: an unchanged answer keeps its record, whatever the request says. */
function stamped(clean: FleetAdminSettings, current: FleetAdminSettings, by: string, at: string): FleetAdminSettings {
  const who = clean.repo_creation.who;
  const repo_creation = !who ? { who: '', answered_by: '', answered_at: '' }
    : who === current.repo_creation.who ? { ...current.repo_creation } : { who, answered_by: by, answered_at: at };
  const deploys = clean.thanos.deploys;
  const thanos = !deploys ? { deploys: '', answered_by: '', answered_at: '' }
    : deploys === current.thanos.deploys ? { ...current.thanos } : { deploys, answered_by: by, answered_at: at };
  return { ...clean, repo_creation, thanos };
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
    const at = new Date().toISOString();
    const clean = checkedSettings(keepAnswers(settings, this.current));
    this.current = record(stamped(clean, this.current, updatedBy, at), { by: updatedBy, at });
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
      const raw = parseDataFile(await readFile(this.file, 'utf8'), this.file) as AdminSettingsRecord;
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
    const at = new Date().toISOString();
    const current = await this.get();
    const clean = checkedSettings(keepAnswers(settings, current));
    await mkdir(this.dir, { recursive: true });
    const next = record(stamped(clean, current, updatedBy, at), { by: updatedBy, at });
    await writeDataFile(this.file, JSON.stringify(next, null, 2));
    return next;
  }
}
