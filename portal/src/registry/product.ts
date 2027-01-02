import type { RunWatch } from '../fleet/run-watch.ts';
import type { PermissionHelp } from '../setup/app-permissions.ts';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeDataFile } from '../data-folder-write.ts';
export interface TeamMember {
  id: string;
  role: string;
}

// Product registration model and an in-memory registry. Registration is what lets access/ mint tokens for a repo.
// Cost center, cost-center owner and biller are not core fields: the optional cost module adds them when it is listed.

import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface RegistrationInput {
  name: string;
  costCenter?: string;
  /** Person who owns the cost center. Used by the optional cost module for billing approval. */
  costCenterOwner?: string;
  /** Opaque biller id. Defaults to the product id when charges are recorded. */
  biller?: string;
  repos: string[];
  /**
   * Repos someone asked for that are not shown to be the team's yet (docs/guided-setup.md, "A repo is registered only by
   * someone who can write to it"). They count for nothing: another product may still prove and register them.
   */
  reposToProve?: string[];
  techLead: string; // person handle (directory id or GitHub login)
  pm: string;
  /** Optional explicit id from guided setup; otherwise slugified from name. */
  productId?: string;
  purpose?: string;
  kind?: 'existing' | 'new';
  owner?: string;
  /**
   * The fleet's test product (docs/guided-setup.md, "The fleet's test product"): made by the fleet admin from the
   * saved new-product guidelines, so Thanos and Tessa are checked against it. Product teams' lists leave it out.
   */
  fleetTest?: true;
  /** An existing product's repo whose default branch a signed-in person said yes to protecting. Left out: nobody did. */
  branchProtectionYes?: { repo: string; confirmedBy: string; confirmedAt: string };
  /** Product team. Omitted: seed from pm (product_owner) and techLead (tech_lead). */
  team?: TeamMember[];
}

export interface AppVisibilityRecord {
  cody: boolean;
  rev: boolean;
}

/**
 * 'unknown': the factory did not confirm a start, so a run may exist (docs/flow-handoff.md, section 6). 'stuck': too
 * long in one state. 'lost': the factory no longer knows the run (section 7).
 */
export type FlowRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'stuck' | 'lost';

