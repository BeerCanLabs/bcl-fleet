// Product registration model and an in-memory registry. Registration is what lets access/ mint tokens for a repo.
// Cost center, cost-center owner and biller are not core fields: the optional cost module adds them when it is listed.

import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface TeamMember {
  id: string;
  role: string;
}

export interface RegistrationInput {
  name: string;
  costCenter?: string;
  /** Person who owns the cost center. Used by the optional cost module for billing approval. */
  costCenterOwner?: string;
  /** Opaque biller id. Defaults to the product id when charges are recorded. */
  biller?: string;
  repos: string[];
  techLead: string; // person handle (directory id or GitHub login)
  pm: string;
  /** Product team. Omitted: seed from pm (product_owner) and techLead (tech_lead). */
  team?: TeamMember[];
  /** Optional explicit id from guided setup; otherwise slugified from name. */
  productId?: string;
  purpose?: string;
  kind?: 'existing' | 'new';
  owner?: string;
}

export interface AppVisibilityRecord {
  cody: boolean;
  rev: boolean;
}

export type FlowRunState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface FlowRunRecord {
  runId: string;
  state: FlowRunState;
  progress: string;
  result?: string;
  failure?: string;
  startedBy: string;
}

export interface Product extends RegistrationInput {
  productId: string;
  createdAt: string;
  team: TeamMember[];
  costCenter?: string;
  costCenterOwner?: string;
  biller?: string;
  /** `org/projects/N` of the board linked to the product repo. */
  board?: string;
  boardUrl?: string;
  /** SHA of the first commit that wrote sdlc.yaml. */
  sdlcCommit?: string;
  /** Whether the Cody and Rev apps can see the product repo. */
  appVisibility?: AppVisibilityRecord;
  /** Flow run started when the product was saved. */
  flowRun?: FlowRunRecord;
}

export interface NewProductSetupRecord {
  board: string;
  boardUrl: string;
  sdlcCommit: string;
  appVisibility: AppVisibilityRecord;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;
const CORE_KEYS = new Set(['name', 'repos', 'techLead', 'pm']);
const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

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
  if (input.costCenterOwner !== undefined && input.costCenterOwner !== '' && !HANDLE_RE.test(input.costCenterOwner))
    e.push('costCenterOwner must be a person handle');
  if (input.biller !== undefined && input.biller !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(input.biller))
    e.push('biller must be an id of 1-63 letters, digits, dot, dash or underscore');
  const repos = Array.isArray(input.repos) ? input.repos : [];
  if (repos.length === 0 && input.kind !== 'new') e.push('at least one repo is required');
  else if (repos.length > 0) {
    if (repos.length > maxRepos) e.push(`at most ${maxRepos} repo(s) per product`);
    for (const r of repos) if (!REPO_RE.test(r)) e.push(`repo "${r}" must be owner/name`);
    if (new Set(repos.map((r) => r.toLowerCase())).size !== repos.length) e.push('repos must be unique');
  }
  if (!input.techLead || !HANDLE_RE.test(input.techLead)) e.push('techLead is required');
  if (!input.pm || !HANDLE_RE.test(input.pm)) e.push('pm is required');
  e.push(...validateTeam(input.team));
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
  /** Lowercased owner/name -> productId. Lookup is by repo, never a scan of the fleet. */
  private byRepo = new Map<string, string>();

  async register(input: RegistrationInput, maxRepos = 1, extra: Record<string, unknown> = {}): Promise<Product> {
    assertNoSecrets({ ...input, ...extra });
    const errors = validateRegistration(input, maxRepos);
    const productId = (input.productId && SCOPE_RE.test(input.productId) ? input.productId : slugify(input.name ?? ''));
    if (this.products.has(productId)) errors.push(`product id ${productId} already exists`);
    for (const r of input.repos ?? []) {
      const owner = await this.productForRepo(r);
      if (owner) errors.push(`repo ${r} is already claimed by ${owner.productId}`);
    }
    if (errors.length) throw new RegistrationError(errors);
    const team = structuredClone(input.team ?? defaultTeam(input.pm, input.techLead));
    const p: Product = {
      name: input.name,
      repos: structuredClone(input.repos),
      techLead: input.techLead,
      pm: input.pm,
      team,
      productId,
      createdAt: new Date().toISOString(),
    };
    // Guided setup (#63) records these optional fields on the product.
    if (input.purpose !== undefined) p.purpose = input.purpose;
    if (input.kind !== undefined) p.kind = input.kind;
    if (input.owner !== undefined) p.owner = input.owner;
    // Callers that register directly (not through the portal route) may still pass costCenter on the input.
    const inputCost = (input as { costCenter?: unknown }).costCenter;
    if (typeof extra.costCenter === 'string') p.costCenter = extra.costCenter;
    else if (typeof inputCost === 'string' && inputCost !== '') p.costCenter = inputCost;
    if (typeof extra.biller === 'string') p.biller = extra.biller;
    if (typeof extra.costCenterOwner === 'string') p.costCenterOwner = extra.costCenterOwner;
    if (p.purpose === '') delete p.purpose;
    if (p.owner === '') delete p.owner;
    const inputOwner = (input as { costCenterOwner?: unknown }).costCenterOwner;
    if (typeof inputOwner === 'string' && inputOwner !== '') p.costCenterOwner = inputOwner;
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

  /** Records the board, first sdlc.yaml commit, and Cody/Rev visibility after a brand-new product repo is set up. */
  async recordNewProductSetup(productId: string, setup: NewProductSetupRecord): Promise<Product> {
    assertNoSecrets(setup);
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, ...setup };
    this.products.set(productId, next);
    return next;
  }

  /** Claims the repo Flow created for a saved brand-new product. */
  async claimRepo(productId: string, repo: string): Promise<Product> {
    assertNoSecrets({ repo });
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    if (!REPO_RE.test(repo)) throw new RegistrationError([`repo "${repo}" must be owner/name`]);
    const owner = await this.productForRepo(repo);
    if (owner && owner.productId !== productId) throw new RegistrationError([`repo ${repo} is already claimed by ${owner.productId}`]);
    const next: Product = { ...current, repos: [repo] };
    this.products.set(productId, next);
    return next;
  }

  async recordFlowRun(productId: string, flowRun: FlowRunRecord): Promise<Product> {
    assertNoSecrets(flowRun);
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, flowRun: structuredClone(flowRun) };
    this.products.set(productId, next);
    return next;
  }

  async setTeam(productId: string, team: TeamMember[]): Promise<Product> {
    assertNoSecrets(team);
    const product = this.products.get(productId);
    if (!product) throw new RegistrationError([`product ${productId} was not found`]);
    const errors = validateTeam(team);
    if (errors.length) throw new RegistrationError(errors);
    product.team = structuredClone(team);
    this.products.set(productId, product);
    return structuredClone(product);
  }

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
    team: Array.isArray(input.team) ? input.team as TeamMember[] : undefined,
  };
}

export function unknownRegistrationKeys(input: Record<string, unknown>, allowedExtra: readonly string[] = []): string[] {
  const allowed = new Set([...CORE_KEYS, 'team', ...allowedExtra]);
  return Object.keys(input).filter((k) => !allowed.has(k));
}
