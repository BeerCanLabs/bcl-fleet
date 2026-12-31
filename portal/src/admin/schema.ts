// Fleet admin settings: company name, cloud defaults, and new-product GitHub and board rules.
// Names and rules only. Secret-shaped values are refused on write (process/secrets-rule.md).
// Field names match the existing Product Portal admin settings so parallel setup slices share one contract.

import { assertNoSecrets } from '../secrets/detect.ts';

// GA is a factory in AWS or GCP, so the cloud target is only aws or gcp.
export const CLOUD_TARGETS = ['aws', 'gcp'] as const;
export type CloudTarget = (typeof CLOUD_TARGETS)[number];

/** True for a cloud target GA supports: aws or gcp. */
export function isCloudTarget(value: string): boolean {
  return (CLOUD_TARGETS as readonly string[]).includes(value);
}

export const REPO_VISIBILITIES = ['private', 'internal', 'public'] as const;
export type RepoVisibility = (typeof REPO_VISIBILITIES)[number];

export const BACKLOG_TOOLS = ['github', 'jira'] as const;
export type BacklogTool = (typeof BACKLOG_TOOLS)[number];

export interface CloudSettings {
  /** Cloud the fleet uses for new products. Empty until an admin sets it. */
  target: string;
  /** Default region for new products, e.g. a region slug. */
  region: string;
  /** Default environment name for new products, e.g. the deploy environment slug. */
  environment: string;
}

export interface NewProductSettings {
  github_org: string;
  repo_name_rule: string;
  repo_visibility: string;
  repo_template: string;
  base_branch: string;
  required_checks: string[];
  backlog_tool: string;
  board_title_rule: string;
  board_columns: string[];
  board_template_project: string;
  jira_project_key_rule: string;
}

/**
 * How the drafting table came to be: DRAFT already installed there, or set up there new. DRAFT is required, so there
 * is no "no DRAFT" answer; one saved before that (no-draft) is read as not answered, and setup asks again.
 */
export const DRAFT_SETTING_ANSWERS = ['already-adopted', 'want-to-adopt'] as const;
const RETIRED_DRAFT_ANSWERS = ['no-draft', 'none'];

/** DRAFT drafting table recorded by guided fleet setup. Empty answer and table: not set yet. */
export interface DraftSettings {
  answer: string;
  drafting_table: string;
}

/**
 * The company's answer to who may create product repos (docs/guided-setup.md, "Who may create product repos"). The
 * fleet recommends nothing and assumes nothing: until it is answered, only a fleet admin may.
 */
export const REPO_CREATORS = ['any-product-team', 'fleet-admins'] as const;

export interface RepoCreationSettings {
  who: string;
  /** Set by the portal when the answer is given or changed, never taken from the request. */
  answered_by: string;
  answered_at: string;
}

/**
 * "Let Thanos create and deploy": the fleet admin's approval for Thanos to create infrastructure, deploy, and create or
 * recreate the CI/CD job, for every product whose own deploys are on. Until it is answered he does none of it.
 */
export const THANOS_DEPLOYS = ['yes', 'no'] as const;

export interface ThanosSettings {
  deploys: string;
  /** Set by the portal when the answer is given or changed, never taken from the request. */
  answered_by: string;
  answered_at: string;
}

export interface FleetAdminSettings {
  company_name: string;
  cloud: CloudSettings;
  new_product: NewProductSettings;
  draft: DraftSettings;
  repo_creation: RepoCreationSettings;
  thanos: ThanosSettings;
}

export interface MissingSetting {
  key: string;
  label: string;
}

export const EMPTY_SETTINGS: FleetAdminSettings = Object.freeze({
  company_name: '',
  cloud: { target: '', region: '', environment: '' },
  new_product: {
    github_org: '',
    repo_name_rule: '',
    repo_visibility: '',
    repo_template: '',
    base_branch: '',
    required_checks: [],
    backlog_tool: '',
    board_title_rule: '',
    board_columns: [],
    board_template_project: '',
    jira_project_key_rule: '',
  },
  draft: { answer: '', drafting_table: '' },
  repo_creation: { who: '', answered_by: '', answered_at: '' },
  thanos: { deploys: '', answered_by: '', answered_at: '' },
}) as FleetAdminSettings;