/** Runs saved before 2026-12-31 may tell people to take Administration away from Flo's app. She keeps it, so that advice is left out. */
function withoutRemovalAdvice(run: FlowRunRecord): void {
  if (typeof run.progress === 'string') run.progress = run.progress.replace(/Flo's GitHub App also holds Administration \(write\), which she needs only while [^]*? accept the request\. ?/, '').trimEnd();
  if ((run.onboarding?.permission?.kind as string | undefined) === 'remove') delete run.onboarding!.permission;
}

export interface FlowRunRecord {
  runId: string;
  state: FlowRunState;
  progress: string;
  result?: string;
  failure?: string;
  startedBy: string;
  /**
   * 'onboarding': the run Save started to onboard a brand-new product (#202). The portal records it as succeeded only
   * when Flo's result names the planned repo, a board in its org and the sdlc.yaml commit (#203).
   * 'map-handoff': the run the owner's go on an approved map started. It is never checked as onboarding.
   */
  purpose?: 'onboarding' | 'map-handoff';
  /** The portal started it by itself, because the work stood still (fleet/lost-work.ts). `startedBy` is who had told Flo to go. */
  again?: true;
  /** The person's go counts, and the factory could not start her then: the portal does, without them. */
  later?: true;
  /** When a person told her to go, where the portal looks for lost work. A run the portal started keeps it. */
  goAt?: string;
  /** The product's team on the factory that the run belongs to. Without one, the agents it wakes have none either. */
  teamId?: string;
  /** An onboarding run's plan (set at start) and Flo's report (read from the full result when the run finished). */
  onboarding?: FlowOnboardingRecord;
  /** The factory did not say which skill versions Flo has (setup/skill-versions.ts). Gone once her answer could be read. */
  skillsUnread?: true;
  /** What the portal knows about the run's age and latest read (fleet/run-watch.ts). */
  watch?: RunWatch;
}

/** Someone with admin permission on the repo posted the product's one-time code there (setup/repo-ownership.ts). */
export interface RepoOwnershipRecord {
  repo: string;
  /** The signed-in person the code was given to. */
  provenBy: string;
  /** The GitHub login that posted it, and the issue it is in. */
  githubLogin: string;
  issue: number;
  provenAt: string;
  /** What Flo's tools check the issue against each time. The code itself is not kept. */
  codeSha256: string;
  issuedAt: string;
  expiresAt: string;
  /** `write` when that login may write to the repo but is not an admin of it. Then it is no proof for changing the repo. */
  permission?: 'write';
  /** See RepoSetupRecord. */
  toldBoard?: true;
}

/** Who had the product's repo created, or the fleet's GitHub Apps added to it, with their own GitHub authorization, and what came of it. */
export interface RepoSetupRecord {
  repo: string;
  /** The signed-in person. */
  by: string;
  /** The GitHub account they authorized with, as the factory read it from GitHub. Left out when the factory did not say. */
  githubLogin?: string;
  at: string;
  /** Left out when no clear answer came. */
  createdNow?: boolean;
  /** Why it did not work: a code of docs/github-repo-setup.md, `no_answer`, `answer_unclear` or `unknown`. */
  refused?: string;
  /** What Flo does in this repo for the product's board was said before (setup/board-looks.ts, boardConsent). Connections from before that text do not have it. */
  toldBoard?: true;
  apps: Array<{ name: string; result: string }>;
}

export interface FlowOnboardingReport {
  repo?: string;
  board?: string;
  boardUrl?: string;
  sdlcCommit?: string;
  repoExisted?: boolean;
  /** Whether GitHub showed the default branch rules in force after onboarding. */
  branchProtected?: boolean;
  /** What Flo saw on each repo she was asked to look at; null when GitHub did not say. */
  branches?: Array<{ repo: string; protected: boolean | null }>;
  jobs?: AgentJobsReport;
  boardSetup?: BoardSetupReport;
  /** The error code of the tool that stopped onboarding, such as repo_exists. */
  stopped?: string;
  /** The run ended and its result held no onboarding answer. */
  noAnswer?: true;
  /** What the tool read on GitHub about the one-time code. Dropped once the portal has checked it. */
  ownership?: { login: string; issue: number; code: string; permission?: 'write' };
}

/** The two workflow files Tessa and Thanos start (docs/agent-ci-jobs.md), as Flo's tool found or put them. */
export interface AgentJobsReport { repo: string; branch: string; state: 'ready' | 'pull-request' | 'closed' | 'failed'; url?: string }

/** What Flo's tool found out or did about the board of an existing product. `ready`: sdlc.yaml on the default branch names it. */
export interface BoardSetupReport { repo: string; state: 'ready' | 'pull-request' | 'closed' | 'failed'; board?: string; boardUrl?: string; commit?: string; url?: string; /** What the pull request waits for. */ waits?: 'checks' | 'person'; reason?: string; /** `closed`: it was merged, and the file was removed later. */ merged?: true }

/** Flo's open pull request with sdlc.yaml, which names the product's board. `looks`: how many of the looks at it are behind her (setup/board-looks.ts). */
export interface BoardPull { url: string; waits: 'checks' | 'person'; why: string; since: string; looks: number; /** A person closed it, and she opens no other. */ closed?: true; /** With `closed`: it was merged, and sdlc.yaml was removed later, so it can't be opened again. */ removed?: true; /** Why she could not be woken for the last look. */ trouble?: string }

export interface FlowOnboardingRecord {
  /** The existing product this run is to find or make the board of. */
  boardFor?: string;
  /** The product this run adds the workflow files of Tessa and Thanos for. */
  jobsFor?: string;
  /** The product whose repos' default branches this run was asked to look at, and to change nothing in. */
  branchCheck?: { productId: string; repos: string[] };
  /** The person whose one-time code this run checks. */
  ownershipBy?: string;
  /** The existing repo this run checks before it is registered. */
  checksRepo?: string;
  planned?: { org: string; repo: string; boardTitle: string };
  report?: FlowOnboardingReport;
  /** What to change on Flo's GitHub App, with links to GitHub. */
  permission?: PermissionHelp;
}

/** `repos` are those looked at. `open` are those of them that are not protected, `unknown` those GitHub said nothing about. An older look has neither. */
export interface BranchLook { protected: boolean | null; repos: string[]; at: string; open?: string[]; unknown?: string[] }

export interface Product extends RegistrationInput {
  productId: string;
  createdAt: string;
  costCenter?: string;
  costCenterOwner?: string;
  biller?: string;
  /** `org/projects/N` of the board linked to the product repo. */
  board?: string;
  boardUrl?: string;
  /** What the board of an existing product still waits for. */
  boardPull?: BoardPull;
  /** SHA of the first commit that wrote sdlc.yaml. */
  sdlcCommit?: string;
  /** Whether the default branch was protected when Flo set the product up or was asked to protect it. Not known when left out. */
  branchProtected?: boolean;
  /**
   * What Flo saw when she last looked at the repos: whether an agent could merge its own work, null when that is not
   * known. Kept apart from branchProtected, which settles a person's yes to protecting the repo; a look does not.
   */
  branchLook?: BranchLook;
  /** The repo the team asked for first, while it is not connected and another one is. Once connected it comes first in `repos`. */
  mainRepo?: string;
  /** Repos connected with a GitHub sign-in that Flo has not looked at yet. */
  floToTell?: string[];
  /** What Flo last said about the workflow files of Tessa and Thanos in the product's first repo. */
  agentJobs?: AgentJobsReport;
  /** The repo name the product team chose instead of the fleet's naming rule. The product's name and id do not follow it. */
  repoName?: string;
  /** Proof that a repo Flo did not create belongs to this product's team. */
  repoOwnership?: RepoOwnershipRecord;
  /** Each time someone's GitHub authorization was used for the repo, the newest last. */
  repoSetups?: RepoSetupRecord[];
  /** Whether the Cody and Rev apps can see the product repo. */
  appVisibility?: AppVisibilityRecord;
  /** Flo run started when the product was saved. */
  flowRun?: FlowRunRecord;
  /** The product's own team on the factory (setup/product-teams.ts). */
  factoryTeam?: FactoryTeamRecord;
  team: TeamMember[];
}

export interface FactoryTeamRecord {
  /** Left out while the factory has none for this product. */
  id?: string;
  /** What the factory was last told: its members and repos. When the product has others, it is told again. */
  told?: string;
  /** What the factory last took, so that somebody who left can be taken off while nothing new may be added. */
  has?: { members: string[]; repositories: string[] };
  /** The repos Cody may work in because they are this team's, as the factory said. Nobody has to allow those. */
  workspaces?: string[];
  /** The CI jobs the factory added for this team, as it said: each repo on its default branch. */
  jobs?: Array<{ repository: string; workflow: string; ref: string }>;
  /** It had a team, and that one is gone. Its jobs wait for the next one. */
  lost?: true;
  /** What keeps the team from being as it should be, for the people of the product. */
  problem?: string;
}

export interface RepoChange {
  repoName?: string;
  repoOwnership?: RepoOwnershipRecord;
  branchProtectionYes?: Product['branchProtectionYes'] | null;
  reposToProve?: string[];
  mainRepo?: string;
  /** Flo has looked at these. */
  floTold?: string[];
  /** Added to the ones before it. */
  repoSetup?: RepoSetupRecord;
}

const isRepo = (repo: string) => (r: string): boolean => r.toLowerCase() === repo.toLowerCase();

/** The repo that is to be the product's main repo and is not connected yet. Flo waits for it, because the board, sdlc.yaml and the stories are there. */
export function mainRepoWaited(p: Product): string | undefined {
  return p.mainRepo ?? (p.repos.length ? undefined : p.reposToProve?.[0]);
}

/**
 * An admin of the repo connected it to the product, by signing in to GitHub or with the one-time code, after being told that Flo adds sdlc.yaml
 * there: that is the yes for her merge. GitHub lets nobody else do the first.
 */
export function adminConnected(p: Product, repo: string): boolean {
  const same = isRepo(repo), proof = p.repoOwnership;
  return Boolean((proof?.toldBoard && same(proof.repo) && proof.permission !== 'write')
    || p.repoSetups?.some((s) => s.toldBoard && same(s.repo) && !s.refused && s.createdNow !== undefined));
}

/** Whether the default branch of one of the product's repos is protected, as last reported. Null: nobody has said so. */
export function repoProtected(p: Product, repo: string): boolean | null {
  const look = p.branchLook;
  const same = isRepo(repo);
  if (look?.repos.some(same)) {
    if (look.open?.some(same)) return false;
    if (look.unknown?.some(same)) return null;
    if (look.open) return true;
    // An older look at several repos did not say which one is not protected.
    return look.protected === false && look.repos.length > 1 ? null : look.protected;
  }
  return p.repos[0] && same(p.repos[0]) ? p.branchProtected ?? null : null;
}

/** The product with this repo connected: first when it is the main one, else after the others. */
function withRepo(p: Product, repo: string): Product {
  const same = isRepo(repo);
  const waited = mainRepoWaited(p);
  const rest = p.repos.filter((r) => !same(r));
  const isMain = waited !== undefined && same(waited);
  const { mainRepo: _, reposToProve: asked, ...kept } = p;
  const left = (asked ?? []).filter((r) => !same(r));
  return { ...kept, repos: isMain ? [repo, ...rest] : [...rest, repo], ...(left.length ? { reposToProve: left } : {}), ...(waited && !isMain ? { mainRepo: waited } : {}) };
}

/** A look without the main repo: what the setup said about that one is newer. */
function lookAtOthers(p: Product): BranchLook | undefined {
  const others = p.branchLook?.repos.filter((r) => !isRepo(p.repos[0] ?? '')(r)) ?? [];
  if (!others.length) return undefined;
  const of = (state: boolean | null) => others.filter((r) => repoProtected(p, r) === state);
  return { ...p.branchLook!, repos: others, open: of(false), unknown: of(null), protected: of(false).length ? false : of(null).length ? null : true };
}

export interface NewProductSetupRecord {
  board: string;
  boardUrl: string;
  sdlcCommit: string;
  branchProtected?: boolean;
  /** Left out when it was not checked (a factory onboarding run cannot check what Cody and Rev can see). */
  appVisibility?: AppVisibilityRecord;
}

/** Id reserved for the fleet's test product (docs/guided-setup.md, "The fleet's test product"). */
export const FLEET_TEST_PRODUCT_ID = 'fleet-test-product';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const CORE_KEYS = new Set(['name', 'repos', 'techLead', 'pm', 'team']);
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


const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}

