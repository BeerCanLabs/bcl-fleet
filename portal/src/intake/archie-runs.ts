// Archie runs started by a submitted PRD (docs/archie-intent-map.md). One record per session with Archie.
// Records hold run ids and plain progress, never a token. Kept on disk under the portal data folder.

import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { sameRun } from '../fleet/run-watch.ts';
import type { ArchieRunRecord } from './factory-archie.ts';
import { parseDataFile } from '../kept-file.ts';

export class ArchieRunStore {
  private runs = new Map<string, ArchieRunRecord>();
  private readonly dataDir?: string;
  /** Something was noted that the file does not have. */
  private noted = false;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    const path = this.file();
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { runs?: ArchieRunRecord[] };
      for (const run of snap.runs ?? []) this.runs.set(run.sessionId, run);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private file(): string | null {
    return this.dataDir ? join(this.dataDir, 'archie-runs.json') : null;
  }

  private save(): void {
    const path = this.file();
    if (!path || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    writeDataFileSync(path, JSON.stringify({ runs: [...this.runs.values()] }, null, 2));
    this.noted = false;
  }

  /** Stores a record. An unchanged one is not written again, so `updatedAt` is the time of the last real change. */
  put(record: ArchieRunRecord): ArchieRunRecord {
    const { run, changed } = this.set(record);
    if (changed || this.noted) this.save();
    return run;
  }

  /** What a page view learnt about a run that is still going: kept in memory until the next save. */
  note(record: ArchieRunRecord): ArchieRunRecord {
    const { run, changed } = this.set(record);
    if (changed) this.noted = true;
    return run;
  }

  saveNoted(): void { if (this.noted) this.save(); }

  private set(record: ArchieRunRecord): { run: ArchieRunRecord; changed: boolean } {
    const stored = this.runs.get(record.sessionId);
    if (stored && sameRun(record, stored)) return { run: structuredClone(stored), changed: false };
    const next = { ...record, updatedAt: new Date().toISOString() };
    this.runs.set(next.sessionId, next);
    return { run: structuredClone(next), changed: true };
  }

  get(sessionId: string): ArchieRunRecord | null {
    const r = this.runs.get(sessionId);
    return r ? structuredClone(r) : null;
  }

  listForProduct(productId: string): ArchieRunRecord[] {
    return [...this.runs.values()]
      .filter((r) => r.productId === productId)
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
      .map((r) => structuredClone(r));
  }

  latestForProduct(productId: string): ArchieRunRecord | null {
    return this.listForProduct(productId).at(-1) ?? null;
  }
}

const UPGRADE = 'A factory admin installs it with factory fleet upgrade.';

/** Which intent map skill Archie had for a run, so a map can be traced to its version, and whether a newer one existed. */
export function intentMapLine(info: ArchieRunRecord['intentMap']): string {
  if (!info) return '';
  const { newest } = info;
  if (!info.version) {
    return `The factory did not say which version of the intent map skill Archie has.${newest ? ` The newest is ${newest.version}. ${UPGRADE}` : ''}`;
  }
  const had = `Intent map ${info.version}${info.commit ? `, commit ${info.commit}` : ''}`;
  if (info.upToDate) return `${had} (the latest when the run started).`;
  if (newest) return `${had}. A newer one exists: ${newest.version}. ${UPGRADE}`;
  return `${had}. This may be an older copy: the latest could not be confirmed when the run started.`;
}

export function publicArchieRun(run: ArchieRunRecord) {
  return {
    sessionId: run.sessionId,
    productId: run.productId,
    runner: run.runner,
    ...(run.runner === 'factory' ? { archieAgentId: run.archieAgentId } : {}),
    runId: run.runId,
    state: run.state,
    progress: run.progress,
    ...(run.failure ? { failure: run.failure } : {}),
    ...(run.draftRevision ? { draftRevision: run.draftRevision } : {}),
    ...(run.intentMap ? { intentMap: run.intentMap } : {}),
    ...(run.again ? { try: run.again.try } : {}),
    submittedBy: run.submittedBy,
    submittedAt: run.submittedAt,
    updatedAt: run.updatedAt,
  };
}
