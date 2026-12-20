// Confirm a brand-new product: create its repo through the access layer and record it on the product.
// Board creation and sdlc.yaml are a later slice.

import type { FleetIdentity, RepoCreator, RepoVisibility } from '../../../access/interface.ts';
import { AccessLayerError } from '../../../access/errors.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { type InMemoryProductRegistry, type Product, RegistrationError, slugify, validateRegistration } from '../registry/product.ts';

export interface NewProductDefaults {
  github_org?: string;
  repo_name_rule?: string;
  repo_visibility?: RepoVisibility | '';
  repo_template?: string;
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
  org?: string;
  repo?: string;
  repoName?: string;
  visibility?: RepoVisibility;
  template?: string;
}

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CREDENTIAL_KEYS = ['token', 'privateKey', 'private_key', 'pat', 'apiKey', 'api_key', 'installationToken', 'githubToken'];

export function expandRepoName(rule: string, vars: { scope_id: string; name: string }): string {
  return String(rule)
    .split('{scope_id}').join(vars.scope_id)
    .split('{name}').join(vars.name)
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

export function planNewProduct(defaults: NewProductDefaults, input: { name: string; scope_id: string }): NewProductPlan {
  const missing: string[] = [];
  const org = (defaults.github_org ?? '').trim();
  const rule = (defaults.repo_name_rule ?? '').trim();
  if (!org) missing.push('github_org');
  else if (!ORG.test(org)) missing.push('github_org');
  if (!rule) missing.push('repo_name_rule');
  else if (!/\{scope_id\}|\{name\}/.test(rule)) missing.push('repo_name_rule');
  if (missing.length) return { configured: false, missing };
  const repoName = expandRepoName(rule, input);
  if (!repoName) return { configured: false, missing: ['repo_name_rule'] };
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
  defaults: NewProductDefaults;
  input: ConfirmNewProductInput;
  identity?: FleetIdentity;
  maxRepos?: number;
}): Promise<{ product: Product; repo: string; created: { repo: true } }> {
  refuseCredentialFields(opts.input);
  assertNoSecrets(opts.input);
  const name = (opts.input.name ?? '').trim();
  const productId = slugify(name);
  const scope_id = (opts.input.scope_id ?? productId).trim() || productId;
  const plan = planNewProduct(opts.defaults, { name, scope_id });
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

  const created = await opts.repoCreator.createOrgRepo(opts.identity ?? 'flow', {
    org: plan.org!,
    name: plan.repoName!,
    visibility: plan.visibility!,
    description: (opts.input.purpose ?? name).slice(0, 300),
    template: plan.template,
  });

  const product = await opts.registry.register({
    name,
    repos: [created.fullName],
    techLead: opts.input.techLead,
    pm: opts.input.pm,
  }, opts.maxRepos ?? 1, typeof opts.input.costCenter === 'string' ? { costCenter: opts.input.costCenter } : {});

  return { product, repo: created.fullName, created: { repo: true } };
}