/** Why a product can't have this name. Empty when it can. */
export const productNameProblem = (name: unknown): string =>
  (typeof name !== 'string' || slugify(name).length < 2 ? 'The product\'s name needs at least two letters or digits.'
    // Flo's tool writes it into sdlc.yaml and takes no longer one.
    : [...name].length > 200 ? 'The product\'s name can have at most 200 characters.' : '');

export function validateRegistration(input: Partial<RegistrationInput>, maxRepos = 1): string[] {
  const e: string[] = [];
  const noName = productNameProblem(input.name);
  if (noName) e.push(noName);
  if (input.costCenter !== undefined && input.costCenter !== '' && !/^[A-Za-z0-9 _.-]{1,40}$/.test(input.costCenter))
    e.push('costCenter must be 1-40 letters, digits, spaces, dot, dash or underscore');
  if (input.costCenterOwner !== undefined && input.costCenterOwner !== '' && !HANDLE_RE.test(input.costCenterOwner))
    e.push('costCenterOwner must be a person handle');
  if (input.biller !== undefined && input.biller !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(input.biller))
    e.push('biller must be an id of 1-63 letters, digits, dot, dash or underscore');
  const repos = [...(Array.isArray(input.repos) ? input.repos : []), ...(input.reposToProve ?? [])];
  if (repos.length === 0 && input.kind !== 'new') e.push('at least one repo is required');
  else if (repos.length > 0) {
    if (repos.length > maxRepos) e.push(`at most ${maxRepos} repo(s) per product`);
    for (const r of repos) if (!REPO_RE.test(r)) e.push(`repo "${r}" must be owner/name`);
    if (new Set(repos.map((r) => r.toLowerCase())).size !== repos.length) e.push('repos must be unique');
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
  if (input.fleetTest !== undefined && input.fleetTest !== true) e.push('fleetTest must be true when given');
  e.push(...validateTeam(input.team));
  return e;
}

export class RegistrationError extends Error {
  readonly code = 'registration_invalid';
  readonly errors: string[];
  constructor(errors: string[]) { super(`registration_invalid: ${errors.join('; ')}`); this.errors = errors; }
}

export class InMemoryProductRegistry implements ProductRegistry {
  protected products = new Map<string, Product>();
  /** Lowercased owner/name -> productId. Lookup is by repo, never a scan of the fleet. */
  protected byRepo = new Map<string, string>();

  async register(input: RegistrationInput, maxRepos = 1, extra: Record<string, unknown> = {}): Promise<Product> {
    assertNoSecrets({ ...input, ...extra });
    const errors = validateRegistration(input, maxRepos);
    const productId = (input.productId && SCOPE_RE.test(input.productId) ? input.productId : slugify(input.name ?? ''));
    if (this.products.has(productId)) errors.push(`product id ${productId} already exists`);
    else if (productId === FLEET_TEST_PRODUCT_ID && input.fleetTest !== true) {
      errors.push(`the product id ${FLEET_TEST_PRODUCT_ID} is kept for the fleet's test product; choose another id or name`);
    }
    for (const r of [...(input.repos ?? []), ...(input.reposToProve ?? [])]) {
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
      team: structuredClone(input.team ?? defaultTeam(input.pm, input.techLead)),
    };
    // Guided setup (#63) records these optional fields on the product.
    if (input.purpose !== undefined) p.purpose = input.purpose;
    if (input.kind !== undefined) p.kind = input.kind;
    if (input.owner !== undefined) p.owner = input.owner;
    if (input.fleetTest === true) p.fleetTest = true;
    if (input.reposToProve?.length) p.reposToProve = [...input.reposToProve];
    if (input.branchProtectionYes) p.branchProtectionYes = { ...input.branchProtectionYes };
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

  async setTeam(productId: string, team: TeamMember[]): Promise<Product> {
    assertNoSecrets(team);
    const product = this.products.get(productId);
    if (!product) throw new RegistrationError([`product ${productId} was not found`]);
    const errors = validateTeam(team);
    if (errors.length) throw new RegistrationError(errors);
    product.team = structuredClone(team);
    return structuredClone(product);
  }

  /**
   * Fleet admin repair of a product registered before #137 (docs/portal-sign-in.md, "Repairing products
   * registered before #137"). Sets the team, pm and techLead together. The caller has checked them.
   */
  async repairTeam(productId: string, repair: { team: TeamMember[]; pm: string; techLead: string }): Promise<Product> {
    assertNoSecrets(repair);
    const product = this.products.get(productId);
    if (!product) throw new RegistrationError([`product ${productId} was not found`]);
    const errors = validateTeam(repair.team);
    if (errors.length) throw new RegistrationError(errors);
    product.team = structuredClone(repair.team);
    product.pm = repair.pm;
    product.techLead = repair.techLead;
    return structuredClone(product);
  }

  async get(productId: string) {
    const p = this.products.get(productId);
    return p ? structuredClone(p) : null;
  }
  async list() { return [...this.products.values()].map((p) => structuredClone(p)); }

  /** Product ids in registration order. Recovery walks this with a cursor; it does not load every product's GitHub state. */
  async listIds(): Promise<string[]> { return [...this.products.keys()]; }

  /** Records the board, first sdlc.yaml commit, and Cody/Rev visibility after a brand-new product repo is set up, and the board of an existing product. */
  async recordNewProductSetup(productId: string, setup: NewProductSetupRecord): Promise<Product> {
    assertNoSecrets(setup);
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, ...setup };
    delete next.boardPull;
    if (setup.branchProtected !== undefined) {
      const look = lookAtOthers(current);
      if (look) next.branchLook = look;
      else delete next.branchLook;
    }
    this.products.set(productId, next);
    return next;
  }

  /** What Flo reported about the default branch of an existing product's repo. */
  async recordBranchProtection(productId: string, branchProtected: boolean): Promise<Product> {
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, branchProtected };
    const look = lookAtOthers(current);
    if (look) next.branchLook = look;
    else delete next.branchLook;
    this.products.set(productId, next);
    return next;
  }

  /** What Flo saw when she looked at the product's repos and changed nothing. */
  async recordBranchLook(productId: string, branchLook: NonNullable<Product['branchLook']>): Promise<Product> {
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, branchLook: structuredClone(branchLook) };
    this.products.set(productId, next);
    return next;
  }

  /** What Flo said about the workflow files Tessa and Thanos start. */
  async recordAgentJobs(productId: string, agentJobs: AgentJobsReport): Promise<Product> {
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, agentJobs: structuredClone(agentJobs) };
    this.products.set(productId, next);
    return next;
  }

  /** Changes only what is known about the product's repo. A value of null removes the field. */
  async recordRepo(productId: string, change: RepoChange): Promise<Product> {
    assertNoSecrets(change);
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current };
    if (change.repoName !== undefined) next.repoName = change.repoName;
    if (change.reposToProve?.length) next.reposToProve = [...change.reposToProve];
    else if (change.reposToProve) delete next.reposToProve;
    // A main repo that is not asked for any more is not waited for.
    if (change.mainRepo && next.repos.length) next.mainRepo = change.mainRepo;
    else if (next.mainRepo && !next.reposToProve?.some(isRepo(next.mainRepo))) delete next.mainRepo;
    if (change.floTold) {
      const left = (current.floToTell ?? []).filter((r) => !change.floTold!.some(isRepo(r)));
      if (left.length) next.floToTell = left;
      else delete next.floToTell;
    }
    if (change.repoOwnership) next.repoOwnership = { ...change.repoOwnership };
    if (change.repoSetup) next.repoSetups = [...(current.repoSetups ?? []), structuredClone(change.repoSetup)].slice(-50);
    if (change.branchProtectionYes === null) delete next.branchProtectionYes;
    else if (change.branchProtectionYes) next.branchProtectionYes = { ...change.branchProtectionYes };
    this.products.set(productId, next);
    return structuredClone(next);
  }

  /** Registers a repo that is now shown to be the team's, together with the proof. */
  async claimProvenRepo(productId: string, repo: string, proof: RepoOwnershipRecord): Promise<Product> {
    assertNoSecrets({ repo, proof });
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const same = isRepo(repo);
    // Two people who read the same result at once both get here.
    if (current.repos.some(same) && current.repoOwnership?.codeSha256 === proof.codeSha256) return structuredClone(current);
    if (!current.reposToProve?.some(same)) throw new RegistrationError([`product ${productId} did not ask for the repo ${repo}`]);
    const owner = await this.productForRepo(repo);
    if (owner && owner.productId !== productId) throw new RegistrationError([`repo ${repo} is already claimed by another product`]);
    const next: Product = { ...withRepo(current, repo), repoOwnership: { ...proof } };
    this.products.set(productId, next);
    this.byRepo.set(repo.toLowerCase(), productId);
    return structuredClone(next);
  }

  /** Registers a repo the team asked for, because GitHub said that the person who signed in is an admin of it (docs/github-repo-setup.md). */
  async claimAdminRepo(productId: string, repo: string): Promise<Product> {
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const same = isRepo(repo);
    if (!current.reposToProve?.some(same)) throw new RegistrationError([`product ${productId} did not ask for the repo ${repo}`]);
    const owner = await this.productForRepo(repo);
    if (owner && owner.productId !== productId) throw new RegistrationError([`repo ${repo} is already claimed by another product`]);
    const next: Product = { ...withRepo(current, repo), floToTell: [...(current.floToTell ?? []).filter((r) => !same(r)), repo] };
    this.products.set(productId, next);
    this.byRepo.set(repo.toLowerCase(), productId);
    return structuredClone(next);
  }

  /** What the board of an existing product waits for, or null when it is no open pull request any more. */
  async recordBoardPull(productId: string, pull: BoardPull | null): Promise<Product> {
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const { boardPull: _before, ...rest } = current;
    const next: Product = pull ? { ...rest, boardPull: pull } : rest;
    this.products.set(productId, next);
    return structuredClone(next);
  }

  /** Claims the repo Flo created for a saved brand-new product. */
  async claimRepo(productId: string, repo: string): Promise<Product> {
    assertNoSecrets({ repo });
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    if (!REPO_RE.test(repo)) throw new RegistrationError([`repo "${repo}" must be owner/name`]);
    const owner = await this.productForRepo(repo);
    if (owner && owner.productId !== productId) throw new RegistrationError([`repo ${repo} is already claimed by ${owner.productId}`]);
    // The repos the product has stay, whatever is reported.
    if (current.repos.some(isRepo(repo))) return structuredClone(current);
    const next: Product = { ...current, repos: [...current.repos, repo] };
    this.products.set(productId, next);
    this.byRepo.set(repo.toLowerCase(), productId);
    return next;
  }

  async recordFactoryTeam(productId: string, factoryTeam: FactoryTeamRecord): Promise<Product> {
    assertNoSecrets(factoryTeam);
    const current = this.products.get(productId);
    if (!current) throw new RegistrationError([`product id ${productId} does not exist`]);
    const next: Product = { ...current, factoryTeam: structuredClone(factoryTeam) };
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

  /** What a page view learnt about a run that is still going: kept in memory until the next change is written. */
  async noteFlowRun(productId: string, flowRun: FlowRunRecord): Promise<Product> {
    return structuredClone(await InMemoryProductRegistry.prototype.recordFlowRun.call(this, productId, flowRun));
  }

  /** Writes what was noted, when there is anything. */
  async saveNoted(): Promise<void> {}

  async productForRepo(repo: string): Promise<{ productId: string } | null> {
    const productId = this.byRepo.get(repo.toLowerCase());
    return productId ? { productId } : null;
  }
}


