// In-memory store of ad hoc small-work requests after triage has recorded a product.
// Size check and start check update the same record.

import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import { KeptFileError, readKeptJson, writeKeptJson } from '../kept-file.ts';
import type { SizeCheck } from './size.ts';
import type { StartCheck } from './start.ts';

export type ProductSource = 'registered' | 'fallback';
export type SmallWorkStatus = 'triaged' | 'sized' | 'grooming' | 'waiting' | 'refused' | 'started';

export interface SmallWorkRequest {
  id: string;
  repo: string;
  title: string;
  body?: string;
  productId: string;
  productSource: ProductSource;
  status: SmallWorkStatus;
  /** True until the start check allows the work to begin. */
  inBacklog: boolean;
  createdAt: string;
  sizeCheck?: SizeCheck;
  startCheck?: StartCheck;
  startedAt?: string;
  /** The signed-in person who submitted it. Absent when an agent did, and on requests from before it was recorded. */
  submittedBy?: string;
}

export class InMemorySmallWorkStore {
  protected requests = new Map<string, SmallWorkRequest>();

  async put(request: SmallWorkRequest): Promise<SmallWorkRequest> {
    const stored = structuredClone(request);
    this.requests.set(stored.id, stored);
    return structuredClone(stored);
  }

  async get(id: string): Promise<SmallWorkRequest | null> {
    const found = this.requests.get(id);
    return found ? structuredClone(found) : null;
  }

  async list(): Promise<SmallWorkRequest[]> {
    return [...this.requests.values()].map((r) => structuredClone(r));
  }

  /** How many of a person's requests nobody has sized yet. */
  countUnsized(submittedBy: string): number {
    let n = 0;
    for (const r of this.requests.values()) if (r.status === 'triaged' && r.submittedBy === submittedBy) n += 1;
    return n;
  }

  async listBacklog(): Promise<SmallWorkRequest[]> {
    return (await this.list()).filter((r) => r.inBacklog);
  }
}

/** What a request's file may be called. The portal makes the ids itself. */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/**
 * Small-work requests kept in the data folder, so they survive a portal restart. Each request has a file of its own,
 * <dataDir>/small-work/<id>.json, so a change costs the same however many there are. <dataDir>/small-work.json holds the
 * requests from before that; it is read and not changed, and a request's own file comes first. A change counts only when
 * it is written, and only then seen.
 */
export class FileSmallWorkStore extends InMemorySmallWorkStore {
  private readonly earlier: string;
  private readonly folder: string;

  constructor(dir: string) {
    super();
    this.earlier = join(dir, 'small-work.json');
    this.folder = join(dir, 'small-work');
    const parsed = readKeptJson(this.earlier);
    if (parsed !== undefined) {
      const requests = (parsed as { requests?: unknown } | null)?.requests;
      if (!Array.isArray(requests)) throw new KeptFileError(this.earlier + ' does not hold a list of requests');
      for (const r of requests as SmallWorkRequest[]) {
        this.check(this.earlier, r);
        if (this.requests.has(r.id)) throw new KeptFileError(this.earlier + ' lists the request ' + r.id + ' twice');
        this.requests.set(r.id, structuredClone(r));
      }
    }
    if (!existsSync(this.folder)) return;
    const own: SmallWorkRequest[] = [];
    for (const name of readdirSync(this.folder)) {
      if (!name.endsWith('.json')) continue; // a temporary file of a write that did not finish
      const file = join(this.folder, name);
      const r = readKeptJson(file) as SmallWorkRequest;
      this.check(file, r);
      if (r.id + '.json' !== name) throw new KeptFileError(file + ' holds another request');
      own.push(r);
    }
    // In the order they were made, as before.
    for (const r of own.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))) this.requests.set(r.id, r);
  }

  private check(file: string, r: SmallWorkRequest): void {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id || typeof r.productId !== 'string'
      || typeof r.status !== 'string' || typeof r.inBacklog !== 'boolean') {
      throw new KeptFileError(file + ' holds an entry that is not a small-work request');
    }
    try {
      assertNoSecrets(r);
    } catch (err) {
      throw new KeptFileError(file + ' holds something the portal would not have written: ' + (err as Error).message);
    }
  }

  override async put(request: SmallWorkRequest): Promise<SmallWorkRequest> {
    if (!FILE_ID.test(request.id)) throw new Error('a small-work request id is letters, digits, dash and underscore');
    // Written before it is seen: nobody is told about a change that was not kept.
    mkdirSync(this.folder, { recursive: true });
    if (!existsSync(this.earlier)) writeKeptJson(this.earlier, { requests: [] });
    writeKeptJson(join(this.folder, request.id + '.json'), request);
    return super.put(request);
  }
}