/**
 * The fleet's opinionated defaults (docs/guided-setup.md, "Fleet defaults and Advanced options"). Guided setup
 * asks only what the fleet cannot decide (company, cloud, region, GitHub organization, backlog tool, drafting table); every
 * other new-product setting starts from these and can be changed under Advanced options. An empty template, base
 * branch, required-checks list and board to copy mean: start empty, use the new repo's default branch, no extra
 * required checks (the fleet's own merge gate still applies), and build the board from the columns.
 */
export const FLEET_SETTING_DEFAULTS = Object.freeze({
  environment: 'dev',
  repo_name_rule: '{scope_id}',
  repo_visibility: 'private',
  board_title_rule: '{name}',
  board_columns: Object.freeze(['Backlog', 'Ready', 'In progress', 'In review', 'Done']) as readonly string[],
  jira_project_key_rule: '{SCOPE}',
});

/** The settings with every empty defaulted setting filled from FLEET_SETTING_DEFAULTS. Saved values are kept. */
export function withFleetDefaults(settings: FleetAdminSettings): FleetAdminSettings {
  const d = FLEET_SETTING_DEFAULTS;
  const p = settings.new_product;
  return {
    ...settings,
    cloud: { ...settings.cloud, environment: settings.cloud.environment || d.environment },
    new_product: {
      ...p,
      repo_name_rule: p.repo_name_rule || d.repo_name_rule,
      repo_visibility: p.repo_visibility || d.repo_visibility,
      required_checks: [...p.required_checks],
      board_title_rule: p.board_title_rule || d.board_title_rule,
      board_columns: p.board_columns.length ? [...p.board_columns] : [...d.board_columns],
      jira_project_key_rule: p.jira_project_key_rule || d.jira_project_key_rule,
    },
    draft: { ...settings.draft },
    repo_creation: { ...settings.repo_creation },
    thanos: { ...settings.thanos },
  };
}

/**
 * A submitted settings document with every setting that equals its fleet default made empty, so the saved settings
 * hold only what the admin chose and a later change to a default reaches this fleet too. The schema has no separate
 * "unset", so empty means "use the fleet default"; withFleetDefaults fills it on read. Anything that is not a plain
 * object is returned as it is, for validation to refuse.
 */
export function withoutFleetDefaults(input: unknown): unknown {
  if (!isPlainObject(input)) return input;
  const d = FLEET_SETTING_DEFAULTS;
  // Who saved last is the portal's to say, so settings that were read can be sent back as they are.
  const { updated: _updated, ...out }: Record<string, unknown> = input;
  if (isPlainObject(input.cloud)) {
    const c = { ...input.cloud };
    if (str(c.environment) === d.environment) c.environment = '';
    out.cloud = c;
  }
  if (isPlainObject(input.new_product)) {
    const n: Record<string, unknown> = { ...input.new_product };
    for (const k of ['repo_name_rule', 'repo_visibility', 'board_title_rule', 'jira_project_key_rule'] as const) {
      if (str(n[k]) === d[k]) n[k] = '';
    }
    if (n.board_columns !== undefined && list(n.board_columns).join('|') === d.board_columns.join('|')) n.board_columns = [];
    out.new_product = n;
  }
  return out;
}

/** Human labels used when a brand-new product setup names a missing setting. */
export const SETTING_LABELS: Record<string, string> = {
  company_name: 'Company name',
  'cloud.target': 'Cloud target',
  'cloud.region': 'Cloud region',
  'cloud.environment': 'Cloud environment',
  'new_product.github_org': 'GitHub organization for new repos',
  'new_product.repo_name_rule': 'Repo naming rule',
  'new_product.repo_visibility': 'Repo visibility',
  'new_product.backlog_tool': 'Board tool',
  'new_product.board_title_rule': 'Board naming rule',
  'new_product.board_columns': 'Board columns',
  'new_product.board_template_project': 'Board to copy',
  'new_product.jira_project_key_rule': 'Jira project key rule',
};

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BOARD = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/projects\/[1-9][0-9]{0,8}$/;
const SLUG = /^[a-z][a-z0-9-]{0,62}$/;
const REGION = /^[a-z][a-z0-9-]{0,62}$/;
const SECRET_KEY = /(secret|password|token|api[_-]?key|private[_-]?key|credential|access[_-]?key)/i;

