// Environment records, infrastructure records and deployment records (docs/thanos-environments.md sections 2 and 5).
// One state directory holds them. Records hold names and credential references, never secret values.

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assertNoSecrets } from './secrets.ts';
import { credentialRefFitsCloud, credentialRefValid } from './credentials.ts';

export const CLOUDS = ['aws', 'gcp', 'local'] as const;
export type Cloud = (typeof CLOUDS)[number];
export const STACKS = ['database-website'] as const;
export type Stack = (typeof STACKS)[number];

export interface EnvironmentRecord {
  product: string;
  cloud: Cloud;
  account: string;
  region: string;
  environment: string;
  credentialRef: string;
  stack: Stack;
  updatedAt: string;
}

export interface InfraRecord {
  product: string;
  environment: string;
  cloud: Cloud;
  stack: Stack;
  resources: Array<{ kind: string; name: string; id?: string }>;
  appliedAt: string;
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
}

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
    return JSON.parse(await readFile(file, 'utf8')) as T;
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

async function writeJson(file: string, value: unknown): Promise<void> {
  assertNoSecrets(value);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, file);
}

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
      updatedAt: new Date().toISOString(),
    },
  };
}

export const readEnvironment = (stateDir: string, product: string) => readChecked<EnvironmentRecord>(environmentPath(stateDir, product), product);
export const writeEnvironment = (stateDir: string, r: EnvironmentRecord) => writeJson(environmentPath(stateDir, r.product), r);
export const readInfra = (stateDir: string, product: string, environment: string) => readChecked<InfraRecord>(infraPath(stateDir, product, environment), product, environment);
export const writeInfra = (stateDir: string, r: InfraRecord) => writeJson(infraPath(stateDir, r.product, r.environment), r);
export const readDeployment = (stateDir: string, product: string, environment: string) => readChecked<DeploymentRecord>(deploymentPath(stateDir, product, environment), product, environment);
export const writeDeployment = (stateDir: string, r: DeploymentRecord) => writeJson(deploymentPath(stateDir, r.product, r.environment), r);

/** Resource name prefix: bcl-<product>-<environment>, lowercase letters, digits and hyphens. */
export function resourcePrefix(product: string, environment: string): string {
  return `bcl-${product}-${environment}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40).replace(/-+$/, '');
}
