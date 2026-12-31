// Confirm a brand-new product: create its repo, linked board, and sdlc.yaml first commit, then record
// whether Cody and Rev can see that repo. Guided setup, admin settings pages, and Save-to-Flo are later slices.

import type {
  BoardCreator, FirstCommitWriter, FleetIdentity, RepoCreator, RepoVisibility, RepoVisibilityChecker,
} from '../../../access/interface.ts';
import { AccessLayerError } from '../../../access/errors.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import {
  type AppVisibilityRecord, type InMemoryProductRegistry, type Product, RegistrationError, slugify, validateRegistration,
} from '../registry/product.ts';
import { buildSdlcYaml } from './sdlc-yaml.ts';

export interface NewProductDefaults {
  github_org?: string;
  repo_name_rule?: string;
  repo_visibility?: RepoVisibility | '';
  repo_template?: string;
  board_title_rule?: string;
  board_columns?: string[];
  board_template_project?: string;
  base_branch?: string;
  required_checks?: string[];
  /** Saved backlog tool. Jira project creation is not built yet (#103). */
  backlog_tool?: string;
}

export interface ConfirmNewProductInput {
  name: string;
  pm: string;
  techLead: string;
  costCenter?: string;
  purpose?: string;
  scope_id?: string;
}

export interface NewProductPlan {
  configured: boolean;
  missing: string[];
  jiraNotBuilt?: boolean;
  org?: string;
  repo?: string;
  repoName?: string;
  visibility?: RepoVisibility;
  template?: string;
  boardTitle?: string;
  boardColumns?: string[];
  boardTemplate?: string;
  baseBranch?: string;
  requiredChecks?: string[];
}

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CREDENTIAL_KEYS = ['token', 'privateKey', 'private_key', 'pat', 'apiKey', 'api_key', 'installationToken', 'githubToken'];

/** The repo name the naming rule gives, in lowercase: many organizations refuse a capital letter in a new repo's name. */
export function expandRepoName(rule: string, vars: { scope_id: string; name: string }): string {
  return String(rule)
    .split('{scope_id}').join(vars.scope_id)
    .split('{name}').join(vars.name)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

export function expandBoardTitle(rule: string, vars: { scope_id: string; name: string }): string {
  return String(rule)
    .split('{scope_id}').join(vars.scope_id)
    .split('{name}').join(vars.name)
    .trim()
    .slice(0, 120);
}

/** Why a repo name the product team typed cannot be used; '' when it can. GitHub's own rule for a repo name. */
export function repoNameProblem(name: string): string {
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || /^\.+$/.test(name) || /\.git$/i.test(name))
    return 'A repo name is up to 100 letters, digits, dots, dashes and underscores, like widget-shop-app.';
  return '';
}

/** `repo_name`: the name the product team chose instead of the one the naming rule gives. */
export function planNewProduct(defaults: NewProductDefaults, input: { name: string; scope_id: string; repo_name?: string }): NewProductPlan {
  if ((defaults.backlog_tool ?? '').trim() === 'jira') {
    return { configured: false, missing: ['jira'], jiraNotBuilt: true };
  }
  const missing: string[] = [];
  const org = (defaults.github_org ?? '').trim();
  const rule = (defaults.repo_name_rule ?? '').trim();
  const boardRule = (defaults.board_title_rule ?? '').trim();
  const boardTemplate = (defaults.board_template_project ?? '').trim();
  if (!org) missing.push('github_org');
  else if (!ORG.test(org)) missing.push('github_org');
  if (!rule) missing.push('repo_name_rule');
  else if (!/\{scope_id\}|\{name\}/.test(rule)) missing.push('repo_name_rule');
  if (!boardRule && !boardTemplate) missing.push('board_title_rule');
  else if (boardRule && !/\{scope_id\}|\{name\}/.test(boardRule)) missing.push('board_title_rule');
  if (missing.length) return { configured: false, missing };
  const repoName = input.repo_name && !repoNameProblem(input.repo_name) ? input.repo_name : expandRepoName(rule, input);
  if (!repoName) return { configured: false, missing: ['repo_name_rule'] };
  const boardTitle = expandBoardTitle(boardRule || '{name}', input);
  if (!boardTitle) return { configured: false, missing: ['board_title_rule'] };
  const visibility: RepoVisibility = defaults.repo_visibility === 'public' || defaults.repo_visibility === 'internal'
    ? defaults.repo_visibility
    : 'private';
  return {
    configured: true,
    missing: [],
    org,
    repoName,
    repo: `${org}/${repoName}`,
    visibility,
    template: (defaults.repo_template ?? '').trim() || undefined,
    boardTitle,
    boardColumns: (defaults.board_columns ?? []).map((c) => c.trim()).filter(Boolean),
    boardTemplate: boardTemplate || undefined,
    baseBranch: (defaults.base_branch ?? '').trim() || undefined,
    requiredChecks: (defaults.required_checks ?? []).map((c) => c.trim()).filter(Boolean),
  };
}

