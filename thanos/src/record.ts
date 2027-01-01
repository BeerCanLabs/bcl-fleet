// Environment records, infrastructure records and deployment records (docs/thanos-environments.md sections 2 and 5).
// One state directory holds them. Records hold names and credential references, never secret values.

import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { assertNoSecrets } from './secrets.ts';
import { sinkOf } from './results.ts';
import { credentialRefFitsCloud, credentialRefValid } from './credentials.ts';
import { parseDataFile } from './damaged-file.ts';

export const CLOUDS = ['aws', 'gcp', 'local'] as const;
export type Cloud = (typeof CLOUDS)[number];
export const STACKS = ['database-website'] as const;
export type Stack = (typeof STACKS)[number];

/** Names given to a product environment's cloud resources. Kept in the infrastructure record, so they never change once used. */
export interface ResourceNames {
  /** Prefix of every resource, at most 40 characters. */
  prefix: string;
  /** GCP: the service account the app runs as, and the Serverless VPC Access connector, which allow fewer characters. */
  runtimeAccount: string;
  connector: string;
}

export interface EnvironmentRecord {
  product: string;
  cloud: Cloud;
  account: string;
  region: string;
  environment: string;
  credentialRef: string;
  stack: Stack;
  /** AWS: the only IPv4 ranges the app accepts connections from. Without any, Thanos refuses to create it. */
  allowedFrom?: string[];
  /** The company's choice: the database is protected from deletion, leaves a final snapshot on AWS, and keeps backups longer. */
  protectData?: boolean;
  /** AWS with data protection: the name people open, and the Route 53 hosted zone it is in. The app then answers HTTPS only. */
  domain?: string;
  hostedZone?: string;
  /** Google Cloud: the number of the project in `account`. A CI job needs it to sign in (docs/agent-ci-jobs.md). */
  projectNumber?: string;
  /** When `credentialRef` or `account` last became another one: what Thanos reported before that says nothing about this one. */
  credentialChangedAt?: string;
  updatedAt: string;
  /** Filled in from the infrastructure record when an environment is loaded (withNames); not part of the stored record. */
  names?: ResourceNames;
  /** A preview on Google Cloud: the VPC connector of the product's main environment, which it uses too. Not part of the stored record. */
  mainConnector?: string;
  /** Google Cloud: the project's network has a private connection for databases that is not this environment's own. Not part of the stored record. */
  sharedPeering?: boolean;
  /** Google Cloud: the address range of its VPC connector, when the one from its name is another product's. Not part of the stored record. */
  connectorRange?: string;
}

export type InfraStatus = 'applying' | 'ready' | 'failed' | 'destroying' | 'destroy-failed';

export interface InfraRecord {
  product: string;
  environment: string;
  cloud: Cloud;
  stack: Stack;
  resources: Array<{ kind: string; name: string; id?: string }>;
  /** When the infrastructure was last created or updated successfully; empty when it never was. */
  appliedAt: string;
  /** Records written before this field existed are of finished environments. */
  status?: InfraStatus;
  /** Why the last apply or destroy failed. */
  reason?: string;
  /** When the last apply or destroy began. */
  startedAt?: string;
  /** The last apply ended before it began anything, because the credential could not be used: not delivered, refused by the cloud, or for another account. */
  refused?: true;
  /** Every apply so far was refused like that, so nothing of this environment can exist. */
  nothingMade?: true;
  names?: ResourceNames;
  /** Production only: the last apply turned deletion protection off, so destroy may run. */
  deletable?: true;
  /** AWS: the domain the app answers on over HTTPS since the last apply. */
  domain?: string;
  /** AWS: this record began with a stack that did not exist, and no apply has finished since. */
  firstTry?: true;
  /** Local fake only: the port the hosting listens on. */
  port?: number;
}

export interface DeploymentRecord {
  product: string;
  environment: string;
  cloud: Cloud;
  url: string | null;
  sha: string;
  pr?: number;
  deployedBy: 'thanos';
  via: 'codebuild' | 'cloud-build' | 'local';
  status: 'deployed' | 'failed';
  reason?: string;
  deployedAt: string;
  database?: { engine: string; reachable: boolean };
  /** Until when this version keeps the test environment for QA (section 5a), when it was deployed in a turn. */
  turn?: { expiresAt: string };
}

