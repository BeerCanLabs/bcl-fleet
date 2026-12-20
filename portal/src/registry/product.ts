// Product registration model and an in-memory registry. Registration is what lets access/ mint tokens for a repo.

import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface RegistrationInput {
  name: string;
  costCenter?: string;
  repos: string[];
  techLead: string; // person handle (directory id or GitHub login)
  pm: string;
  /** Optional explicit id from guided setup; otherwise slugified from name. */
  productId?: string;
  purpose?: string;
  kind?: 'existing' | 'new';
  owner?: string;
}

export interface Product extends RegistrationInput {
  productId: string;
  createdAt: string;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}

export function validateRegistration(input: Partial<RegistrationInput>, maxRepos = 1): string[] {
  const e: string[] = [];
  if (!input.name || input.name.trim().length < 2) e.push('name is required');
  else if (slugify(input.name).length < 2) e.push('name must contain letters or digits');
  if (input.costCenter !== undefined && input.costCenter !== '' && !/^[A-Za-z0-9 _.-]{1,40}$/.test(input.costCenter))
    e.push('costCenter must be 1-40 letters, digits, spaces, dot, dash or underscore');
  if (!Array.isArray(input.repos) || input.repos.length === 0) e.push('at least one repo is required');
  else {
    if (input.repos.length > maxRepos) e.push(`at most ${maxRepos} repo(s) per product`);
    for (const r of input.repos) if (!REPO_RE.test(r)) e.push(`repo "${r}" must be owner/name`);
    if (new Set(input.repos.map((r) => r.toLowerCase())).size !== input.repos.length) e.push('repos must be unique');
  }
  if (!input.techLead || !HANDLE_RE.test(input.techLead)) e.push('techLead is required');
  if (!input.pm || !HANDLE_RE.test(input.pm)) e.push('pm is required');
  if (input.productId !== undefined && input.productId !== '' && !SCOPE_RE.test(input.productId))
    e.push('productId must be a short lowercase id');
  if (input.purpose !== undefined && input.purpose !== '' && input.purpose.trim().length > 300)
    e.push('purpose must be at most 300 characters');
  if (input.kind !== undefined && input.kind !== 'existing' && input.kind !== 'new')
    e.push('kind must be existing or new');
  if (input.owner !== undefined && input.owner !== '' && !HANDLE_RE.test(input.owner))
    e.push('owner must be a person handle');
  return e;
}

export class RegistrationError extends Error {
  readonly code = 'registration_invalid';
  readonly errors: string[];
  constructor(errors: string[]) { super(`registration_invalid: ${errors.join('; ')}`); this.errors = errors; }
}

export class InMemoryProductRegistry implements ProductRegistry {
  private products = new Map<string, Product>();

  async register(input: RegistrationInput, maxRepos = 1): Promise<Product> {
    assertNoSecrets(input);
    const errors = validateRegistration(input, maxRepos);
    const productId = (input.productId && SCOPE_RE.test(input.productId) ? input.productId : slugify(input.name ?? ''));
    if (this.products.has(productId)) errors.push(`product id ${productId} already exists`);
    for (const r of input.repos ?? []) {
      const owner = await this.productForRepo(r);
      if (owner) errors.push(`repo ${r} is already claimed by ${owner.productId}`);
    }
    if (errors.length) throw new RegistrationError(errors);
    const p: Product = { ...structuredClone(input), productId, createdAt: new Date().toISOString() };
    if (p.costCenter === '') delete p.costCenter;
    if (p.purpose === '') delete p.purpose;
    if (p.owner === '') delete p.owner;
    this.products.set(productId, p);
    return p;
  }

  async get(productId: string) { return this.products.get(productId) ?? null; }
  async list() { return [...this.products.values()]; }

  async productForRepo(repo: string): Promise<{ productId: string } | null> {
    const key = repo.toLowerCase();
    for (const p of this.products.values()) if (p.repos.some((r) => r.toLowerCase() === key)) return { productId: p.productId };
    return null;
  }
}