function refuseCredentialFields(body: unknown): void {
  if (!body || typeof body !== 'object') return;
  for (const k of CREDENTIAL_KEYS) {
    if (k in (body as Record<string, unknown>))
      throw new AccessLayerError('secret_rejected', `secret_rejected: credential field ${k} is not accepted`, 400);
  }
}

export async function confirmNewProduct(opts: {
  registry: InMemoryProductRegistry;
  repoCreator: RepoCreator;
  boardCreator: BoardCreator;
  firstCommit: FirstCommitWriter;
  visibility: RepoVisibilityChecker;
  defaults: NewProductDefaults;
  input: ConfirmNewProductInput;
  identity?: FleetIdentity;
  maxRepos?: number;
}): Promise<{
  product: Product;
  repo: string;
  board: string;
  sdlcCommit: string;
  appVisibility: AppVisibilityRecord;
  created: { repo: true; board: true; sdlcYaml: true };
}> {
  refuseCredentialFields(opts.input);
  assertNoSecrets(opts.input);
  const name = (opts.input.name ?? '').trim();
  const productId = slugify(name);
  const scope_id = (opts.input.scope_id ?? productId).trim() || productId;
  const plan = planNewProduct(opts.defaults, { name, scope_id });
  if (!plan.configured && plan.jiraNotBuilt)
    throw new AccessLayerError('new_product_not_configured', 'Jira is saved as the backlog tool, but creating a Jira project for a brand-new product is not built yet. Change the backlog tool to GitHub Projects in fleet configuration, or use an existing repo.', 409);
  if (!plan.configured)
    throw new AccessLayerError('new_product_not_configured', `Fill in ${plan.missing.join(', ')} before creating a brand-new product repo`, 409);
  if (await opts.registry.get(productId))
    throw new AccessLayerError('scope_id_taken', `product id ${productId} already exists`, 409);
  if (plan.repo && await opts.registry.productForRepo(plan.repo))
    throw new AccessLayerError('repo_exists', `repo ${plan.repo} is already claimed`, 409);

  const preview = {
    name,
    costCenter: opts.input.costCenter,
    repos: [plan.repo!],
    techLead: opts.input.techLead,
    pm: opts.input.pm,
  };
  const invalid = validateRegistration(preview, opts.maxRepos ?? 1);
  if (invalid.length) throw new RegistrationError(invalid);

  const identity = opts.identity ?? 'flow';
  const created = await opts.repoCreator.createOrgRepo(identity, {
    org: plan.org!,
    name: plan.repoName!,
    visibility: plan.visibility!,
    description: (opts.input.purpose ?? name).slice(0, 300),
    template: plan.template,
  });

  await opts.registry.register({
    name,
    repos: [created.fullName],
    techLead: opts.input.techLead,
    pm: opts.input.pm,
  }, opts.maxRepos ?? 1, typeof opts.input.costCenter === 'string' ? { costCenter: opts.input.costCenter } : {});

  const board = await opts.boardCreator.createLinkedBoard(identity, {
    org: plan.org!,
    repo: created.fullName,
    repoNodeId: created.nodeId,
    title: plan.boardTitle!,
    columns: plan.boardColumns,
    templateProject: plan.boardTemplate,
  });

  const yaml = buildSdlcYaml({
    repo: created.fullName,
    baseBranch: plan.baseBranch || created.defaultBranch || 'main',
    requiredChecks: plan.requiredChecks,
    board: board.board,
    scopeId: scope_id,
    name,
    pm: opts.input.pm,
    techLead: opts.input.techLead,
    purpose: opts.input.purpose,
  });
  const commit = await opts.firstCommit.writeFirstCommit(identity, {
    repo: created.fullName,
    path: 'sdlc.yaml',
    content: yaml,
    message: `Add sdlc.yaml for ${name}`,
    branch: plan.baseBranch || created.defaultBranch || 'main',
  });

  const [cody, rev] = await Promise.all([
    opts.visibility.canSeeRepo('cody', created.fullName),
    opts.visibility.canSeeRepo('rev', created.fullName),
  ]);
  const appVisibility: AppVisibilityRecord = { cody: cody.canSee, rev: rev.canSee };

  const product = await opts.registry.recordNewProductSetup(productId, {
    board: board.board,
    boardUrl: board.url,
    sdlcCommit: commit.sha,
    appVisibility,
  });

  return {
    product,
    repo: created.fullName,
    board: board.board,
    sdlcCommit: commit.sha,
    appVisibility,
    created: { repo: true, board: true, sdlcYaml: true },
  };
}

