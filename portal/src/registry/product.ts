// Product registration model and an in-memory registry. Registration is what lets access/ mint tokens for a repo.

import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface TeamMember {
  id: string;
  role: string;
}

export interface RegistrationInput {
  name: string;
  costCenter?: string;
  repos: string[];
  techLead: string; // person handle (directory id or GitHub login)
  pm: string;
  /** Product team. Omitted: seed from pm (product_owner) and techLead (tech_lead). */
  team?: TeamMember[];
}

export interface Product extends RegistrationInput {
  productId: string;
  createdAt: string;
  team: TeamMember[];
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;

export function defaultTeam(pm: string, techLead: string): TeamMember[] {
  const team: TeamMember[] = [{ id: pm, role: 'product_owner' }];
  if (techLead !== pm) team.push({ id: techLead, role: 'tech_lead' });
  return team;
}

export function validateTeam(team: TeamMember[] | undefined): string[] {
  const e: string[] = [];
  if (team === undefined) return e;
  if (!Array.isArray(team) || team.length === 0) {
    e.push('team must list at least one member');
    return e;
  }
  const ids = new Set<string>();
  team.forEach((m, i) => {
    if (!m || typeof m !== 'object') { e.push(`team[${i}] must be {id, role}`); return; }
    if (!m.id || !HANDLE_RE.test(m.id)) e.push(`team[${i}].id is required`);
    if (!m.role || !ROLE_RE.test(m.role)) e.push(`team[${i}].role is required`);
    if (m.id) {
      if (ids.has(m.id)) e.push(`team member ${m.id} is listed twice`);
      ids.add(m.id);
    }
  });
  return e;
}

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
  e.push(...validateTeam(input.team));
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
    const productId = slugify(input.name ?? '');
    if (this.products.has(productId)) errors.push(`product id ${productId} already exists`);
    for (const r of input.repos ?? []) {
      const owner = await this.productForRepo(r);
      if (owner) errors.push(`repo ${r} is already claimed by ${owner.productId}`);
    }
    if (errors.length) throw new RegistrationError(errors);
    const team = structuredClone(input.team ?? defaultTeam(input.pm, input.techLead));
    const p: Product = { ...structuredClone(input), team, productId, createdAt: new Date().toISOString() };
    if (p.costCenter === '') delete p.costCenter;
    this.products.set(productId, p);
    return p;
  }

  async get(productId: string) { return this.products.get(productId) ?? null; }
  async list() { return [...this.products.values()]; }

  async setTeam(productId: string, team: TeamMember[]): Promise<Product> {
    assertNoSecrets(team);
    const product = this.products.get(productId);
    if (!product) throw new RegistrationError([`product ${productId} was not found`]);
    const errors = validateTeam(team);
    if (errors.length) throw new RegistrationError(errors);
    product.team = structuredClone(team);
    return product;
  }

  async productForRepo(repo: string): Promise<{ productId: string } | null> {
    const key = repo.toLowerCase();
    for (const p of this.products.values()) if (p.repos.some((r) => r.toLowerCase() === key)) return { productId: p.productId };
    return null;
  }
}
