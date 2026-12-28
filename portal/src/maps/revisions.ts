// Epic map revisions published by Archie. Earlier revisions stay available.

import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { normalizeMap, type NormalizedMap } from '../../../packages/map-design-system/src/model.ts';
import { getCatalogMap } from './catalog.ts';
import { parseDataFile } from '../kept-file.ts';

export interface MapRevision {
  productId: string;
  mapId: string;
  revision: number;
  data: unknown;
  summary: string[];
  publishedBy: string;
  publishedAt: string;
}

export class RevisionError extends Error {
  readonly code: 'revision_not_found' | 'revision_invalid';
  readonly errors: string[];
  constructor(code: RevisionError['code'], errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

function key(productId: string, mapId: string): string {
  return `${productId}::${mapId}`;
}

export class MapRevisionStore {
  private revisions = new Map<string, MapRevision[]>();
  private readonly dataDir?: string;
  /** Products with a first revision that only a page view has asked for, so it is not in the file. */
  private readonly unsaved = new Set<string>();

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
  }

  private file(productId: string): string | null {
    return this.dataDir ? join(this.dataDir, 'map-revisions', `${productId}.json`) : null;
  }

  private load(productId: string): void {
    const path = this.file(productId);
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { revisions?: MapRevision[] };
      for (const rev of snap.revisions ?? []) {
        const k = key(rev.productId, rev.mapId);
        const list = this.revisions.get(k) ?? [];
        if (!list.some((x) => x.revision === rev.revision)) list.push(rev);
        list.sort((a, b) => a.revision - b.revision);
        this.revisions.set(k, list);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(productId: string): void {
    const path = this.file(productId);
    if (!path || !this.dataDir) return;
    mkdirSync(join(this.dataDir, 'map-revisions'), { recursive: true });
    const revisions = [...this.revisions.values()].flat().filter((r) => r.productId === productId);
    writeDataFileSync(path, JSON.stringify({ revisions }, null, 2));
    this.unsaved.delete(productId);
  }

  /** Stores what was only shown so far. Called before anything is recorded about a map: a comment, an approval. */
  keep(productId: string): void {
    if (this.unsaved.has(productId)) this.save(productId);
  }

  seed(opts: {
    productId: string;
    mapId: string;
    data: unknown;
    summary?: string[];
  }, save = true): MapRevision {
    this.load(opts.productId);
    const k = key(opts.productId, opts.mapId);
    const existing = this.revisions.get(k);
    if (existing?.length) {
      if (save) this.keep(opts.productId);
      return structuredClone(existing[existing.length - 1]!);
    }
    const first: MapRevision = {
      productId: opts.productId,
      mapId: opts.mapId,
      revision: 1,
      data: structuredClone(opts.data),
      summary: opts.summary?.slice() ?? ['Archie published the first epic map.'],
      publishedBy: 'archie',
      publishedAt: new Date().toISOString(),
    };
    this.revisions.set(k, [first]);
    if (save) this.save(opts.productId);
    else this.unsaved.add(opts.productId);
    return structuredClone(first);
  }

  /** The latest revision. A map without one gets its first here, in memory only, because reading a map writes nothing. */
  ensure(productId: string, mapId: string, seedData?: unknown): MapRevision {
    this.load(productId);
    const k = key(productId, mapId);
    const existing = this.revisions.get(k);
    if (existing?.length) return structuredClone(existing[existing.length - 1]!);
    if (seedData !== undefined) {
      return this.seed({ productId, mapId, data: seedData }, false);
    }
    const catalog = getCatalogMap(mapId);
    if (!catalog || catalog.map.kind !== 'epic-map') {
      throw new RevisionError('revision_invalid', ['only epic maps have Archie revisions']);
    }
    return this.seed({ productId, mapId, data: catalog.data }, false);
  }

  list(productId: string, mapId: string, seedData?: unknown): MapRevision[] {
    this.ensure(productId, mapId, seedData);
    return structuredClone(this.revisions.get(key(productId, mapId)) ?? []);
  }

  current(productId: string, mapId: string, seedData?: unknown): MapRevision {
    const list = this.list(productId, mapId, seedData);
    return list[list.length - 1]!;
  }

  get(productId: string, mapId: string, revision: number, seedData?: unknown): MapRevision {
    const found = this.list(productId, mapId, seedData).find((r) => r.revision === revision);
    if (!found) throw new RevisionError('revision_not_found', [`revision ${revision} is not available`]);
    return found;
  }

  /** Stored revisions of a map, without seeding one. */
  stored(productId: string, mapId: string): MapRevision[] {
    this.load(productId);
    return structuredClone(this.revisions.get(key(productId, mapId)) ?? []);
  }

  /** What these revisions say, undefined for one that is not stored. The file is read once for all of them. */
  dataOf(productId: string, wanted: Array<{ mapId: string; revision: number }>): unknown[] {
    this.load(productId);
    return wanted.map((w) => structuredClone(this.revisions.get(key(productId, w.mapId))?.find((r) => r.revision === w.revision)?.data));
  }

  /** True when this product map already has a stored revision. */
  has(productId: string, mapId: string): boolean {
    this.load(productId);
    return Boolean(this.revisions.get(key(productId, mapId))?.length);
  }

  /**
   * Store a map Archie published: the first revision when none exists, else the next revision.
   * Unlike seed, a later map from Archie is kept as a new revision.
   */
  record(opts: {
    productId: string;
    mapId: string;
    data: unknown;
    summary: string[];
    publishedBy?: string;
  }): MapRevision {
    this.load(opts.productId);
    const k = key(opts.productId, opts.mapId);
    const list = this.revisions.get(k) ?? [];
    const next: MapRevision = {
      productId: opts.productId,
      mapId: opts.mapId,
      revision: (list[list.length - 1]?.revision ?? 0) + 1,
      data: structuredClone(opts.data),
      summary: opts.summary.slice(),
      publishedBy: opts.publishedBy ?? 'archie',
      publishedAt: new Date().toISOString(),
    };
    list.push(next);
    this.revisions.set(k, list);
    this.save(opts.productId);
    return structuredClone(next);
  }

  publish(opts: {
    productId: string;
    mapId: string;
    data: unknown;
    summary: string[];
    publishedBy: string;
  }): MapRevision {
    const current = this.current(opts.productId, opts.mapId);
    const next: MapRevision = {
      productId: opts.productId,
      mapId: opts.mapId,
      revision: current.revision + 1,
      data: structuredClone(opts.data),
      summary: opts.summary.slice(),
      publishedBy: opts.publishedBy,
      publishedAt: new Date().toISOString(),
    };
    const k = key(opts.productId, opts.mapId);
    const list = this.revisions.get(k) ?? [];
    list.push(next);
    this.revisions.set(k, list);
    this.save(opts.productId);
    return structuredClone(next);
  }
}

export function revisionMap(revision: MapRevision): NormalizedMap {
  return normalizeMap(revision.data);
}
