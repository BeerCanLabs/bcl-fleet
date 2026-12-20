// Product registration model and an in-memory registry. Registration is what lets access/ mint tokens for a repo.
// Cost center and biller are not core fields: the optional cost module adds them when it is listed.

import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface RegistrationInput {
  name: string;
  repos: string[];
  techLead: string; // person handle (directory id or GitHub login)
  pm: string;
}

export interface Product extends RegistrationInput {
  productId: string;
  createdAt: string;
  costCenter?: string;
  biller?: string;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;
const CORE_KEYS = new Set(['name', 'repos', 'techLead', 'pm']);

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}

export function validateRegistration(input: Partial<RegistrationInput>, maxRepos = 1): string[] {
  const e: string[] = [];
  if (!input.name || input.name.trim().length < 2) e.push('name is required');
  else if (slugify(input.name).length < 2) e.push('name must contain letters or digits');
  if (!Array.isArray(input.repos) || input.repos.length === 0) e.push('at least one repo is required');
  else {
    if (input.repos.length > maxRepos) e.push(`at most ${maxRepos} repo(s) per product`);
    for (const r of input.repos) if (!REPO_RE.test(r)) e.push(`repo "${r}" must be owner/name`);
    if (new Set(input.repos.map((r) => r.toLowerCase())).size !== input.repos.length) e.push('repos must be unique');
  }
  if (!input.techLead || !HANDLE_RE.test(input.techLead)) e.push('techLead is required');
  if (!input.pm || !HANDLE_RE.test(input.pm)) e.push('pm is required');
  return e;
}

export class RegistrationError extends Error {
  readonly code = 'registration_invalid';
  readonly errors: string[];
  constructor(errors: string[]) { super(`registration_invalid: ${errors.join('; ')}`); this.errors = errors; }
}

export class InMemoryProductRegistry implements ProductRegistry {
  private products = new Map<string, Product>();
  /** Lowercased owner/name -> productId. Lookup is by repo, never a scan of the fleet. */
  private byRepo = new Map<string, string>();

  async register(input: RegistrationInput, maxRepos = 1, extra: Record<string, unknown> = {}): Promise<Product> {
    assertNoSecrets({ ...input, ...extra });
    const errors = validateRegistration(input, maxRepos);
    const productId = slugify(input.name ?? '');
    if (this.products.has(productId)) errors.push(`product id ${productId} already exists`);
    for (const r of input.repos ?? []) {
      const owner = await this.productForRepo(r);
      if (owner) errors.push(`repo ${r} is already claimed by ${owner.productId}`);
    }
    if (errors.length) throw new RegistrationError(errors);
    const p: Product = {
      name: input.name,
      repos: structuredClone(input.repos),
      techLead: input.techLead,
      pm: input.pm,
      productId,
      createdAt: new Date().toISOString(),
    };
    // Callers that register directly (not through the portal route) may still pass costCenter on the input.
    const inputCost = (input as { costCenter?: unknown }).costCenter;
    if (typeof extra.costCenter === 'string') p.costCenter = extra.costCenter;
    else if (typeof inputCost === 'string' && inputCost !== '') p.costCenter = inputCost;
    if (typeof extra.biller === 'string') p.biller = extra.biller;
    this.products.set(productId, p);
    for (const r of p.repos) this.byRepo.set(r.toLowerCase(), productId);
    return structuredClone(p);
  }

  async get(productId: string) {
    const p = this.products.get(productId);
    return p ? structuredClone(p) : null;
  }
  async list() { return [...this.products.values()].map((p) => structuredClone(p)); }

  /** Product ids in registration order. Recovery walks this with a cursor; it does not load every product's GitHub state. */
  async listIds(): Promise<string[]> { return [...this.products.keys()]; }

  async productForRepo(repo: string): Promise<{ productId: string } | null> {
    const productId = this.byRepo.get(repo.toLowerCase());
    return productId ? { productId } : null;
  }
}

export function coreRegistration(input: Record<string, unknown>): RegistrationInput {
  return {
    name: typeof input.name === 'string' ? input.name : '',
    repos: Array.isArray(input.repos) ? input.repos as string[] : [],
    techLead: typeof input.techLead === 'string' ? input.techLead : '',
    pm: typeof input.pm === 'string' ? input.pm : '',
  };
}

export function unknownRegistrationKeys(input: Record<string, unknown>, allowedExtra: readonly string[] = []): string[] {
  const allowed = new Set([...CORE_KEYS, ...allowedExtra]);
  return Object.keys(input).filter((k) => !allowed.has(k));
}
