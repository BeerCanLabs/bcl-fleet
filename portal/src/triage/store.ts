// In-memory store of ad hoc small-work requests after triage has recorded a product.
// Size check updates the same record. Start check is a later slice.

import type { SizeCheck } from './size.ts';

export type ProductSource = 'registered' | 'fallback';
export type SmallWorkStatus = 'triaged' | 'sized' | 'grooming';

export interface SmallWorkRequest {
  id: string;
  repo: string;
  title: string;
  body?: string;
  productId: string;
  productSource: ProductSource;
  status: SmallWorkStatus;
  /** Every request stays in the backlog until a later start check allows work to begin. */
  inBacklog: true;
  createdAt: string;
  sizeCheck?: SizeCheck;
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
