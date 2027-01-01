// Thanos provisioning: check credentials, plan (dry run), apply and destroy a product environment
// on AWS, GCP or the local cloud fake (docs/thanos-environments.md sections 1 to 3).

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCredentialAsync, credentialChildEnv, type ResolvedCredential } from './credentials.ts';
import { run, runUnscrubbedStdout, type Exec, type ExecResult } from './exec.ts';
import { localApply, localAssertOwner, localDestroy, localPlan, LOCAL_RESOURCES } from './local.ts';
import { assertOwner, readBucket, readRunService, readStack, type Cli, type Owner } from './ownership.ts';
import { awsHttps, clearRecords, earlierNames, inboundProblem, namesOf, readEnvironment, readInfra, withNames, writeInfra, type EnvironmentRecord, type InfraRecord, type InfraStatus, type ResourceNames } from './record.ts';
import { roleLimit } from './role-limit.ts';
import { scrub } from './secrets.ts';
import { assertMayCreate } from './switch.ts';
import { awsPlannedResources, awsTemplate } from '../templates/aws.ts';
import { connectorRange, gcpBackend, gcpPlannedResources, gcpTerraform } from '../templates/gcp.ts';

export interface CredentialCheck {
  status: 'reachable' | 'not-reachable' | 'not-checked';
  detail: string;
  /** A Keymaster credential that the factory did not deliver to this process, so nothing was tried with it. */
  undelivered?: true;
  /** Identity the cloud reports, for example an AWS role ARN or a gcloud account. Never a secret. */
  identity?: string;
}

export interface PlanResult {
  product: string;
  environment: string;
  cloud: string;
  mode: 'dry-run';
  /** How the plan was produced. */
  method: string;
  credential: CredentialCheck;
  changes: Array<{ action: string; kind: string; name: string; purpose?: string }>;
  templateFile?: string;
  notes: string[];
  /** True when the cloud rejected the template or the plan could not be produced. */
  failed?: boolean;
}

function childEnv(c: ResolvedCredential): NodeJS.ProcessEnv {
  return credentialChildEnv(c);
}

/**
 * Terraform's Google provider does not use the gcloud user login. When Application Default Credentials are
 * missing, borrow a short-lived access token from gcloud for the child process only. Never printed.
 */
async function gcpTerraformEnv(env: EnvironmentRecord, base: NodeJS.ProcessEnv, exec: Exec): Promise<NodeJS.ProcessEnv> {
  const out: NodeJS.ProcessEnv = { ...base };
  if (out.GOOGLE_APPLICATION_CREDENTIALS || out.GOOGLE_OAUTH_ACCESS_TOKEN) return out;
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  const t = await (exec === run ? runUnscrubbedStdout : exec)('gcloud', ['auth', 'print-access-token', ...c.args], { env: credentialChildEnv(c), timeoutMs: 30_000 });
  if (t.code === 0 && t.stdout.trim()) out.GOOGLE_OAUTH_ACCESS_TOKEN = t.stdout.trim();
  return out;
}

function workDir(stateDir: string, env: EnvironmentRecord): string {
  return join(stateDir, 'work', `${env.product}-${env.environment}`);
}

/** GCP: the bucket that holds Terraform state. Not the fleet state bucket, which CI/CD jobs can read. */
function stateBucket(env: EnvironmentRecord): string { return namesOf(env).prefix + '-tfstate'; }