const LIST_KEYS = new Set(['new_product.required_checks', 'new_product.board_columns']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function list(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(',');
  return raw.map((x) => String(x).trim()).filter(Boolean);
}

function walkKeys(value: unknown, path: string, errors: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkKeys(v, `${path}[${i}]`, errors));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const next = path ? `${path}.${k}` : k;
    if (SECRET_KEY.test(k)) errors.push(`${next} is not allowed: settings hold names and rules only, never secrets`);
    walkKeys(v, next, errors);
  }
}

function rejectUnknown(obj: unknown, allowed: readonly string[], path: string, errors: string[]): void {
  if (!isPlainObject(obj)) return;
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`unknown key ${path}${k}`);
  }
}

/** Fill a settings document from stored or submitted values. Unknown keys are kept so validation can reject them. */
export function fillSettings(input: unknown): FleetAdminSettings {
  const src = isPlainObject(input) ? input : {};
  const cloud = isPlainObject(src.cloud) ? src.cloud : {};
  const np = isPlainObject(src.new_product) ? src.new_product : {};
  const draft = isPlainObject(src.draft) ? src.draft : {};
  const rc = isPlainObject(src.repo_creation) ? src.repo_creation : {};
  const th = isPlainObject(src.thanos) ? src.thanos : {};
  const out: FleetAdminSettings = {
    company_name: str(src.company_name).slice(0, 80),
    cloud: {
      target: str(cloud.target),
      region: str(cloud.region),
      environment: str(cloud.environment),
    },
    new_product: {
      github_org: str(np.github_org),
      repo_name_rule: str(np.repo_name_rule),
      repo_visibility: str(np.repo_visibility),
      repo_template: str(np.repo_template),
      base_branch: str(np.base_branch),
      required_checks: list(np.required_checks),
      backlog_tool: str(np.backlog_tool),
      board_title_rule: str(np.board_title_rule),
      board_columns: list(np.board_columns),
      board_template_project: str(np.board_template_project),
      jira_project_key_rule: str(np.jira_project_key_rule),
    },
    // The answer and the drafting table go together. A retired answer (no-draft, saved before DRAFT was required),
    // or a table saved with no answer, is read as not answered, so setup asks for the drafting table again. The chat
    // does the same (applyFleetDefaults). Unknown answers are kept so validation can refuse them.
    draft: RETIRED_DRAFT_ANSWERS.includes(str(draft.answer)) || !str(draft.answer)
      ? { answer: '', drafting_table: '' }
      : { answer: str(draft.answer), drafting_table: str(draft.drafting_table) },
    repo_creation: { who: str(rc.who), answered_by: str(rc.answered_by), answered_at: str(rc.answered_at) },
    thanos: { deploys: str(th.deploys), answered_by: str(th.answered_by), answered_at: str(th.answered_at) },
  };
  return out;
}

export class SettingsInvalidError extends Error {
  readonly code = 'settings_invalid';
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`settings_invalid: ${errors.join('; ')}`);
    this.errors = errors;
  }
}

