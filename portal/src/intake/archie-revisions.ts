// Revision requests: "Send comments to Archie" starts Archie in the factory to revise an epic map from the
// team's comments (docs/archie-intent-map.md, section 6). Records hold run ids, comment ids and plain progress,
// never a token. Kept on disk under the portal data folder.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { isHeldUp, isUnfinished, sameRun, type RunWatch } from '../fleet/run-watch.ts';
import type { Again } from './again.ts';
import type { ArchieRunRecord, ArchieRunState } from './factory-archie.ts';
import type { ArchieEpicMap, ArchieIntentMap } from './archie-result.ts';
import { epicIdOf, epicNumberIn } from './archie-result.ts';
import { parseDataFile } from '../kept-file.ts';
import { START_WAIT_MS } from '../setup/start-attempts.ts';

export interface ArchieRevisionRecord {
  id: string;
  productId: string;
  /** What a person wrote to Archie on the map's page, when this is a turn of that talk and not comments that were sent. */
  said?: string;
  /** What Archie answered to it. */
  answer?: string;
  /** The product's team on the factory. */
  teamId?: string;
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
  /** The intent map skill Archie had. */
  intentMap?: ArchieRunRecord['intentMap'];
  /** The factory did not say which skill versions Archie has (setup/skill-versions.ts). */
  skillsUnread?: true;
  /** What the portal knows about the run's age and latest read (fleet/run-watch.ts). */
  watch?: RunWatch;
  /** The portal starts him again by itself (again.ts). */
  again?: Again;
}

export class ArchieRevisionStore {
  private records: ArchieRevisionRecord[] = [];
  private readonly dataDir?: string;
  /** Something was noted that the file does not have. */
  private noted = false;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    const path = this.file();
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { revisions?: ArchieRevisionRecord[] };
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
    writeDataFileSync(path, JSON.stringify({ revisions: this.records }, null, 2));
    this.noted = false;
  }

  newId(): string {
    return randomUUID();
  }

  put(record: ArchieRevisionRecord): ArchieRevisionRecord {
    const { run, changed } = this.set(record);
    if (changed || this.noted) this.save();
    return run;
  }

  /** What a page view learnt about a run that is still going: kept in memory until the next save. */
  note(record: ArchieRevisionRecord): ArchieRevisionRecord {
    const { run, changed } = this.set(record);
    if (changed) this.noted = true;
    return run;
  }

  saveNoted(): void { if (this.noted) this.save(); }

  private set(record: ArchieRevisionRecord): { run: ArchieRevisionRecord; changed: boolean } {
    const stored = this.records.find((r) => r.id === record.id);
    if (stored && sameRun(record, stored)) return { run: structuredClone(stored), changed: false };
    const next = { ...record, updatedAt: new Date().toISOString() };
    const i = this.records.findIndex((r) => r.id === next.id);
    if (i >= 0) this.records[i] = next;
    else this.records.push(next);
    return { run: structuredClone(next), changed: true };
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

  /** The run that Archie works on this map with now, whichever record it is on: a message can be sent again after later ones. */
  busy(productId: string, mapId: string): ArchieRevisionRecord | null {
    return this.listForMap(productId, mapId).findLast((r) => isUnfinished(r.state) && !isHeldUp(r)) ?? null;
  }

  /**
   * A start the factory did not confirm, while the portal still looks for its run. Archie may be working on this map, and another
   * start would be a second run, so until then only the same message or the same comments are sent again ("Try again").
   */
  unconfirmed(productId: string, mapId: string, now: number): ArchieRevisionRecord | null {
    return this.listForMap(productId, mapId).findLast((r) => r.state === 'unknown' && now < Date.parse(r.watch?.since ?? r.sentAt) + START_WAIT_MS) ?? null;
  }

  /** The team goes on without a run that is held up, so what it still brings is not used. */
  leaveHeldUp(productId: string, mapId: string): void {
    for (const r of this.listForMap(productId, mapId).filter(isHeldUp)) {
      const why = `Archie's run ${r.runId} was held up, and the team went on without it.`;
      this.put({ ...r, state: 'failed', progress: why, failure: why });
    }
  }

  /** The latest time comments were sent. */
  latestSent(productId: string, mapId: string): ArchieRevisionRecord | null {
    return this.listForMap(productId, mapId).findLast((r) => r.said === undefined) ?? null;
  }

  /** The talk with Archie on this map, a turn each. */
  talk(productId: string, mapId: string): ArchieRevisionRecord[] {
    return this.listForMap(productId, mapId).filter((r) => r.said !== undefined);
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
    ...(r.intentMap ? { intentMap: r.intentMap } : {}),
    ...(r.again ? { try: r.again.try } : {}),
    sentAt: r.sentAt,
    updatedAt: r.updatedAt,
  };
}

export const revisionPending = (r: ArchieRevisionRecord | null): boolean =>
  Boolean(r && isUnfinished(r.state));

/** The epic number a stored epic map id names: epic-18 or epic-40-engagement-loop gives 18 or 40. */
export function epicNumberOfMapId(mapId: string): number | null {
  const m = /^epic-(\d+)(?:-|$)/.exec(mapId);
  return m ? Number(m[1]) : null;
}

/**
 * Pick the revised epic map for a map id from Archie's returned intent map: the one with the stored map's epic id, else the one
 * whose epic number is the map id's number, when that number is the stored epic's own and not only the portal's. When none has that number, the only returned epic map (when the reply has no initiative
 * map) is used only if it does not name a different epic. It names a different epic when its epic number differs
 * from the map id's number, or, when it has no epic number, when its epic id differs from the stored map's epic
 * id. Null when there is no revised map for this epic.
 */
export function revisedEpicFor(map: ArchieIntentMap, mapId: string, storedMap?: unknown): ArchieEpicMap | null {
  const n = epicNumberOfMapId(mapId);
  const sameEpic = map.epics.filter((e) => epicIdOf(storedMap) !== null && epicIdOf(e.json) === epicIdOf(storedMap));
  if (sameEpic.length === 1) return sameEpic[0]!;
  const portalsOwn = storedMap !== undefined && epicNumberIn(storedMap) === null;
  const byNumber = n === null || portalsOwn ? undefined : map.epics.find((e) => epicNumberIn(e.json) === n);
  if (byNumber) return byNumber;
  if (map.epics.length !== 1 || map.initiative) return null;
  const only = map.epics[0]!;
  const storedId = epicIdOf(storedMap);
  const returnedId = epicIdOf(only.json);
  const sameId = storedId !== null && returnedId !== null && storedId === returnedId;
  const named = epicNumberIn(only.json);
  if (named !== null && n !== null) return sameId ? only : null;
  if (storedId !== null && returnedId !== null && !sameId) return null;
  return only;
}
