// Thanos provisioning: check credentials, plan (dry run), apply and destroy a product environment
// on AWS, GCP or the local cloud fake (docs/thanos-environments.md sections 1 to 3).

import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCredentialAsync, credentialChildEnv, type ResolvedCredential } from './credentials.ts';
import { run, runUnscrubbedStdout, type Exec } from './exec.ts';
import { localApply, localDestroy, localPlan, LOCAL_RESOURCES } from './local.ts';
import { readEnvironment, readInfra, resourcePrefix, writeInfra, type EnvironmentRecord, type InfraRecord } from './record.ts';
import { awsPlannedResources, awsTemplate } from '../templates/aws.ts';
import { gcpPlannedResources, gcpTerraform } from '../templates/gcp.ts';

export interface CredentialCheck {
  status: 'reachable' | 'not-reachable' | 'not-checked';
  detail: string;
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

export async function checkCredential(env: EnvironmentRecord, exec: Exec = run): Promise<CredentialCheck> {
  if (env.cloud === 'local') return { status: 'reachable', detail: 'local cloud fake on this machine; no credential needed', identity: 'local' };
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok) return { status: 'not-reachable', detail: c.reason ?? 'credential reference could not be resolved' };
  if (env.cloud === 'aws') {
    const r = await exec('aws', ['sts', 'get-caller-identity', '--output', 'json', '--region', env.region, ...c.args], { env: childEnv(c), timeoutMs: 30_000 });
    if (r.missing) return { status: 'not-checked', detail: 'the AWS CLI is not installed where Thanos runs' };
    if (r.code !== 0) return { status: 'not-reachable', detail: `AWS refused ${c.describe}: ${firstLine(r.stderr)}` };
    let id: { Arn?: string; Account?: string } = {};
    try { id = JSON.parse(r.stdout); } catch { /* ignore */ }
    if (id.Account && id.Account !== env.account) return { status: 'not-reachable', detail: `${c.describe} signs in to AWS account ${id.Account}, not the environment's account ${env.account}`, identity: id.Arn };
    return { status: 'reachable', detail: `AWS accepts ${c.describe}`, identity: id.Arn };
  }
  if (c.via === 'keymaster') {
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

export async function writeTemplates(stateDir: string, env: EnvironmentRecord): Promise<string | undefined> {
  const dir = workDir(stateDir, env);
  await mkdir(dir, { recursive: true });
  if (env.cloud === 'aws') {
    const f = join(dir, 'template.json');
    await writeFile(f, JSON.stringify(awsTemplate(env), null, 2));
    return f;
  }
  if (env.cloud === 'gcp') {
    const f = join(dir, 'main.tf');
    await writeFile(f, gcpTerraform(env));
    return f;
  }
  return undefined;
}

export async function plan(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<PlanResult> {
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
    const v = await exec('aws', ['cloudformation', 'validate-template', '--template-body', `file://${templateFile}`, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv(c) });
    let failed = false;
    if (v.code !== 0) { failed = true; notes.push(`CloudFormation rejected the template: ${firstLine(v.stderr)}`); }
    const stack = resourcePrefix(env.product, env.environment);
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
  const planned = gcpPlannedResources(env).map((r) => ({ action: 'create', ...r }));
  const dir = workDir(stateDir, env);
  // Built as in apply: the resolved credential, and for a keymaster: reference none of the machine's Google
  // credentials, whether or not the credential is reachable (docs/thanos-environments.md, review of PR #176).
  const planCred = await resolveCredentialAsync('gcp', env.credentialRef);
  let tfEnv: NodeJS.ProcessEnv = { ...credentialChildEnv(planCred), TF_IN_AUTOMATION: '1' };
  if (credential.status === 'reachable') tfEnv = await gcpTerraformEnv(env, tfEnv, exec);
  const init = await exec('terraform', [`-chdir=${dir}`, 'init', '-input=false', '-no-color'], { env: tfEnv, timeoutMs: 300_000 });
  if (init.missing) return { ...base, method: 'generated Terraform, not validated (terraform is not installed)', changes: planned, templateFile, notes };
  if (init.code !== 0) { notes.push(`terraform init failed: ${firstLine(init.stderr)}`); return { ...base, method: 'generated Terraform', changes: planned, templateFile, notes, failed: true }; }
  const val = await exec('terraform', [`-chdir=${dir}`, 'validate', '-no-color'], { env: tfEnv });
  const invalid = val.code !== 0;
  if (invalid) notes.push(`terraform validate failed: ${firstLine(val.stderr || val.stdout)}`);
  if (credential.status !== 'reachable') {
    notes.push('The generated Terraform was validated locally only; GCP was not asked for a plan, because the credential is not reachable.');
    return { ...base, method: 'generated Terraform, validated locally', changes: planned, templateFile, notes, failed: invalid };
  }
  const p = await exec('terraform', [`-chdir=${dir}`, 'plan', '-input=false', '-no-color', '-out=thanos.tfplan'], { env: tfEnv, timeoutMs: 300_000 });
  if (p.code !== 0) { notes.push(`terraform plan failed: ${firstLine(p.stderr || p.stdout)}`); return { ...base, method: 'generated Terraform, validated locally', changes: planned, templateFile, notes, failed: true }; }
  const changes: PlanResult['changes'] = [];
  for (const line of p.stdout.split('\n')) {
    const m = /^\s*# (\S+) (will be created|will be updated in-place|must be replaced|will be destroyed)/.exec(line);
    if (m) {
      const [kind, name] = m[1]!.split('.');
      changes.push({ action: m[2] === 'will be created' ? 'create' : m[2] === 'will be destroyed' ? 'delete' : 'change', kind: kind!, name: name ?? '' });
    }
  }
  return { ...base, method: 'terraform plan (dry run; nothing created)', changes, templateFile, notes, failed: invalid };
}

export class RealCloudRefused extends Error {}

export async function apply(stateDir: string, env: EnvironmentRecord, opts: { allowRealCloud?: boolean } = {}, exec: Exec = run): Promise<InfraRecord> {
  if (env.cloud === 'local') return localApply(stateDir, env);
  if (!opts.allowRealCloud) throw new RealCloudRefused(`refusing to create real ${env.cloud.toUpperCase()} resources without --allow-real-cloud (real databases and hosting cost money while they exist)`);
  const credential = await checkCredential(env, exec);
  if (credential.status !== 'reachable') throw new Error(`cannot apply: ${credential.detail}`);
  const templateFile = await writeTemplates(stateDir, env);
  const name = resourcePrefix(env.product, env.environment);
  let resources: InfraRecord['resources'] = [];
  if (env.cloud === 'aws') {
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    const r = await exec('aws', ['cloudformation', 'deploy', '--stack-name', name, '--template-file', templateFile!, '--capabilities', 'CAPABILITY_IAM', '--region', env.region, '--no-fail-on-empty-changeset', ...c.args], { env: childEnv(c), timeoutMs: 1_800_000 });
    if (r.code !== 0) throw new Error(`CloudFormation deploy failed: ${firstLine(r.stderr || r.stdout)}`);
    const d = await exec('aws', ['cloudformation', 'describe-stack-resources', '--stack-name', name, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv(c) });
    try { resources = (JSON.parse(d.stdout) as { StackResources: Array<{ ResourceType: string; LogicalResourceId: string; PhysicalResourceId: string }> }).StackResources.map((x) => ({ kind: x.ResourceType, name: x.LogicalResourceId, id: x.PhysicalResourceId })); } catch { /* ignore */ }
  } else {
    const dir = workDir(stateDir, env);
    const tfEnv: NodeJS.ProcessEnv = await gcpTerraformEnv(env, { ...credentialChildEnv(await resolveCredentialAsync('gcp', env.credentialRef)), TF_IN_AUTOMATION: '1' }, exec);
    const init = await exec('terraform', [`-chdir=${dir}`, 'init', '-input=false', '-no-color'], { env: tfEnv, timeoutMs: 300_000 });
    if (init.code !== 0) throw new Error(`terraform init failed: ${firstLine(init.stderr)}`);
    const a = await exec('terraform', [`-chdir=${dir}`, 'apply', '-input=false', '-auto-approve', '-no-color'], { env: tfEnv, timeoutMs: 2_400_000 });
    if (a.code !== 0) throw new Error(`terraform apply failed: ${firstLine(a.stderr || a.stdout)}`);
    resources = gcpPlannedResources(env).map((x) => ({ kind: x.kind, name: x.name }));
  }
  const record: InfraRecord = { product: env.product, environment: env.environment, cloud: env.cloud, stack: env.stack, resources, appliedAt: new Date().toISOString() };
  await writeInfra(stateDir, record);
  return record;
}

export async function destroy(stateDir: string, env: EnvironmentRecord, opts: { allowRealCloud?: boolean } = {}, exec: Exec = run): Promise<void> {
  if (env.cloud === 'local') return localDestroy(stateDir, env);
  if (!opts.allowRealCloud) throw new RealCloudRefused(`refusing to destroy real ${env.cloud.toUpperCase()} resources without --allow-real-cloud`);
  const name = resourcePrefix(env.product, env.environment);
  if (env.cloud === 'aws') {
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    if (!c.ok && c.via === 'keymaster') throw new Error(`cannot destroy: ${c.reason}`);
    const r = await exec('aws', ['cloudformation', 'delete-stack', '--stack-name', name, '--region', env.region, ...c.args], { env: childEnv(c) });
    if (r.code !== 0) throw new Error(`CloudFormation delete failed: ${firstLine(r.stderr)}`);
  } else {
    const dir = workDir(stateDir, env);
    const gc = await resolveCredentialAsync('gcp', env.credentialRef);
    if (!gc.ok && gc.via === 'keymaster') throw new Error(`cannot destroy: ${gc.reason}`);
    const tfEnv: NodeJS.ProcessEnv = await gcpTerraformEnv(env, { ...credentialChildEnv(gc), TF_IN_AUTOMATION: '1' }, exec);
    const d = await exec('terraform', [`-chdir=${dir}`, 'destroy', '-input=false', '-auto-approve', '-no-color'], { env: tfEnv, timeoutMs: 2_400_000 });
    if (d.code !== 0) throw new Error(`terraform destroy failed: ${firstLine(d.stderr || d.stdout)}`);
  }
}

export async function loadEnvironment(stateDir: string, product: string): Promise<EnvironmentRecord> {
  const env = await readEnvironment(stateDir, product);
  if (!env) throw new Error(`no environment is recorded for product ${product}; record one with: thanos env set --product ${product} ...`);
  return env;
}

export { readInfra, LOCAL_RESOURCES };