export async function checkCredential(env: EnvironmentRecord, exec: Exec = run): Promise<CredentialCheck> {
  if (env.cloud === 'local') return { status: 'reachable', detail: 'local cloud fake on this machine; no credential needed', identity: 'local' };
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok) return { status: 'not-reachable', detail: c.reason ?? 'credential reference could not be resolved', ...(c.delivered === false ? { undelivered: true as const } : {}) };
  if (env.cloud === 'aws') {
    const r = await exec('aws', ['sts', 'get-caller-identity', '--output', 'json', '--region', env.region, ...c.args], { env: childEnv(c), timeoutMs: 30_000 });
    if (r.missing) return { status: 'not-checked', detail: 'the AWS CLI is not installed where Thanos runs' };
    if (r.code !== 0) return { status: 'not-reachable', detail: `AWS refused ${c.describe}: ${firstLine(r.stderr)}` };
    let id: { Arn?: string; Account?: string } = {};
    try { id = JSON.parse(r.stdout); } catch { /* ignore */ }
    if (id.Account && id.Account !== env.account) return { status: 'not-reachable', detail: `${c.describe} signs in to AWS account ${id.Account}, not the environment's account ${env.account}`, identity: id.Arn };
    return { status: 'reachable', detail: `AWS accepts ${c.describe}`, identity: id.Arn };
  }
  if (c.via === 'keymaster' || (c.via === 'default' && process.env.CLOUDSDK_AUTH_ACCESS_TOKEN)) {
    // gcloud lists no account when it uses an access token from the environment, so ask the project directly.
    const p = await exec('gcloud', ['projects', 'describe', env.account, '--format=value(projectId)'], { env: childEnv(c), timeoutMs: 30_000 });
    if (p.missing) return { status: 'not-checked', detail: 'the gcloud CLI is not installed where Thanos runs' };
    if (p.code !== 0) return { status: 'not-reachable', detail: `GCP refused ${c.describe} for project ${env.account}: ${firstLine(p.stderr)}` };
    return { status: 'reachable', detail: `GCP accepts ${c.describe} for project ${env.account}` };
  }
  const r = await exec('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)', ...c.args], { env: childEnv(c), timeoutMs: 30_000 });
  if (r.missing) return { status: 'not-checked', detail: 'the gcloud CLI is not installed where Thanos runs' };
  const account = r.stdout.trim().split('\n')[0] ?? '';
  if (r.code !== 0 || !account) return { status: 'not-reachable', detail: `no active GCP credential for ${c.describe}${r.stderr ? ': ' + firstLine(r.stderr) : ''}` };
  const p = await exec('gcloud', ['projects', 'describe', env.account, '--format=value(projectId)', ...c.args], { env: childEnv(c), timeoutMs: 30_000 });
  if (p.code !== 0) return { status: 'not-reachable', detail: `GCP account ${account} cannot read project ${env.account}: ${firstLine(p.stderr)}`, identity: account };
  return { status: 'reachable', detail: `GCP accepts ${c.describe} for project ${env.account}`, identity: account };
}

function firstLine(s: string): string {
  const lines = s.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.findIndex((l) => /^Error:/.test(l));
  return (err >= 0 ? lines.slice(err, err + 2).join(' ') : lines.slice(-1)[0] ?? '').slice(0, 300);
}

export async function writeTemplates(stateDir: string, env: EnvironmentRecord, opts: { deletable?: boolean; newBalancer?: boolean; roleLimit?: string } = {}): Promise<string | undefined> {
  const dir = workDir(stateDir, env);
  await mkdir(dir, { recursive: true });
  if (env.cloud === 'aws') {
    const f = join(dir, 'template.json');
    await writeFile(f, JSON.stringify(awsTemplate(env, opts), null, 2));
    return f;
  }
  if (env.cloud === 'gcp') {
    const f = join(dir, 'main.tf');
    await writeFile(f, gcpTerraform(env, opts));
    return f;
  }
  return undefined;
}

/** GCP: the environment with its names, after checking that whatever has those names is this product environment's. */
async function gcpOwned(stateDir: string, env: EnvironmentRecord, gcloud: Cli): Promise<EnvironmentRecord> {
  const look = async (n: ResourceNames) => await readBucket(gcloud, n.prefix + '-tfstate') ?? await readRunService(gcloud, n.prefix, env.region);
  const named = await findNames(stateDir, env, look);
  const p = namesOf(named).prefix;
  const bucket = await readBucket(gcloud, stateBucket(named));
  if (bucket?.owner) assertOwner('bucket ' + stateBucket(named), bucket.owner, env);
  const service = await readRunService(gcloud, p, env.region);
  if (service) assertOwner('Cloud Run service ' + p, service.owner, env);
  // Without its state Terraform would report success and leave everything running.
  if (service && !bucket && !(await localState(stateDir, named))) throw new Error(`${env.product}/${env.environment} exists, but its Terraform state is neither in ${stateBucket(named)} nor on this machine; run this once on the machine that created it, which moves the state to the bucket`);
  return withConnectorRange(await withPeering(named, gcloud), gcloud);
}

/** The connector keeps the range it has; a new one gets a range that no other product's connector has. What cannot be listed changes nothing. */
async function withConnectorRange(env: EnvironmentRecord, gcloud: Cli): Promise<EnvironmentRecord> {
  if (env.mainConnector) return env;
  const r = await gcloud(['compute', 'networks', 'vpc-access', 'connectors', 'list', '--region', env.region, '--format=json']);
  let found: Array<{ name?: string; ipCidrRange?: string; state?: string }> = [];
  try { found = JSON.parse(r.stdout) as typeof found; } catch { /* there is none, or the service is still off */ }
  if (r.code !== 0 || !Array.isArray(found)) return env;
  const own = (x: { name?: string }) => x.name?.split('/').pop() === namesOf(env).connector;
  const kept = found.find((x) => own(x) && x.ipCidrRange && x.state !== 'ERROR')?.ipCidrRange;
  const range = kept ?? connectorRange(env, new Set(found.filter((x) => !own(x)).flatMap((x) => x.ipCidrRange ?? [])));
  return range === connectorRange(env) ? env : { ...env, connectorRange: range };
}