/**
 * Registered products kept in one JSON file (`products.json` under the portal data folder), so they survive a
 * portal restart. Same behaviour as the in-memory registry; every change is written to disk before it is returned.
 * Loaded when the portal starts. A file that cannot be read stops the portal with a plain message instead of
 * starting empty and losing the products. A change counts only once it is written: if the write fails, the change
 * is undone in memory and the caller gets the error.
 */
export class FileProductRegistry extends InMemoryProductRegistry {
  readonly file: string;

  constructor(dataDir: string) {
    super();
    this.file = join(dataDir, 'products.json');
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new RegistryFileError(this.file, `it cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    let snap: unknown;
    try {
      snap = JSON.parse(text);
    } catch {
      throw new RegistryFileError(this.file, 'it is not valid JSON');
    }
    const list = snap && typeof snap === 'object' && !Array.isArray(snap) ? (snap as { products?: unknown }).products : undefined;
    if (!Array.isArray(list)) throw new RegistryFileError(this.file, 'it does not hold a list of products');
    const loaded = new Map<string, Product>();
    const byRepo = new Map<string, string>();
    list.forEach((item, i) => {
      const p = item as Product;
      if (!p || typeof p !== 'object' || typeof p.productId !== 'string' || !p.productId
        || typeof p.name !== 'string' || !Array.isArray(p.repos) || p.repos.some((r) => typeof r !== 'string')) {
        throw new RegistryFileError(this.file, `product ${i + 1} in it is not a product record`);
      }
      if (loaded.has(p.productId)) throw new RegistryFileError(this.file, `product id ${p.productId} is listed twice`);
      try {
        assertNoSecrets(p);
      } catch {
        throw new RegistryFileError(this.file, `product ${p.productId} in it holds something that looks like a secret`);
      }
      if (p.team !== undefined && validateTeam(p.team).length) {
        throw new RegistryFileError(this.file, `the team of product ${p.productId} in it is not a valid team`);
      }
      if (p.fleetTest !== undefined && p.fleetTest !== true) {
        throw new RegistryFileError(this.file, `product ${p.productId} in it has a fleetTest mark that is not true`);
      }
      const copy = structuredClone(p);
      if (copy.flowRun) withoutRemovalAdvice(copy.flowRun);
      if (copy.team === undefined) copy.team = defaultTeam(copy.pm, copy.techLead);
      loaded.set(copy.productId, copy);
      if (new Set(copy.repos.map((r) => r.toLowerCase())).size !== copy.repos.length) {
        throw new RegistryFileError(this.file, `product ${copy.productId} in it lists a repo twice`);
      }
      for (const r of copy.repos) {
        const key = r.toLowerCase();
        const owner = byRepo.get(key);
        if (owner && owner !== copy.productId) {
          throw new RegistryFileError(this.file, `repo ${r} is claimed by both ${owner} and ${copy.productId}`);
        }
        byRepo.set(key, copy.productId);
      }
    });
    this.products = loaded;
    this.byRepo = byRepo;
  }

  /** Changes run one at a time, each written before the next starts, so a failed write can undo only its own change. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Something was noted that the file does not have. */
  private noted = false;

  private change<T>(mutate: () => Promise<T>): Promise<T> {
    const run = async () => {
      const products = structuredClone([...this.products.entries()]);
      const byRepo = new Map(this.byRepo);
      let result: T;
      try {
        result = await mutate();
      } catch (err) {
        this.products = new Map(products);
        this.byRepo = byRepo;
        throw err;
      }
      try {
        await this.write();
      } catch (err) {
        this.products = new Map(products);
        this.byRepo = byRepo;
        throw err;
      }
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  private write(): Promise<void> {
    const write = async () => {
      const products = [...this.products.values()];
      assertNoSecrets(products);
      await mkdir(dirname(this.file), { recursive: true });
      this.noted = false; // what is noted from here on is not in this text
      try {
        await writeDataFile(this.file, JSON.stringify({ version: 1, products: [...this.products.values()] }, null, 2));
      } catch (err) {
        this.noted = true;
        throw err;
      }
    };
    return write();
  }

  override async register(input: RegistrationInput, maxRepos = 1, extra: Record<string, unknown> = {}): Promise<Product> {
    return this.change(() => super.register(input, maxRepos, extra));
  }

  override async setTeam(productId: string, team: TeamMember[]): Promise<Product> {
    return this.change(() => super.setTeam(productId, team));
  }

  override async repairTeam(productId: string, repair: { team: TeamMember[]; pm: string; techLead: string }): Promise<Product> {
    return this.change(() => super.repairTeam(productId, repair));
  }

  override async recordNewProductSetup(productId: string, setup: NewProductSetupRecord): Promise<Product> {
    return this.change(() => super.recordNewProductSetup(productId, setup));
  }

  override async recordBranchProtection(productId: string, branchProtected: boolean): Promise<Product> {
    return this.change(() => super.recordBranchProtection(productId, branchProtected));
  }

  override async recordBranchLook(productId: string, branchLook: NonNullable<Product['branchLook']>): Promise<Product> {
    return this.change(() => super.recordBranchLook(productId, branchLook));
  }

  override async recordAgentJobs(productId: string, agentJobs: AgentJobsReport): Promise<Product> {
    return this.change(() => super.recordAgentJobs(productId, agentJobs));
  }

  override async recordRepo(productId: string, change: RepoChange): Promise<Product> {
    return this.change(() => super.recordRepo(productId, change));
  }

  override async claimProvenRepo(productId: string, repo: string, proof: RepoOwnershipRecord): Promise<Product> {
    return this.change(() => super.claimProvenRepo(productId, repo, proof));
  }

  override async claimAdminRepo(productId: string, repo: string): Promise<Product> {
    return this.change(() => super.claimAdminRepo(productId, repo));
  }

  override async recordBoardPull(productId: string, pull: BoardPull | null): Promise<Product> {
    return this.change(() => super.recordBoardPull(productId, pull));
  }

  override async claimRepo(productId: string, repo: string): Promise<Product> {
    return this.change(() => super.claimRepo(productId, repo));
  }

  override async recordFactoryTeam(productId: string, factoryTeam: FactoryTeamRecord): Promise<Product> {
    return this.change(() => super.recordFactoryTeam(productId, factoryTeam));
  }

  override async recordFlowRun(productId: string, flowRun: FlowRunRecord): Promise<Product> {
    // Looking at a product asks how its run is going; an answer that says nothing new is not written again.
    const current = this.products.get(productId);
    if (!this.noted && current?.flowRun && isDeepStrictEqual(current.flowRun, flowRun)) return structuredClone(current);
    return this.change(() => super.recordFlowRun(productId, flowRun));
  }

  override async noteFlowRun(productId: string, flowRun: FlowRunRecord): Promise<Product> {
    const product = await super.noteFlowRun(productId, flowRun);
    this.noted = true;
    return product;
  }

  override async saveNoted(): Promise<void> {
    if (this.noted) await this.change(async () => {});
  }
}

/** The registered products file exists but cannot be used. The portal does not start with it. */
export class RegistryFileError extends Error {
  readonly code = 'registry_file_unreadable';
  readonly file: string;
  constructor(file: string, problem: string) {
    super(`registered products file ${file} cannot be used: ${problem}. The portal did not start, so no registered product is lost. Fix or restore the file, then start the portal again.`);
    this.file = file;
  }
}

export function coreRegistration(input: Record<string, unknown>): RegistrationInput {
  return {
    name: typeof input.name === 'string' ? input.name : '',
    repos: Array.isArray(input.repos) ? input.repos as string[] : [],
    techLead: typeof input.techLead === 'string' ? input.techLead : '',
    pm: typeof input.pm === 'string' ? input.pm : '',
    ...(Array.isArray(input.team) ? { team: input.team as TeamMember[] } : {}),
  };
}

export function unknownRegistrationKeys(input: Record<string, unknown>, allowedExtra: readonly string[] = []): string[] {
  const allowed = new Set([...CORE_KEYS, ...allowedExtra]);
  return Object.keys(input).filter((k) => !allowed.has(k));
}
