// In-memory store of ad hoc small-work requests after triage has recorded a product.

export type ProductSource = 'registered' | 'fallback';

export interface SmallWorkRequest {
  id: string;
  repo: string;
  title: string;
  body?: string;
  productId: string;
  productSource: ProductSource;
  status: 'triaged';
  createdAt: string;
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
}