/**
 * A network has one private connection for databases. The first environment in a project used to make it for itself, and Google refuses
 * a second one. So when there is one that is not this environment's own, it is used as it is and nothing of it is changed.
 */
async function withPeering(env: EnvironmentRecord, gcloud: Cli): Promise<EnvironmentRecord> {
  if (env.mainConnector) return env;
  const r = await gcloud(['services', 'vpc-peerings', 'list', '--network', 'default', '--service', 'servicenetworking.googleapis.com', '--format=json']);
  // In a new project the service is off until Terraform turns it on, and then there is none.
  if (r.code !== 0 && !/SERVICE_DISABLED|has not been used|not enabled|not.?found/i.test(r.stderr)) throw new Error(`could not look for a private database connection in ${env.account}: ${firstLine(r.stderr)}`);
  let found: Array<{ reservedPeeringRanges?: string[] }> = [];
  try { found = JSON.parse(r.stdout) as typeof found; } catch { /* there is none */ }
  const ranges = r.code === 0 && Array.isArray(found) ? found.flatMap((x) => x.reservedPeeringRanges ?? []) : [];
  return ranges.length && !ranges.includes(namesOf(env).prefix + '-psa') ? { ...env, sharedPeering: true } : env;
}

/** The Terraform state an earlier version kept in the work directory, or undefined when there is none. */
async function localState(stateDir: string, env: EnvironmentRecord): Promise<string | undefined> {
  const file = join(workDir(stateDir, env), 'terraform.tfstate');
  try { return (JSON.parse(await readFile(file, 'utf8')) as { resources?: unknown[] }).resources?.length ? file : undefined; } catch { return undefined; }
}

/** Create the state bucket when needed, move state kept on this machine into it once, and initialise Terraform. */
async function terraformReady(stateDir: string, env: EnvironmentRecord, c: ResolvedCredential, gcloud: Cli, exec: Exec, opts: { deletable?: boolean } = {}): Promise<(args: string[], timeoutMs: number) => Promise<ExecResult>> {
  const bucket = stateBucket(env);
  const must = async (args: string[]) => { const r = await gcloud(args); if (r.code !== 0) throw new Error(`the Terraform state bucket ${bucket} could not be set up: ${firstLine(r.stderr)}`); };
  const existing = await readBucket(gcloud, bucket);
  if (!existing) await must(['storage', 'buckets', 'create', 'gs://' + bucket, '--location', env.region, '--uniform-bucket-level-access', '--public-access-prevention']);
  if (!existing?.owner) await must(['storage', 'buckets', 'update', 'gs://' + bucket, '--versioning', `--update-labels=bcl_product=${env.product},bcl_environment=${env.environment},bcl_managed_by=thanos`]);
  const dir = workDir(stateDir, env);
  await writeTemplates(stateDir, env, opts);
  await writeFile(join(dir, 'backend.tf'), gcpBackend(bucket));
  const local = await localState(stateDir, env);
  if (local && (await gcloud(['storage', 'ls', `gs://${bucket}/terraform/default.tfstate`])).code === 0) throw new Error(`Terraform state for ${env.product}/${env.environment} is both on this machine and in ${bucket}; check which one is right and move ${local} away`);
  const tfEnv: NodeJS.ProcessEnv = await gcpTerraformEnv(env, { ...childEnv(c), TF_IN_AUTOMATION: '1' }, exec);
  const tf = (args: string[], timeoutMs: number) => exec('terraform', [`-chdir=${dir}`, ...args], { env: tfEnv, timeoutMs, graceMs: TERRAFORM_GRACE_MS });
  const init = await tf(['init', '-input=false', '-no-color', ...(local ? ['-migrate-state', '-force-copy'] : ['-reconfigure'])], 300_000);
  if (init.code !== 0) throw new Error(`terraform init failed: ${firstLine(init.stderr)}`);
  if (local) await rename(local, local + '.moved').catch(() => undefined);
  return tf;
}

function terraformError(what: string, r: ExecResult): Error {
  return new Error(r.timedOut
    ? `terraform ${what} reached its time limit and was asked to stop; what it had done is in its state, so run ${what} again to continue`
    : `terraform ${what} failed: ${firstLine(r.stderr || r.stdout)}`);
}

