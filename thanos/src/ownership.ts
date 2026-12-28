// Whose cloud resources are these? Names can meet (shop + eu-test and shop-eu + test), so before Thanos updates or
// destroys anything he checks the owner written on it (docs/thanos-environments.md section 2).

import type { EnvironmentRecord } from './record.ts';
import type { Exec } from './exec.ts';

export interface Owner { product: string; environment: string }

/** Throws unless the owner is this product environment. */
export function assertOwner(what: string, owner: Owner | undefined, env: EnvironmentRecord): void {
  if (!owner) throw new Error(`${what} exists but was not created by Thanos; refusing to change it`);
  if (owner.product !== env.product || owner.environment !== env.environment) throw new Error(`${what} belongs to ${owner.product}/${owner.environment}, not ${env.product}/${env.environment}; refusing to change it`);
}

const lastLine = (s: string) => (s.trim().split('\n').pop() ?? '').slice(0, 300);

export interface StackInfo {
  status: string;
  statusReason?: string;
  owner?: Owner;
  /** The domain and hosted zone its load balancer was made with, as the stack itself says; not there without one. */
  https?: { domain: string; hostedZone: string };
}

export type Cli = (args: string[], opts?: { timeoutMs?: number; graceMs?: number }) => ReturnType<Exec>;

/** The CloudFormation stack with this name, or undefined when there is none. An unreadable answer is an error, never "none". */
export async function readStack(aws: Cli, name: string): Promise<StackInfo | undefined> {
  const r = await aws(['cloudformation', 'describe-stacks', '--stack-name', name, '--output', 'json']);
  if (r.code !== 0) {
    if (/does not exist/.test(r.stderr)) return undefined;
    throw new Error(`the owner of stack ${name} could not be checked: ${lastLine(r.stderr)}`);
  }
  let s: { StackStatus?: string; StackStatusReason?: string; Description?: string; Outputs?: Array<{ OutputKey?: string; OutputValue?: string }>; Tags?: Array<{ Key: string; Value: string }> } | undefined;
  try { s = (JSON.parse(r.stdout) as { Stacks?: Array<typeof s> }).Stacks?.[0]; } catch { /* reported below */ }
  if (!s?.StackStatus) throw new Error(`the owner of stack ${name} could not be checked: AWS did not describe it`);
  // The tag is set since stacks are tagged; the description is Thanos's own text and is on every stack he made.
  const tag = /^([^/]+)\/([^/]+)$/.exec(s.Tags?.find((t) => t.Key === 'bcl:owner')?.Value ?? '');
  const text = /^BCL Fleet product (\S+), environment ([^\s:]+):/.exec(s.Description ?? '');
  const m = tag ?? text;
  const out = (key: string) => s!.Outputs?.find((o) => o.OutputKey === key)?.OutputValue;
  const [domain, hostedZone] = [out('Domain'), out('HostedZone')];
  return { status: s.StackStatus, statusReason: s.StackStatusReason, ...(domain && hostedZone ? { https: { domain, hostedZone } } : {}), ...(m ? { owner: { product: m[1]!, environment: m[2]! } } : {}) };
}

function labelOwner(labels: Record<string, string> | undefined): Owner | undefined {
  return labels?.bcl_product && labels.bcl_environment ? { product: labels.bcl_product, environment: labels.bcl_environment } : undefined;
}

/** A bucket of this project. Buckets of other projects are not listed, so one with the same name elsewhere is never used. */
export async function readBucket(gcloud: Cli, name: string): Promise<{ owner?: Owner } | undefined> {
  const r = await gcloud(['storage', 'buckets', 'list', '--filter=name=' + name, '--format=json(name,labels)']);
  if (r.code !== 0) throw new Error(`the bucket ${name} could not be checked: ${lastLine(r.stderr)}`);
  let list: Array<{ name?: string; labels?: Record<string, string> }> = [];
  try { list = JSON.parse(r.stdout || '[]') as typeof list; } catch { /* no buckets */ }
  const b = Array.isArray(list) ? list.find((x) => x.name === name) : undefined;
  return b ? { owner: labelOwner(b.labels) } : undefined;
}

export async function readRunService(gcloud: Cli, name: string, region: string): Promise<{ owner?: Owner } | undefined> {
  const r = await gcloud(['run', 'services', 'describe', name, '--region', region, '--format=json(metadata.labels)']);
  if (r.code !== 0) {
    if (/cannot find service|not found|NOT_FOUND|could not be found|has not been used|is disabled/i.test(r.stderr)) return undefined;
    throw new Error(`the owner of Cloud Run service ${name} could not be checked: ${lastLine(r.stderr)}`);
  }
  let labels: Record<string, string> | undefined;
  try { labels = (JSON.parse(r.stdout) as { metadata?: { labels?: Record<string, string> } }).metadata?.labels; } catch { /* unlabelled */ }
  return { owner: labelOwner(labels) };
}
