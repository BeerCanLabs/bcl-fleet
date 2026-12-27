// In-memory store of ad hoc small-work requests after triage has recorded a product.
// Size check and start check update the same record.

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

  async listBacklog(): Promise<SmallWorkRequest[]> {
    return (await this.list()).filter((r) => r.inBacklog);
  }
}

/**
 * Small-work requests kept in <dataDir>/small-work.json, so they survive a portal restart. A change counts only when it
 * is written; if the write fails, the change is undone in memory and the error is thrown.
 */
export class FileSmallWorkStore extends InMemorySmallWorkStore {
  private readonly file: string;

  constructor(dir: string) {
    super();
    this.file = join(dir, 'small-work.json');
    const parsed = readKeptJson(this.file);
    if (parsed === undefined) return;
    const requests = (parsed as { requests?: unknown })?.requests;
    if (!Array.isArray(requests)) throw new KeptFileError(this.file + ' does not hold a list of requests');
    for (const r of requests as SmallWorkRequest[]) {
      if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id || typeof r.productId !== 'string'
        || typeof r.status !== 'string' || typeof r.inBacklog !== 'boolean') {
        throw new KeptFileError(this.file + ' holds an entry that is not a small-work request');
      }
      if (this.requests.has(r.id)) throw new KeptFileError(this.file + ' lists the request ' + r.id + ' twice');
      this.requests.set(r.id, structuredClone(r));
    }
    try {
      assertNoSecrets(parsed);
    } catch (err) {
      throw new KeptFileError(this.file + ' holds something the portal would not have written: ' + (err as Error).message);
    }
  }

  override async put(request: SmallWorkRequest): Promise<SmallWorkRequest> {
    const before = new Map(this.requests);
    const stored = await super.put(request);
    try {
      writeKeptJson(this.file, { requests: [...this.requests.values()] });
    } catch (err) {
      this.requests = before;
      throw err;
    }
    return stored;
  }
}