/** At most 64 characters: the longest name a certificate can be for. */
const DOMAIN = /^(?=.{4,64}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;
const REGION = /^[a-z]+(-[a-z]+)+-?[0-9]+$/;
const AWS_ACCOUNT = /^[0-9]{12}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

export function isSlug(v: unknown): v is string {
  return typeof v === 'string' && SLUG.test(v);
}

/** Refuse a product id from the command line that is not a slug, so it cannot name a path outside the state directory. */
export function assertProductSlug(product: string): void {
  if (!isSlug(product)) throw new Error('product must be a lowercase slug (the product id in the Product Portal registry)');
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.BCL_FLEET_STATE_DIR || '.bcl-fleet-state');
}

export function environmentPath(stateDir: string, product: string): string {
  return join(stateDir, 'environments', `${product}.json`);
}
export function infraPath(stateDir: string, product: string, environment: string): string {
  return join(stateDir, 'environments', product, 'infra', `${environment}.json`);
}
export function deploymentPath(stateDir: string, product: string, environment: string): string {
  return join(stateDir, 'environments', product, 'deployments', `${environment}.json`);
}
export function tessaSetupPath(stateDir: string): string {
  return join(stateDir, 'tessa', 'setup.json');
}
export function localDir(stateDir: string, product: string, environment: string): string {
  return join(stateDir, 'local', `${product}-${environment}`);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return parseDataFile(await readFile(file, 'utf8'), file) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Records are checked again when read (docs/thanos-environments.md section 2): the product and environment
 * stored in them name directories, so a record changed on disk must not be able to point outside the state directory.
 */
function checkStored(file: string, r: { product?: unknown; environment?: unknown }, product: string, environment?: string): void {
  if (r.product !== undefined && r.product !== product) throw new Error(`the record ${file} names a different product than ${product}; refusing to use it`);
  if (r.product !== undefined && !isSlug(r.product)) throw new Error(`the record ${file} has a product that is not a lowercase slug; refusing to use it`);
  if (r.environment !== undefined && !isSlug(r.environment)) throw new Error(`the record ${file} has an environment that is not a lowercase slug; refusing to use it`);
  if (environment !== undefined && r.environment !== undefined && r.environment !== environment) throw new Error(`the record ${file} names a different environment than ${environment}; refusing to use it`);
}

async function readChecked<T extends { product?: unknown; environment?: unknown }>(file: string, product: string, environment?: string): Promise<T | undefined> {
  assertProductSlug(product);
  if (environment !== undefined && !isSlug(environment)) throw new Error('environment must be a lowercase slug, for example test');
  const r = await readJson<T>(file);
  if (r) checkStored(file, r, product, environment);
  return r;
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  assertNoSecrets(value);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, file);
}

/** An address or range such as 203.0.113.7 or 203.0.113.0/24, written as AWS stores it. Undefined when it is not one, or is wider than /8. */
export function addressRange(text: string): string | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(text.trim());
  if (!m) return undefined;
  const parts = m.slice(1, 5).map(Number);
  const bits = m[5] === undefined ? 32 : Number(m[5]);
  if (parts.some((n) => n > 255) || bits < 8 || bits > 32) return undefined;
  const ip = parts.reduce((n, p) => n * 256 + p, 0);
  const size = 2 ** (32 - bits);
  const base = Math.floor(ip / size) * size;
  return [24, 16, 8, 0].map((s) => Math.floor(base / 2 ** s) % 256).join('.') + '/' + bits;
}

/** Whether the environment is made with HTTPS on AWS. On Google Cloud every app has it. */
export const awsHttps = (env: EnvironmentRecord): boolean => env.cloud === 'aws' && env.protectData === true && Boolean(env.domain && env.hostedZone);

/**
 * Why Thanos may not create the environment yet, or undefined. An AWS app never opens to every address, and with data
 * protection it never answers plain HTTP. `removing`: it is only changed so that it can be removed.
 */
export function inboundProblem(env: EnvironmentRecord, opts: { removing?: boolean } = {}): string | undefined {
  const needs = opts.removing && env.allowedFrom?.length ? undefined : environmentNeeds(env);
  return needs && `${needs.why} Record ${needs.fields.allowedFrom ? 'them' : 'it'} with: node thanos/cli.ts env set --product ${env.product} ... ${needs.flags} (docs/thanos-environments.md section 3)`;
}