/** Why HTTPS could not be made in the recorded hosted zone: without this a certificate waits for days for an answer that never comes. */
async function zoneProblem(env: EnvironmentRecord, aws: Cli): Promise<string | undefined> {
  if (!awsHttps(env)) return undefined;
  const r = await aws(['route53', 'get-hosted-zone', '--id', env.hostedZone!, '--output', 'json']);
  let z: { Name?: string; Config?: { PrivateZone?: boolean } } | undefined;
  try { z = (JSON.parse(r.stdout) as { HostedZone?: typeof z }).HostedZone; } catch { /* reported below */ }
  if (r.code !== 0 || !z?.Name) return `the hosted zone ${env.hostedZone} could not be read: ${firstLine(r.stderr) || 'AWS did not describe it'}`;
  const name = z.Name.replace(/\.$/, '');
  if (env.domain !== name && !env.domain!.endsWith('.' + name)) return `the hosted zone ${env.hostedZone} is for ${name}, which does not hold ${env.domain}`;
  if (z.Config?.PrivateZone) return `the hosted zone ${env.hostedZone} is private, so AWS cannot check that ${env.domain} is yours and gives no certificate`;
  return undefined;
}

export async function plan(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<PlanResult> {
  const p = await planned(stateDir, env, exec);
  const closed = inboundProblem(env);
  return closed ? { ...p, failed: true, notes: [...p.notes, `apply would refuse: ${closed}`] } : p;
}

async function planned(stateDir: string, env: EnvironmentRecord, exec: Exec): Promise<PlanResult> {
  env = await withNames(stateDir, env);
  const credential = await checkCredential(env, exec);
  const base = { product: env.product, environment: env.environment, cloud: env.cloud, mode: 'dry-run' as const, credential };
  if (env.cloud === 'local') {
    const changes = (await localPlan(stateDir, env)).map((r) => ({ action: r.action, kind: r.kind, name: r.name, purpose: r.purpose }));
    return { ...base, method: 'local cloud fake: compare the infrastructure record with what exists', changes, notes: [] };
  }
  const templateFile = await writeTemplates(stateDir, env);
  const notes: string[] = [];
  if (env.cloud === 'aws') {
    const planned = awsPlannedResources(env).map((r) => ({ action: 'create', ...r }));
    if (credential.status !== 'reachable') {
      notes.push('The generated template was checked locally only; AWS was not asked, because the credential is not reachable.');
      const t = JSON.parse(await readFile(templateFile!, 'utf8')) as { Resources?: Record<string, unknown> };
      if (!t.Resources || !Object.keys(t.Resources).length) notes.push('template has no resources');
      return { ...base, method: 'generated CloudFormation template, validated locally', changes: planned, templateFile, notes };
    }
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    const zone = await zoneProblem(env, awsCli(env, c, exec));
    const applied = await readInfra(stateDir, env.product, env.environment);
    if (applied && awsHttps(env) && applied.domain !== env.domain) notes.push(`this puts a load balancer with HTTPS for ${env.domain} in front of the app; the app shows a placeholder page after the apply until the next deploy`);
    const v = await exec('aws', ['cloudformation', 'validate-template', '--template-body', `file://${templateFile}`, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv(c) });
    let failed = false;
    if (zone) { failed = true; notes.push(`apply would refuse: ${zone}`); }
    if (v.code !== 0) { failed = true; notes.push(`CloudFormation rejected the template: ${firstLine(v.stderr)}`); }
    const stack = namesOf(env).prefix;
    const d = await exec('aws', ['cloudformation', 'describe-stacks', '--stack-name', stack, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv(c) });
    if (d.code === 0) {
      const r = await exec('aws', ['cloudformation', 'describe-stack-resources', '--stack-name', stack, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv(c) });
      const have = new Set<string>();
      try { for (const x of (JSON.parse(r.stdout) as { StackResources: Array<{ LogicalResourceId: string }> }).StackResources) have.add(x.LogicalResourceId); } catch { /* ignore */ }
      const changes = awsPlannedResources(env).map((x) => ({ action: have.has(x.name) ? 'no change' : 'create', ...x }));
      return { ...base, method: `CloudFormation validate-template and describe-stacks for existing stack ${stack} (nothing created)`, changes, templateFile, notes, failed };
    }
    return { ...base, method: `CloudFormation validate-template; stack ${stack} does not exist, so every resource would be created`, changes: planned, templateFile, notes, failed };
  }
  // gcp
  if (credential.status === 'reachable') {
    const c = await resolveCredentialAsync('gcp', env.credentialRef);
    // A plan creates nothing, so it goes on; apply stops there.
    try { env = await withPeering(env, gcloudCli(env, c, exec)); } catch (e) { notes.push(`${(e as Error).message}. The plan below assumes that there is none.`); }
    env = await withConnectorRange(env, gcloudCli(env, c, exec));
    if (env.sharedPeering || env.connectorRange) await writeTemplates(stateDir, env);
  }
  const planned = gcpPlannedResources(env).map((r) => ({ action: 'create', ...r }));
  const dir = workDir(stateDir, env);
  // Built as in apply: the resolved credential, and for a keymaster: reference none of the machine's Google
  // credentials, whether or not the credential is reachable (docs/thanos-environments.md, review of PR #176).
  const planCred = await resolveCredentialAsync('gcp', env.credentialRef);
  let tfEnv: NodeJS.ProcessEnv = { ...credentialChildEnv(planCred), TF_IN_AUTOMATION: '1' };
  // A plan reads the shared state when there is some. It creates nothing, so without a state bucket it uses none.
  let shared = false;
  if (credential.status === 'reachable') {
    tfEnv = await gcpTerraformEnv(env, tfEnv, exec);
    try { shared = Boolean(await readBucket(gcloudCli(env, planCred, exec), stateBucket(env))); } catch (e) {
      notes.push(`${(e as Error).message}. The plan below assumes that nothing exists yet.`);
    }
  }
  if (shared) await writeFile(join(dir, 'backend.tf'), gcpBackend(stateBucket(env)));
  else await rm(join(dir, 'backend.tf'), { force: true });
  const init = await exec('terraform', [`-chdir=${dir}`, 'init', '-input=false', '-no-color', '-reconfigure'], { env: tfEnv, timeoutMs: 300_000 });
  if (init.missing) return { ...base, method: 'generated Terraform, not validated (terraform is not installed)', changes: planned, templateFile, notes };
  if (init.code !== 0) { notes.push(`terraform init failed: ${firstLine(init.stderr)}`); return { ...base, method: 'generated Terraform', changes: planned, templateFile, notes, failed: true }; }
  const val = await exec('terraform', [`-chdir=${dir}`, 'validate', '-no-color'], { env: tfEnv });
  const invalid = val.code !== 0;
  if (invalid) notes.push(`terraform validate failed: ${firstLine(val.stderr || val.stdout)}`);
  if (credential.status !== 'reachable') {
    notes.push('The generated Terraform was validated locally only; GCP was not asked for a plan, because the credential is not reachable.');
    return { ...base, method: 'generated Terraform, validated locally', changes: planned, templateFile, notes, failed: invalid };
  }
  const p = await exec('terraform', [`-chdir=${dir}`, 'plan', '-input=false', '-no-color', LOCK, '-out=thanos.tfplan'], { env: tfEnv, timeoutMs: 600_000, graceMs: TERRAFORM_GRACE_MS });
  if (p.code !== 0) { notes.push(`terraform plan failed: ${firstLine(p.stderr || p.stdout)}`); return { ...base, method: 'generated Terraform, validated locally', changes: planned, templateFile, notes, failed: true }; }
  const changes: PlanResult['changes'] = [];
  for (const line of p.stdout.split('\n')) {
    const m = /^\s*# (\S+) (will be created|will be updated in-place|must be replaced|will be destroyed)/.exec(line);
    if (m) {
      const [kind, name] = m[1]!.split('.');
      changes.push({ action: m[2] === 'will be created' ? 'create' : m[2] === 'will be destroyed' ? 'delete' : m[2] === 'must be replaced' ? 'replace' : 'change', kind: kind!, name: name ?? '' });
    }
  }
  return { ...base, method: 'terraform plan (dry run; nothing created)', changes, templateFile, notes, failed: invalid };
}

export class RealCloudRefused extends Error {}

const AWS_BUSY = /_IN_PROGRESS$/;
/** Time for terraform to finish the calls it has started, save its state and release the lock. */
const TERRAFORM_GRACE_MS = 600_000;
const LOCK = '-lock-timeout=300s';

/**
 * How long a Terraform command may run. In a CI job the access ends after an hour, and a Terraform that loses it can neither save its
 * state nor release its lock. So it is asked to stop in time, and nothing is started that late.
 */
function terraformTime(most: number, least = 15 * 60_000): number {
  const until = Date.parse(process.env.BCL_ACCESS_UNTIL ?? '');
  if (Number.isNaN(until)) return most;
  const left = until - Date.now() - TERRAFORM_GRACE_MS - 60_000;
  if (left < least) throw new Error('nothing was started: too little is left of the hour of access this job has. Start it again');
  return Math.min(most, left);
}

function awsCli(env: EnvironmentRecord, c: ResolvedCredential, exec: Exec): Cli {
  return (args, opts) => exec('aws', [...args, '--region', env.region, ...c.args], { env: childEnv(c), ...opts });
}
function gcloudCli(env: EnvironmentRecord, c: ResolvedCredential, exec: Exec): Cli {
  return (args, opts) => exec('gcloud', [...args, '--project', env.account, ...c.args], { env: childEnv(c), ...opts });
}

/**
 * Names for an environment whose record is not here. A long name used to be cut without a hash; when resources with
 * that earlier name exist and are this product environment's, they are used, so it is never created twice.
 */
async function findNames(stateDir: string, env: EnvironmentRecord, ownerOf: (names: ResourceNames) => Promise<{ owner?: Owner } | undefined>): Promise<EnvironmentRecord> {
  const known = await withNames(stateDir, env);
  const earlier = earlierNames(env.product, env.environment);
  if (known.names || earlier.prefix === namesOf(env).prefix || await ownerOf(namesOf(env))) return known;
  const o = (await ownerOf(earlier))?.owner;
  return o?.product === env.product && o.environment === env.environment ? { ...env, names: earlier } : known;
}

/** Write the record before the work, and keep it with the reason when the work fails. */
async function recorded(stateDir: string, env: EnvironmentRecord, doing: InfraStatus, onFailure: InfraStatus, work: () => Promise<void>, firstTry = false, startedAt = new Date().toISOString()): Promise<void> {
  const before = await readInfra(stateDir, env.product, env.environment);
  const { reason: _old, refused: _refused, nothingMade: _nothing, ...kept } = before ?? { resources: [], appliedAt: '' };
  const base: InfraRecord = { ...kept, product: env.product, environment: env.environment, cloud: env.cloud, stack: env.stack, names: namesOf(env), startedAt, ...(firstTry ? { firstTry } : {}) };
  await writeInfra(stateDir, { ...base, status: doing });
  try { await work(); } catch (e) {
    await writeInfra(stateDir, { ...base, status: onFailure, reason: scrub((e as Error).message).slice(0, 500) });
    throw e;
  }
}

/** The credential could not be used. The record says so, and that nothing exists when nothing was ever begun. What stands stays recorded. */
async function recordRefused(stateDir: string, env: EnvironmentRecord, reason: string, startedAt: string): Promise<void> {
  const before = await readInfra(stateDir, env.product, env.environment);
  // A record of a removal that did not end is not turned into one of an environment that can be used.
  if (before?.status === 'destroying' || before?.status === 'destroy-failed') return;
  await writeInfra(stateDir, {
    ...(before ?? { product: env.product, environment: env.environment, cloud: env.cloud, stack: env.stack, resources: [], appliedAt: '' }),
    status: 'failed', reason: scrub(reason).slice(0, 500), startedAt, refused: true, ...(!before || before.nothingMade ? { nothingMade: true as const } : {}),
  });
}

/**
 * Whether a stack is what a failed first create left. AWS says so itself, except when deleting it failed too: then the
 * record must say that this environment began here. A record that is missing or empty proves nothing.
 */
const neverWorked = (status: string, record: InfraRecord | undefined): boolean =>
  ['ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'CREATE_FAILED'].includes(status) || (status === 'DELETE_FAILED' && record?.firstTry === true);

/** A stack left by a failed first create can only be deleted; it holds nothing that ever worked. */
async function clearFailedCreate(aws: Cli, name: string): Promise<void> {
  const d = await aws(['cloudformation', 'delete-stack', '--stack-name', name]);
  const w = d.code === 0 ? await aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', name], { timeoutMs: 3_900_000 }) : d;
  if (w.code !== 0) throw new Error(`the stack ${name} left by a failed create could not be deleted: ${firstLine(w.stderr)}`);
}

export async function apply(stateDir: string, env: EnvironmentRecord, opts: { allowRealCloud?: boolean; allowDelete?: boolean } = {}, exec: Exec = run): Promise<InfraRecord> {
  if (env.cloud !== 'local' && !opts.allowRealCloud) throw new RealCloudRefused(`refusing to create real ${env.cloud.toUpperCase()} resources without --allow-real-cloud (real databases and hosting cost money while they exist)`);
  // Turning data protection off belongs to a destroy a person asked for, which works while Thanos is off.
  if (!(opts.allowDelete && await readInfra(stateDir, env.product, env.environment))) await assertMayCreate(stateDir, env);
  const closed = inboundProblem(env, { removing: opts.allowDelete });
  if (closed) throw new Error(`cannot apply: ${closed}`);
  if (opts.allowDelete && !env.protectData) throw new Error('--allow-delete is only for an environment with data protection; others can be destroyed as they are');
  const deletable = opts.allowDelete === true;
  const startedAt = new Date().toISOString();
  const finish = async (named: EnvironmentRecord, done: Pick<InfraRecord, 'resources' | 'port' | 'domain'>) => writeInfra(stateDir, {
    product: env.product, environment: env.environment, cloud: env.cloud, stack: env.stack, ...done, appliedAt: new Date().toISOString(), startedAt, status: 'ready', names: namesOf(named), ...(deletable ? { deletable } : {}),
  });
  if (env.cloud === 'local') {
    const named = await withNames(stateDir, env);
    await localAssertOwner(stateDir, env);
    await recorded(stateDir, named, 'applying', 'failed', async () => finish(named, await localApply(stateDir, named)), false, startedAt);
  } else {
    const credential = await checkCredential(env, exec);
    if (credential.status === 'not-reachable') await recordRefused(stateDir, env, credential.detail, startedAt);
    if (credential.status !== 'reachable') throw new Error(`cannot apply: ${credential.detail}`);
    const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
    if (env.cloud === 'aws') {
      const aws = awsCli(env, c, exec);
      const named = await findNames(stateDir, env, (n) => readStack(aws, n.prefix));
      const name = namesOf(named).prefix;
      const stack = await readStack(aws, name);
      if (stack) assertOwner('stack ' + name, stack.owner, env);
      if (stack && AWS_BUSY.test(stack.status) && stack.status !== 'REVIEW_IN_PROGRESS') throw new Error(`stack ${name} is still changing (${stack.status}); run apply again when it has finished`);
      const zone = deletable ? undefined : await zoneProblem(env, aws);
      if (zone) throw new Error(`cannot apply: ${zone}`);
      const before = await readInfra(stateDir, env.product, env.environment);
      // What is about to be removed stays as it is, whatever is recorded here or was left out: a load balancer that is still
      // protected cannot be deleted by leaving it out.
      const wanted: EnvironmentRecord = deletable ? { ...named, domain: stack?.https?.domain, hostedZone: stack?.https?.hostedZone } : named;
      const https = awsHttps(wanted);
      // AWS cannot clean up after a failed create what is already protected from deletion, so that comes in a second step.
      const making = !stack || stack.status === 'REVIEW_IN_PROGRESS' || neverWorked(stack.status, before);
      const first = deletable || !env.protectData ? undefined : making ? { deletable: true } : https && !stack?.https ? { newBalancer: true } : undefined;
      const limit = await roleLimit(env.account, aws);
      const deployStack = async (opts: { deletable?: boolean; newBalancer?: boolean }) => {
        const templateFile = await writeTemplates(stateDir, wanted, { ...opts, roleLimit: limit });
        const r = await aws(['cloudformation', 'deploy', '--stack-name', name, '--template-file', templateFile!, '--capabilities', 'CAPABILITY_IAM', '--no-fail-on-empty-changeset', '--tags', `bcl:owner=${env.product}/${env.environment}`], { timeoutMs: 3_600_000 });
        if (r.code !== 0) throw new Error(r.timedOut ? `CloudFormation is still working on stack ${name} after an hour; run apply again when it has finished` : `CloudFormation deploy failed: ${firstLine(r.stderr || r.stdout)}`);
      };
      await recorded(stateDir, named, 'applying', 'failed', async () => {
        if (stack && making && stack.status !== 'REVIEW_IN_PROGRESS') await clearFailedCreate(aws, name);
        if (first) await deployStack(first);
        await deployStack({ deletable });
        const d = await aws(['cloudformation', 'describe-stack-resources', '--stack-name', name, '--output', 'json']);
        let resources: InfraRecord['resources'] = [];
        try { resources = (JSON.parse(d.stdout) as { StackResources: Array<{ ResourceType: string; LogicalResourceId: string; PhysicalResourceId: string }> }).StackResources.map((x) => ({ kind: x.ResourceType, name: x.LogicalResourceId, id: x.PhysicalResourceId })); } catch { /* the stack exists; its list could not be read */ }
        await finish(named, { resources, ...(https ? { domain: wanted.domain } : {}) });
      }, making && !before?.appliedAt, startedAt);
    } else {
      const gcloud = gcloudCli(env, c, exec);
      const named = await gcpOwned(stateDir, env, gcloud);
      const time = terraformTime(2_400_000);
      await recorded(stateDir, named, 'applying', 'failed', async () => {
        const tf = await terraformReady(stateDir, named, c, gcloud, exec, { deletable });
        const a = await tf(['apply', '-input=false', '-auto-approve', '-no-color', LOCK], terraformTime(time, 0));
        if (a.code !== 0) throw terraformError('apply', a);
        await finish(named, { resources: gcpPlannedResources(named).map((x) => ({ kind: x.kind, name: x.name })) });
      }, false, startedAt);
    }
  }
  return (await readInfra(stateDir, env.product, env.environment))!;
}

/** Remove the environment and wait until it is gone. Only then is its record cleared. */
export async function destroy(stateDir: string, env: EnvironmentRecord, opts: { allowRealCloud?: boolean } = {}, exec: Exec = run): Promise<void> {
  if (env.cloud !== 'local' && !opts.allowRealCloud) throw new RealCloudRefused(`refusing to destroy real ${env.cloud.toUpperCase()} resources without --allow-real-cloud`);
  const made = await readInfra(stateDir, env.product, env.environment);
  const assertUnprotected = () => {
    if (!env.protectData || made?.deletable) return;
    throw new Error(`${env.product}/${env.environment} has data protection, so it is protected from deletion. Turn the protection off first with: thanos apply --product ${env.product} --allow-delete --allow-real-cloud. Then run destroy again.` +
      (env.cloud === 'aws' ? ' AWS keeps a final snapshot of the database.' : ' Google Cloud keeps no final snapshot here, so export the database first.'));
  };
  if (env.cloud === 'local') {
    await localAssertOwner(stateDir, env);
    await localDestroy(stateDir, env);
    return clearRecords(stateDir, env.product, env.environment);
  }
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(`cannot destroy: ${c.reason}`);
  if (env.cloud === 'gcp') assertUnprotected();
  if (env.cloud === 'aws') {
    const aws = awsCli(env, c, exec);
    const named = await findNames(stateDir, env, (n) => readStack(aws, n.prefix));
    const name = namesOf(named).prefix;
    const stack = await readStack(aws, name);
    if (stack) assertOwner('stack ' + name, stack.owner, env);
    // What a failed first create left holds nothing to protect.
    if (stack ? !neverWorked(stack.status, made) : !made?.firstTry) assertUnprotected();
    if (stack) {
      await recorded(stateDir, named, 'destroying', 'destroy-failed', async () => {
        // CloudFormation does not delete a bucket that holds files.
        const e = await aws(['s3', 'rm', `s3://${name}-fleet-state`, '--recursive'], { timeoutMs: 900_000 });
        if (e.code !== 0 && !/NoSuchBucket|does not exist/.test(e.stderr)) throw new Error(`the state bucket could not be emptied: ${firstLine(e.stderr)}`);
        const r = await aws(['cloudformation', 'delete-stack', '--stack-name', name]);
        if (r.code !== 0) throw new Error(`CloudFormation delete failed: ${firstLine(r.stderr)}`);
        const w = await aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', name], { timeoutMs: 3_900_000 });
        if (w.code !== 0) {
          const now = await readStack(aws, name);
          if (now) throw new Error(`stack ${name} was not deleted: it is ${now.status}${now.statusReason ? ' (' + now.statusReason + ')' : ''}. Its resources may still cost money; run destroy again`);
        }
      });
    }
  } else {
    const gcloud = gcloudCli(env, c, exec);
    const named = await gcpOwned(stateDir, env, gcloud);
    const time = terraformTime(2_400_000);
    await recorded(stateDir, named, 'destroying', 'destroy-failed', async () => {
      const tf = await terraformReady(stateDir, named, c, gcloud, exec, { deletable: true });
      const d = await tf(['destroy', '-input=false', '-auto-approve', '-no-color', LOCK], terraformTime(time, 0));
      if (d.code !== 0) throw terraformError('destroy', d);
      // The state is empty now. Its older versions describe resources that no longer exist.
      const b = await gcloud(['storage', 'rm', '--recursive', 'gs://' + stateBucket(named)], { timeoutMs: 300_000 });
      if (b.code !== 0) throw new Error(`the infrastructure is deleted, but its Terraform state bucket ${stateBucket(named)} is not: ${firstLine(b.stderr)}`);
    });
  }
  await clearRecords(stateDir, env.product, env.environment);
}

export async function loadEnvironment(stateDir: string, product: string): Promise<EnvironmentRecord> {
  const env = await readEnvironment(stateDir, product);
  if (!env) throw new Error(`no environment is recorded for product ${product}; record one with: thanos env set --product ${product} ...`);
  return withNames(stateDir, env);
}

export { readInfra, LOCAL_RESOURCES };