/** Validate a settings document. Empty fields are allowed on save; new-product setup names the ones still missing. */
export function validateSettings(input: unknown): string[] {
  const errors: string[] = [];
  assertNoSecrets(input);
  walkKeys(input, '', errors);
  if (!isPlainObject(input) && input !== undefined && input !== null) {
    errors.push('settings must be an object');
    return errors;
  }
  const src = isPlainObject(input) ? input : {};
  rejectUnknown(src, ['company_name', 'cloud', 'new_product', 'draft', 'repo_creation', 'thanos'], '', errors);
  if (src.cloud !== undefined) rejectUnknown(src.cloud, ['target', 'region', 'environment'], 'cloud.', errors);
  if (src.new_product !== undefined) {
    rejectUnknown(src.new_product, Object.keys(EMPTY_SETTINGS.new_product), 'new_product.', errors);
  }

  const s = fillSettings(input);
  if (s.company_name.length > 80) errors.push('Company name must be 80 characters or fewer');
  if (s.cloud.target && !isCloudTarget(s.cloud.target))
    errors.push('Cloud target must be aws or gcp');
  if (s.cloud.region && !REGION.test(s.cloud.region))
    errors.push('Cloud region must be a lowercase slug, for example us-east-1');
  if (s.cloud.environment && !SLUG.test(s.cloud.environment))
    errors.push('Cloud environment must be a lowercase slug, for example devspace');

  const p = s.new_product;
  if (p.github_org && !ORG.test(p.github_org)) errors.push('The GitHub organization should be just its name, like acme.');
  if (p.repo_visibility && !(REPO_VISIBILITIES as readonly string[]).includes(p.repo_visibility))
    errors.push('Repo visibility must be private, internal or public.');
  if (p.repo_template && !REPO.test(p.repo_template)) errors.push('The template repo must be owner/name.');
  if (p.repo_template && p.repo_visibility === 'internal')
    errors.push('GitHub cannot copy a template repo into an internal repo. Choose private or public repos, or start new repos empty.');
  if (p.backlog_tool && !(BACKLOG_TOOLS as readonly string[]).includes(p.backlog_tool))
    errors.push('The board tool must be github or jira.');
  if (p.board_template_project && !BOARD.test(p.board_template_project))
    errors.push('The board to copy must be org/projects/number.');
  if (p.repo_name_rule && !/\{scope_id\}|\{name\}/.test(p.repo_name_rule))
    errors.push('The repo naming rule must use {scope_id} or {name}, or every product would get the same repo name.');
  if (p.board_title_rule && !/\{scope_id\}|\{name\}/.test(p.board_title_rule))
    errors.push('The board naming rule must use {scope_id} or {name}.');
  if (p.jira_project_key_rule && !/\{scope_id\}|\{name\}|\{SCOPE\}/.test(p.jira_project_key_rule))
    errors.push('The Jira project key rule must use {scope_id}, {name} or {SCOPE}.');
  if (src.draft !== undefined) rejectUnknown(src.draft, ['answer', 'drafting_table'], 'draft.', errors);
  // Checked as submitted: reading a saved retired answer is fine, but a new one is refused.
  const raw = isPlainObject(src.draft) ? src.draft : {};
  const d = { answer: str(raw.answer), drafting_table: str(raw.drafting_table) };
  if (RETIRED_DRAFT_ANSWERS.includes(d.answer))
    errors.push('DRAFT is required, so "No DRAFT" is no longer an answer. Name the drafting table instead.');
  else if (d.answer && !(DRAFT_SETTING_ANSWERS as readonly string[]).includes(d.answer))
    errors.push('The DRAFT answer must be already-adopted or want-to-adopt.');
  else if (d.answer && !d.drafting_table) errors.push('Name the drafting table repository, as owner/name.');
  else if (!d.answer && d.drafting_table)
    errors.push('Say how the drafting table came to be: already-adopted (DRAFT is installed there) or want-to-adopt (set DRAFT up there).');
  if (d.drafting_table && !REPO.test(d.drafting_table)) errors.push('The drafting table repository must be owner/name.');
  if (src.repo_creation !== undefined) {
    if (!isPlainObject(src.repo_creation)) errors.push('repo_creation must be an object');
    rejectUnknown(src.repo_creation, ['who', 'answered_by', 'answered_at'], 'repo_creation.', errors);
  }
  if (s.repo_creation.who && !(REPO_CREATORS as readonly string[]).includes(s.repo_creation.who))
    errors.push('Who may create product repos must be any-product-team or fleet-admins.');
  if (src.thanos !== undefined) {
    if (!isPlainObject(src.thanos)) errors.push('thanos must be an object');
    rejectUnknown(src.thanos, ['deploys', 'answered_by', 'answered_at'], 'thanos.', errors);
    // A value that is not text would otherwise be read as not answered, and saved as that.
    if (isPlainObject(src.thanos) && src.thanos.deploys !== undefined && typeof src.thanos.deploys !== 'string') errors.push('Whether Thanos may create and deploy must be yes or no.');
  }
  if (s.thanos.deploys && !(THANOS_DEPLOYS as readonly string[]).includes(s.thanos.deploys))
    errors.push('Whether Thanos may create and deploy must be yes or no.');
  return errors;
}