/** What the record still misses, for whoever fills it in through the portal: `fields` are those of the portal's call, each with what goes there. */
export interface EnvironmentNeeds { why: string; text: string; flags: string; fields: Record<string, unknown> }
export function environmentNeeds(env: EnvironmentRecord): EnvironmentNeeds | undefined {
  if (env.cloud !== 'aws') return undefined;
  if (!env.allowedFrom?.length) {
    const why = `no addresses may reach ${env.product}/${env.environment} yet, and Thanos does not open it to everyone.`;
    return { why, text: `${why} Send them as allowedFrom, a list of addresses or ranges such as 203.0.113.7 or 203.0.113.0/24.`, flags: '--allow-from <address or range>[,<more>]', fields: { allowedFrom: ['<an address or range that may open the app, such as 203.0.113.7>'] } };
  }
  if (env.protectData !== true || awsHttps(env)) return undefined;
  const why = `${env.product}/${env.environment} has data protection, so it answers HTTPS only, and that needs a domain name.`;
  return { why, text: `${why} Send it as domain, with hostedZone, the Route 53 hosted zone it is in.`, flags: '--domain <name> --hosted-zone <Route 53 hosted zone id>', fields: { domain: '<a full name, such as notes.example.com>', hostedZone: '<the id of its Route 53 hosted zone>' } };
}

/** The bucket a product environment's CI/CD job reads its state from. */
export const cicdStateBucket = (env: EnvironmentRecord): string => `${namesOf(env).prefix}-fleet-state`;

