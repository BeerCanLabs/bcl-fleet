// Revision requests: "Send comments to Archie" starts Archie in the factory to revise an epic map from the
// team's comments (docs/archie-intent-map.md, section 6). Records hold run ids, comment ids and plain progress,
// never a token. Kept on disk under the portal data folder.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchieRunState } from './factory-archie.ts';
import type { ArchieEpicMap, ArchieIntentMap } from './archie-result.ts';

export interface ArchieRevisionRecord {
  id: string;
  productId: string;
  mapId: string;
  /** The revision the comments were on. */
  fromRevision: number;
  sentBy: string;
  commentIds: string[];
  archieAgentId: string;
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  publishedRevision?: number;
  sentAt: string;
  updatedAt: string;
}

export class ArchieRevisionStore {
  private records: ArchieRevisionRecord[] = [];
  private readonly dataDir?: string;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    const path = this.file();
    if (!path) return;
    try {
      const snap = JSON.parse(readFileSync(path, 'utf8')) as { revisions?: ArchieRevisionRecord[] };
      this.records = snap.revisions ?? [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private file(): string | null {
    return this.dataDir ? join(this.dataDir, 'archie-revisions.json') : null;
  }

  private save(): void {
    const path = this.file();
    if (!path || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(path, JSON.stringify({ revisions: this.records }, null, 2));
  }

  newId(): string {
    return randomUUID();
  }

  put(record: ArchieRevisionRecord): ArchieRevisionRecord {
    const next = { ...record, updatedAt: new Date().toISOString() };
    const i = this.records.findIndex((r) => r.id === next.id);
    if (i >= 0) this.records[i] = next;
    else this.records.push(next);
    this.save();
    return structuredClone(next);
  }

  get(id: string): ArchieRevisionRecord | null {
    const r = this.records.find((x) => x.id === id);
    return r ? structuredClone(r) : null;
  }

  listForMap(productId: string, mapId: string): ArchieRevisionRecord[] {
    return this.records
      .filter((r) => r.productId === productId && r.mapId === mapId)
      .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
      .map((r) => structuredClone(r));
  }

  latestForMap(productId: string, mapId: string): ArchieRevisionRecord | null {
    return this.listForMap(productId, mapId).at(-1) ?? null;
  }

  listForProduct(productId: string): ArchieRevisionRecord[] {
    return this.records.filter((r) => r.productId === productId).map((r) => structuredClone(r));
  }
}

export function publicArchieRevision(r: ArchieRevisionRecord) {
  return {
    id: r.id,
    productId: r.productId,
    mapId: r.mapId,
    fromRevision: r.fromRevision,
    sentBy: r.sentBy,
    archieAgentId: r.archieAgentId,
    runId: r.runId,
    state: r.state,
    progress: r.progress,
    ...(r.failure ? { failure: r.failure } : {}),
    ...(r.publishedRevision ? { publishedRevision: r.publishedRevision } : {}),
    sentAt: r.sentAt,
    updatedAt: r.updatedAt,
  };
}

export const revisionPending = (r: ArchieRevisionRecord | null): boolean =>
  Boolean(r && (r.state === 'queued' || r.state === 'running'));

/** The epic number a stored epic map id names: epic-18 or epic-40-engagement-loop gives 18 or 40. */
export function epicNumberOfMapId(mapId: string): number | null {
  const m = /^epic-(\d+)(?:-|$)/.exec(mapId);
  return m ? Number(m[1]) : null;
}

/**
 * Pick the revised epic map for a map id from Archie's returned intent map: the epic map with the same epic
 * number, or the only returned epic map when there is one. Null when there is none for this map.
 */
export function revisedEpicFor(map: ArchieIntentMap, mapId: string): ArchieEpicMap | null {
  const n = epicNumberOfMapId(mapId);
  const byNumber = n === null ? undefined : map.epics.find((e) => {
    const epic = e.json.epic && typeof e.json.epic === 'object' ? e.json.epic as { number?: unknown } : {};
    return epic.number === n;
  });
  if (byNumber) return byNumber;
  if (map.epics.length === 1 && !map.initiative) return map.epics[0]!;
  return null;
}
