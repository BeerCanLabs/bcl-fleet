// In-memory store of ad hoc small-work requests after triage has recorded a product.
// Size check and start check update the same record.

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
}

export class InMemorySmallWorkStore {
  private requests = new Map<string, SmallWorkRequest>();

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