export function repoClaimedText(repo: string): string {
  return `The repo ${repo} already belongs to another product in this fleet, so it cannot be used here. Use another repo name.`;
}

/** Flo's onboarding for a product that Save already stored. Creates the repo and board; the portal does not. */
export async function onboardSavedNewProduct(opts: {
  registry: InMemoryProductRegistry;
  repoCreator: RepoCreator;
  boardCreator: BoardCreator;
  firstCommit: FirstCommitWriter;
  visibility: RepoVisibilityChecker;
  defaults: NewProductDefaults;
  productId: string;
  identity?: FleetIdentity;
}): Promise<{
  product: Product;
  repo: string;
  board: string;
  sdlcCommit: string;
  appVisibility: AppVisibilityRecord;
}> {
  const product = await opts.registry.get(opts.productId);
  if (!product) throw new AccessLayerError('product_not_found', `product id ${opts.productId} does not exist`, 404);
  const plan = planNewProduct(opts.defaults, { name: product.name, scope_id: product.productId, repo_name: product.repoName });
  if (!plan.configured && plan.jiraNotBuilt)
    throw new AccessLayerError('new_product_not_configured', 'Jira is saved as the backlog tool, but creating a Jira project for a brand-new product is not built yet. Change the backlog tool to GitHub Projects in fleet configuration, or use an existing repo.', 409);
  if (!plan.configured)
    throw new AccessLayerError('new_product_not_configured', `Fill in ${plan.missing.join(', ')} before creating a brand-new product repo`, 409);
  if (plan.repo && await opts.registry.productForRepo(plan.repo)) {
    const owner = await opts.registry.productForRepo(plan.repo);
    if (owner && owner.productId !== product.productId)
      throw new AccessLayerError('repo_claimed', repoClaimedText(plan.repo), 409);
  }

  const identity = opts.identity ?? 'flow';
  const created = product.repos[0]
    ? { fullName: product.repos[0], nodeId: '', defaultBranch: plan.baseBranch || 'main' }
    : await opts.repoCreator.createOrgRepo(identity, {
      org: plan.org!,
      name: plan.repoName!,
      visibility: plan.visibility!,
      description: (product.purpose ?? product.name).slice(0, 300),
      template: plan.template,
    });

  await opts.registry.claimRepo(product.productId, created.fullName);

  const board = await opts.boardCreator.createLinkedBoard(identity, {
    org: plan.org!,
    repo: created.fullName,
    repoNodeId: created.nodeId,
    title: plan.boardTitle!,
    columns: plan.boardColumns,
    templateProject: plan.boardTemplate,
  });

  const yaml = buildSdlcYaml({
    repo: created.fullName,
    baseBranch: plan.baseBranch || created.defaultBranch || 'main',
    requiredChecks: plan.requiredChecks,
    board: board.board,
    scopeId: product.productId,
    name: product.name,
    pm: product.pm,
    techLead: product.techLead,
    purpose: product.purpose,
  });
  const commit = await opts.firstCommit.writeFirstCommit(identity, {
    repo: created.fullName,
    path: 'sdlc.yaml',
    content: yaml,
    message: `Add sdlc.yaml for ${product.name}`,
    branch: plan.baseBranch || created.defaultBranch || 'main',
  });

  const [cody, rev] = await Promise.all([
    opts.visibility.canSeeRepo('cody', created.fullName),
    opts.visibility.canSeeRepo('rev', created.fullName),
  ]);
  const appVisibility: AppVisibilityRecord = { cody: cody.canSee, rev: rev.canSee };
  const updated = await opts.registry.recordNewProductSetup(product.productId, {
    board: board.board,
    boardUrl: board.url,
    sdlcCommit: commit.sha,
    appVisibility,
  });
  return {
    product: updated,
    repo: created.fullName,
    board: board.board,
    sdlcCommit: commit.sha,
    appVisibility,
  };
}
