// A locked epic map revision. Approval stores the revision the team agreed on; Flo starts only when the owner tells Flo to go.

import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { FlowRunRecord } from '../registry/product.ts';
import { parseDataFile } from '../kept-file.ts';

export interface MapLock {
  productId: string;
  mapId: string;
  revision: number;
  /** Fingerprint of the map that was approved. Missing on locks from before it was recorded. */
  contentHash?: string;
  approvedBy: string;
  /** The person's own AI that sent it, by the name it gave itself, because they told it to. */
  throughAi?: string;
  role: string;
  lockedAt: string;
  /** The epic issue whose work this approval is for: the first one that was Ready with it. Not used once an approved map names its epic. */
  epicIssue?: number;
  flow: FlowRunRecord;
}

export class LockError extends Error {
  readonly code: 'map_locked' | 'approval_refused' | 'approval_invalid';
  readonly errors: string[];
  constructor(code: LockError['code'], errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

function key(productId: string, mapId: string): string {
  return `${productId}::${mapId}`;
}

export class MapLockStore {
  private locks = new Map<string, MapLock>();
  private readonly dataDir?: string;
  /** What page views learnt about a lock's run, with the stored record it is newer than. */
  private readonly noted = new Map<string, { stored: FlowRunRecord; flow: FlowRunRecord }>();

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
  }

  private file(productId: string): string | null {
    return this.dataDir ? join(this.dataDir, 'map-locks', `${productId}.json`) : null;
  }

  private load(productId: string): void {
    const path = this.file(productId);
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { locks?: MapLock[] };
      for (const lock of snap.locks ?? []) {
        const k = key(lock.productId, lock.mapId);
        const noted = this.noted.get(k);
        if (noted && isDeepStrictEqual(noted.stored, lock.flow)) lock.flow = structuredClone(noted.flow);
        else this.noted.delete(k); // another process stored something newer
        this.locks.set(k, lock);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(productId: string): void {
    const path = this.file(productId);
    if (!path || !this.dataDir) return;
    mkdirSync(join(this.dataDir, 'map-locks'), { recursive: true });
    const locks = [...this.locks.values()].filter((lock) => lock.productId === productId);
    writeDataFileSync(path, JSON.stringify({ locks }, null, 2));
    for (const lock of locks) this.noted.delete(key(lock.productId, lock.mapId));
  }

  get(productId: string, mapId: string): MapLock | null {
    this.load(productId);
    const found = this.locks.get(key(productId, mapId));
    return found ? structuredClone(found) : null;
  }

  /** Every locked map of a product. */
  list(productId: string): MapLock[] {
    this.load(productId);
    return [...this.locks.values()].filter((lock) => lock.productId === productId).map((lock) => structuredClone(lock));
  }

  isLocked(productId: string, mapId: string): boolean {
    return this.get(productId, mapId) !== null;
  }

  /** Replace the Flo record on an existing lock (the owner's go, or a refreshed factory run). */
  setFlow(productId: string, mapId: string, flow: FlowRunRecord): MapLock | null {
    assertNoSecrets(flow);
    this.load(productId);
    const found = this.locks.get(key(productId, mapId));
    if (!found) return null;
    if (isDeepStrictEqual(found.flow, flow) && !this.noted.has(key(productId, mapId))) return structuredClone(found); // nothing new to write
    const next = { ...found, flow: structuredClone(flow) };
    this.locks.set(key(productId, mapId), next);
    this.save(productId);
    return structuredClone(next);
  }

  /** Says which epic issue the approval is for, and returns the one that is kept: the first one said. */
  tieEpic(productId: string, mapId: string, epicIssue: number): number | undefined {
    this.load(productId);
    const found = this.locks.get(key(productId, mapId));
    if (!found || found.epicIssue !== undefined) return found?.epicIssue;
    this.locks.set(key(productId, mapId), { ...found, epicIssue });
    this.save(productId);
    return epicIssue;
  }

  /** What a page view learnt about a lock's run that is still going: kept in memory until the next save. */
  noteFlow(productId: string, mapId: string, flow: FlowRunRecord): MapLock | null {
    assertNoSecrets(flow);
    this.load(productId);
    const k = key(productId, mapId);
    const found = this.locks.get(k);
    if (!found) return null;
    if (!isDeepStrictEqual(found.flow, flow)) {
      this.noted.set(k, { stored: this.noted.get(k)?.stored ?? structuredClone(found.flow), flow: structuredClone(flow) });
      this.locks.set(k, { ...found, flow: structuredClone(flow) });
    }
    return structuredClone(this.locks.get(k)!);
  }

  saveNoted(): void {
    for (const productId of new Set([...this.noted.keys()].map((k) => k.slice(0, k.indexOf('::'))))) {
      this.load(productId);
      this.save(productId);
    }
  }

  lock(record: MapLock): MapLock {
    assertNoSecrets(record);
    this.load(record.productId);
    const existing = this.locks.get(key(record.productId, record.mapId));
    if (existing) {
      throw new LockError('map_locked', [`this epic map is already locked at revision ${existing.revision}`]);
    }
    this.locks.set(key(record.productId, record.mapId), structuredClone(record));
    this.save(record.productId);
    return structuredClone(record);
  }
}
