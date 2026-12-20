// Epic map revisions published by Archie. Earlier revisions stay available.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeMap, type NormalizedMap } from '../../../packages/map-design-system/src/model.ts';
import { getCatalogMap } from './catalog.ts';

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
      const snap = JSON.parse(readFileSync(path, 'utf8')) as { revisions?: MapRevision[] };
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
    writeFileSync(path, JSON.stringify({ revisions }, null, 2));
  }

  ensure(productId: string, mapId: string): MapRevision {
    this.load(productId);
    const k = key(productId, mapId);
    const existing = this.revisions.get(k);
    if (existing?.length) return structuredClone(existing[existing.length - 1]!);
    const catalog = getCatalogMap(mapId);
    if (!catalog || catalog.map.kind !== 'epic-map') {
      throw new RevisionError('revision_invalid', ['only epic maps have Archie revisions']);
    }
    const first: MapRevision = {
      productId,
      mapId,
      revision: 1,
      data: structuredClone(catalog.data),
      summary: ['Archie published the first epic map.'],
      publishedBy: 'archie',
      publishedAt: new Date().toISOString(),
    };
    this.revisions.set(k, [first]);
    this.save(productId);
    return structuredClone(first);
  }

  list(productId: string, mapId: string): MapRevision[] {
    this.ensure(productId, mapId);
    return structuredClone(this.revisions.get(key(productId, mapId)) ?? []);
  }

  current(productId: string, mapId: string): MapRevision {
    const list = this.list(productId, mapId);
    return list[list.length - 1]!;
  }

  get(productId: string, mapId: string, revision: number): MapRevision {
    const found = this.list(productId, mapId).find((r) => r.revision === revision);
    if (!found) throw new RevisionError('revision_not_found', [`revision ${revision} is not available`]);
    return found;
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