export function validateEnvironment(input: Record<string, unknown>): { record?: EnvironmentRecord; errors: string[] } {
  const errors: string[] = [];
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  const product = s('product');
  const cloud = s('cloud');
  const account = s('account');
  const region = s('region') || (s('cloud') === 'local' ? 'local' : '');
  const environment = s('environment');
  const credentialRef = s('credentialRef') || (s('cloud') === 'local' ? 'local' : '');
  const stack = s('stack') || 'database-website';
  const protectData = input.protectData;
  const from = Array.isArray(input.allowedFrom) ? input.allowedFrom.map(String) : s('allowedFrom').split(',').map((x) => x.trim()).filter(Boolean);
  const ranges = from.map(addressRange);
  if (from.length && cloud !== 'aws') errors.push('allowed addresses can only be set for an AWS environment');
  else if (ranges.includes(undefined)) errors.push('allowed addresses must be IPv4 addresses or ranges no wider than /8, for example 203.0.113.7 or 203.0.113.0/24');
  if (from.length > 50) errors.push('at most 50 allowed addresses');
  const [domain, hostedZone] = [s('domain').toLowerCase().replace(/\.$/, ''), s('hostedZone').replace(/^\/hostedzone\//, '')];
  if ((domain || hostedZone) && cloud !== 'aws') errors.push('a domain can only be set for an AWS environment');
  else if (Boolean(domain) !== Boolean(hostedZone)) errors.push('a domain and its Route 53 hosted zone go together');
  if (domain && !DOMAIN.test(domain)) errors.push('domain must be a full name such as notes.example.com, with no address or path');
  if (hostedZone && !/^Z[A-Z0-9]{5,31}$/.test(hostedZone)) errors.push('hostedZone must be a Route 53 hosted zone id, for example Z0123456789ABCDEFGHIJ');
  const projectNumber = s('projectNumber');
  if (projectNumber && cloud !== 'gcp') errors.push('a project number can only be set for a Google Cloud environment');
  else if (projectNumber && !/^[1-9][0-9]{5,19}$/.test(projectNumber)) errors.push('projectNumber must be the number of the Google Cloud project, for example 123456789012');
  if (protectData !== undefined && typeof protectData !== 'boolean') errors.push('protectData must be true or false');
  if (!SLUG.test(product)) errors.push('product must be a lowercase slug (the product id in the Product Portal registry)');
  if (!(CLOUDS as readonly string[]).includes(cloud)) errors.push('cloud must be aws, gcp or local');
  if (!SLUG.test(environment)) errors.push('environment must be a lowercase slug, for example test');
  if (!region || (cloud !== 'local' && !REGION.test(region))) errors.push('region must be a cloud region, for example us-east-1 or us-central1');
  if (cloud === 'aws' && !AWS_ACCOUNT.test(account)) errors.push('account must be the 12-digit AWS account id');
  if (cloud === 'gcp' && !GCP_PROJECT.test(account)) errors.push('account must be the GCP project id');
  if (credentialRef && !credentialRefValid(credentialRef)) errors.push('credentialRef must be a reference such as keymaster:<agent>/<name>, aws-profile:<name>, gcp-account:<name>, env:<PREFIX>, aws-default, gcp-default or local');
  if (credentialRef && credentialRefValid(credentialRef) && (CLOUDS as readonly string[]).includes(cloud) && !credentialRefFitsCloud(cloud as Cloud, credentialRef)) errors.push(`credentialRef ${credentialRef} is not a ${cloud} credential reference`);
  if (!credentialRef) errors.push('credentialRef is required: a reference such as keymaster:thanos/aws-role, aws-profile:<name>, gcp-account:<name>, env:<PREFIX>, aws-default, gcp-default or local');
  if (!(STACKS as readonly string[]).includes(stack)) errors.push(`stack must be one of ${STACKS.join(', ')}`);
  if (cloud === 'local' && credentialRef && credentialRef !== 'local') errors.push('the local cloud uses credentialRef local');
  try { assertNoSecrets(input); } catch (e) { errors.push((e as Error).message); }
  if (errors.length) return { errors };
  return {
    errors,
    record: {
      product, cloud: cloud as Cloud, account: cloud === 'local' ? 'local' : account,
      region: region || 'local', environment, credentialRef, stack: stack as Stack,
      ...(from.length ? { allowedFrom: [...new Set(ranges as string[])] } : {}), ...(typeof protectData === 'boolean' ? { protectData } : {}), ...(domain ? { domain, hostedZone } : {}), ...(projectNumber ? { projectNumber } : {}),
      updatedAt: new Date().toISOString(),
    },
  };
}

export const readEnvironment = (stateDir: string, product: string) => readChecked<EnvironmentRecord>(environmentPath(stateDir, product), product);
export const writeEnvironment = (stateDir: string, r: EnvironmentRecord) => writeJson(environmentPath(stateDir, r.product), r);
/**
 * A new record for a product keeps the addresses, the data protection and the domain recorded earlier when it does not name them.
 * An environment that exists keeps its data protection: it is turned off with apply --allow-delete, on purpose.
 */
export async function keepChoices(stateDir: string, record: EnvironmentRecord): Promise<EnvironmentRecord> {
  const before = await readEnvironment(stateDir, record.product);
  if (!before || before.cloud !== record.cloud || before.environment !== record.environment) return record;
  if (before.protectData && record.protectData === false && infraMayExist(await readInfra(stateDir, record.product, record.environment))) {
    throw new Error(`${record.product}/${record.environment} exists with data protection, so it keeps it. To remove the environment, turn the protection off with: thanos apply --product ${record.product} --allow-delete`);
  }
  const changedAt = before.credentialRef !== record.credentialRef || before.account !== record.account || before.region !== record.region ? record.updatedAt : before.credentialChangedAt;
  return {
    ...record,
    ...(changedAt ? { credentialChangedAt: changedAt } : {}),
    ...(!record.allowedFrom && before.allowedFrom ? { allowedFrom: before.allowedFrom } : {}),
    ...(record.protectData === undefined && before.protectData !== undefined ? { protectData: before.protectData } : {}),
    ...(!record.domain && before.domain ? { domain: before.domain, hostedZone: before.hostedZone } : {}),
    ...(!record.projectNumber && before.projectNumber && before.account === record.account ? { projectNumber: before.projectNumber } : {}),
  };
}

export const readInfra = (stateDir: string, product: string, environment: string) => readChecked<InfraRecord>(infraPath(stateDir, product, environment), product, environment);
export async function writeInfra(stateDir: string, r: InfraRecord): Promise<void> {
  await writeJson(infraPath(stateDir, r.product, r.environment), r);
  await sinkOf(stateDir)?.infra(r);
}
/**
 * Why a product's environment may not become this one, or undefined. What Thanos created, or may have created before he failed,
 * would be left behind with nobody to remove it. The credential may change: another one may be what a destroy needs.
 */
export async function moveProblem(stateDir: string, to: EnvironmentRecord): Promise<string | undefined> {
  const from = await readEnvironment(stateDir, to.product);
  if (!from || (from.cloud === to.cloud && from.account === to.account && from.region === to.region && from.environment === to.environment)) return undefined;
  const infra = await readInfra(stateDir, from.product, from.environment);
  if (!infra) return undefined;
  if (!infraMayExist(infra)) { await clearRecords(stateDir, from.product, from.environment); return undefined; }
  const where = `infrastructure for ${from.product} on ${from.cloud} ${from.account} / ${from.region} / environment ${from.environment}`;
  return `${infra.appliedAt ? `Thanos has already created ${where}.` : `Thanos began to create ${where} and did not finish, so some of it may exist.`} ` +
    `He has to destroy it before ${from.product} can move to another cloud, account, region or environment. Ask him to.`;
}
/** Forget an environment that no longer exists: what was created and what was deployed there. */
export async function clearRecords(stateDir: string, product: string, environment: string): Promise<void> {
  assertProductSlug(product);
  if (!isSlug(environment)) throw new Error('environment must be a lowercase slug, for example test');
  await rm(infraPath(stateDir, product, environment), { force: true });
  await rm(deploymentPath(stateDir, product, environment), { force: true });
  await sinkOf(stateDir)?.cleared(product, environment);
}
export const readDeployment = (stateDir: string, product: string, environment: string) => readChecked<DeploymentRecord>(deploymentPath(stateDir, product, environment), product, environment);
export async function writeDeployment(stateDir: string, r: DeploymentRecord): Promise<void> {
  await writeJson(deploymentPath(stateDir, r.product, r.environment), r);
  await sinkOf(stateDir)?.deployment(r);
}

/** Whether anything of the environment may exist in the cloud, going by the record. */
export const infraMayExist = (r: InfraRecord | undefined): boolean => r !== undefined && !r.nothingMade;

/** Whether the environment was created and is not being removed, so a build can be deployed to it. */
export function infraUsable(r: InfraRecord | undefined): r is InfraRecord {
  if (!r || r.status === 'destroying' || r.status === 'destroy-failed') return false;
  return r.status === undefined || r.status === 'ready' || r.appliedAt !== '';
}

/** Cut a name to a length. A cut name ends in a hash of the whole name, so two long names stay different. */
export function shortName(name: string, max: number): string {
  if (name.length <= max) return name;
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
  return name.slice(0, max - 9).replace(/-+$/, '') + '-' + hash;
}

function fullPrefix(product: string, environment: string): string {
  return `bcl-${product}-${environment}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+$/, '');
}

/** Resource name prefix of a new environment: bcl-<product>-<environment>, lowercase letters, digits and hyphens. */
export function resourcePrefix(product: string, environment: string): string {
  return shortName(fullPrefix(product, environment), 40);
}

function newNames(product: string, environment: string): ResourceNames {
  const prefix = resourcePrefix(product, environment);
  return { prefix, runtimeAccount: shortName(prefix, 30), connector: shortName(prefix, 25) };
}

/** Names as given before cut names had a hash. Environments created then keep them. */
export function earlierNames(product: string, environment: string): ResourceNames {
  const prefix = fullPrefix(product, environment).slice(0, 40).replace(/-+$/, '');
  return { prefix, runtimeAccount: prefix.slice(0, 30).replace(/-+$/, ''), connector: prefix.slice(0, 25) };
}

export function namesOf(env: EnvironmentRecord): ResourceNames {
  return env.names ?? newNames(env.product, env.environment);
}

const NAME = /^bcl-[a-z0-9-]{1,36}$/;

/** The environment with the names its infrastructure uses: the recorded ones, or the earlier ones for an older record. */
export async function withNames(stateDir: string, env: EnvironmentRecord): Promise<EnvironmentRecord> {
  if (env.names) return env;
  const infra = await readInfra(stateDir, env.product, env.environment);
  if (!infra) return env;
  const names = infra.names ?? earlierNames(env.product, env.environment);
  for (const n of [names.prefix, names.runtimeAccount, names.connector]) if (!NAME.test(n)) throw new Error(`the infrastructure record of ${env.product}/${env.environment} holds a resource name that Thanos does not give; refusing to use it`);
  return { ...env, names };
}