export function checkedSettings(input: unknown): FleetAdminSettings {
  const errors = validateSettings(input);
  if (errors.length) throw new SettingsInvalidError(errors);
  return fillSettings(input);
}

/**
 * Why this person may not have a product repo created, or an existing one protected; '' when they may. The one rule for
 * both, asked on the server before anything is saved or started.
 */
export function repoCreationRefusal(settings: FleetAdminSettings, isFleetAdmin: boolean): string {
  if (isFleetAdmin || settings.repo_creation.who === 'any-product-team') return '';
  return settings.repo_creation.who === 'fleet-admins'
    ? 'Your company lets only fleet admins create product repos or have existing ones protected. Ask a fleet admin to do it.'
    : 'Your company has not said yet who may create product repos, so only a fleet admin can create one or have an existing one protected. A fleet admin answers that question in fleet setup.';
}

function missing(key: string): MissingSetting {
  return { key, label: SETTING_LABELS[key] ?? key };
}

/**
 * Settings a brand-new product needs. Empty values are named, after the fleet defaults are applied, so only what
 * the fleet cannot decide (company, cloud, region, GitHub organization, backlog tool) can be missing. Optional
 * extras (template, base branch, required checks, board to copy) are never required.
 */
export function missingNewProductSettings(saved: FleetAdminSettings): MissingSetting[] {
  const settings = withFleetDefaults(saved);
  const out: MissingSetting[] = [];
  if (!settings.company_name) out.push(missing('company_name'));
  // A cloud target saved before only aws and gcp were accepted (for example azure) does not count as set.
  if (!settings.cloud.target || !isCloudTarget(settings.cloud.target)) out.push(missing('cloud.target'));
  if (!settings.cloud.region) out.push(missing('cloud.region'));
  if (!settings.cloud.environment) out.push(missing('cloud.environment'));
  const p = settings.new_product;
  if (!p.github_org) out.push(missing('new_product.github_org'));
  if (!p.repo_name_rule) out.push(missing('new_product.repo_name_rule'));
  if (!p.backlog_tool) out.push(missing('new_product.backlog_tool'));
  if (p.backlog_tool === 'jira') {
    if (!p.jira_project_key_rule) out.push(missing('new_product.jira_project_key_rule'));
  } else if (p.backlog_tool === 'github' || !p.backlog_tool) {
    if (!p.board_title_rule && !p.board_template_project) out.push(missing('new_product.board_title_rule'));
  }
  return out;
}

export function missingSettingsMessage(missingList: MissingSetting[]): string {
  if (!missingList.length) return '';
  const names = missingList.map((m) => m.label);
  const listText = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `A fleet admin needs to fill in: ${listText}.`;
}

export function settingsFromForm(form: URLSearchParams): FleetAdminSettings {
  const doc: Record<string, unknown> = { cloud: {}, new_product: {} };
  const cloud = doc.cloud as Record<string, unknown>;
  const np = doc.new_product as Record<string, unknown>;
  for (const [key, value] of form.entries()) {
    if (key === 'company_name') doc.company_name = value;
    else if (key.startsWith('cloud.')) cloud[key.slice('cloud.'.length)] = value;
    else if (key.startsWith('new_product.')) {
      const field = key.slice('new_product.'.length);
      np[field] = LIST_KEYS.has(key) ? String(value).split(',') : value;
    }
  }
  return fillSettings(doc);
}

export function wordmarkText(companyName: string): string {
  const name = companyName.trim();
  return name ? `${name} | Product portal` : 'Product portal';
}
