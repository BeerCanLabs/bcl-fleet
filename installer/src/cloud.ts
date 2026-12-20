// Which cloud the factory runs on, and the secret store behind Keymaster
// (docs/it/install-path.md, "Installing on a factory in GCP or in AWS").
// Reads only: the factory's cloud model providers route, or a local factory installer deployment record.
// Never calls a cloud provider and never reads a secret.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FactoryTransport } from './factory.ts';

export type FactoryCloud = 'aws' | 'gcp';

export interface CloudDetection {
  cloud: FactoryCloud | 'unknown';
  /** How the cloud was found, in words for the report. */
  source: string;
  /** Where Keymaster keeps secret values on this cloud. */
  secretStore: string;
  notes: string[];
}

export function secretStoreFor(cloud: FactoryCloud | 'unknown'): string {
  if (cloud === 'gcp') return 'GCP Secret Manager, behind the factory Keymaster';
  if (cloud === 'aws') return 'AWS Secrets Manager, behind the factory Keymaster';
  return 'the factory secret store (GCP Secret Manager or AWS Secrets Manager), behind the factory Keymaster';
}

const isCloud = (v: unknown): v is FactoryCloud => v === 'aws' || v === 'gcp';

/** GET /api/v1/models/cloud-providers: the provider marked native names the cloud the factory runs on. */
export async function cloudFromFactory(t: FactoryTransport): Promise<{ cloud?: FactoryCloud; note?: string }> {
  let r;
  try { r = await t.request('GET', '/api/v1/models/cloud-providers'); } catch { return { note: 'the factory cloud model providers could not be read' }; }
  if (r.status !== 200) return { note: `the factory cloud model providers could not be read (HTTP ${r.status})` };
  const body = r.body && typeof r.body === 'object' ? r.body as Record<string, unknown> : {};
  const providers = Array.isArray(body.providers) ? body.providers : Array.isArray(r.body) ? r.body as unknown[] : [];
  const native = providers
    .map((p) => (p && typeof p === 'object' ? p as Record<string, unknown> : {}))
    .filter((p) => p.native === true && isCloud(p.cloud));
  if (native.length === 1) return { cloud: native[0]!.cloud as FactoryCloud };
  return { note: 'the factory did not mark one cloud as the cloud it runs on' };
}

export function deploymentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.BCL_FACTORY_DEPLOYMENTS_DIR || join(homedir(), '.config', 'beercanlabs-factory', 'deployments');
}

/** Local factory installer deployment records: the one whose api host name is the factory host. Reads cloud and host names only. */
export function cloudFromDeploymentRecords(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): { cloud?: FactoryCloud; id?: string } {
  const dir = deploymentsDir(env);
  if (!existsSync(dir)) return {};
  const host = new URL(factoryUrl).host.toLowerCase();
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return {}; }
  for (const f of files) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>;
      const net = d.network && typeof d.network === 'object' ? d.network as Record<string, unknown> : {};
      const hosts = [net.api_hostname, net.console_hostname, net.auth_hostname]
        .filter((h): h is string => typeof h === 'string').map((h) => h.toLowerCase());
      if (hosts.includes(host) && isCloud(d.cloud)) {
        return { cloud: d.cloud, id: typeof d.deployment_id === 'string' ? d.deployment_id : f.replace(/\.json$/, '') };
      }
    } catch { /* unreadable record: skip */ }
  }
  return {};
}

export async function detectCloud(opts: {
  transport: FactoryTransport;
  factoryUrl: string;
  given?: FactoryCloud;
  env?: NodeJS.ProcessEnv;
}): Promise<CloudDetection> {
  const notes: string[] = [];
  const fromFactory = await cloudFromFactory(opts.transport);
  if (fromFactory.note) notes.push(fromFactory.note);
  const done = (cloud: FactoryCloud | 'unknown', source: string): CloudDetection =>
    ({ cloud, source, secretStore: secretStoreFor(cloud), notes });

  if (fromFactory.cloud) {
    if (opts.given && opts.given !== fromFactory.cloud) {
      notes.push(`--cloud ${opts.given} was given, but the factory reports ${fromFactory.cloud}; the factory's answer is used`);
    }
    return done(fromFactory.cloud, 'reported by the factory at GET /api/v1/models/cloud-providers');
  }
  if (opts.given) {
    const local = cloudFromDeploymentRecords(opts.factoryUrl, opts.env);
    if (local.cloud && local.cloud !== opts.given) {
      notes.push(`the local factory deployment record ${local.id} says ${local.cloud}, but --cloud ${opts.given} was given; --cloud is used`);
    }
    return done(opts.given, 'given with --cloud');
  }
  const local = cloudFromDeploymentRecords(opts.factoryUrl, opts.env);
  if (local.cloud) {
    if (opts.given && opts.given !== local.cloud) {
      notes.push(`--cloud ${opts.given} was given, but the local factory deployment record ${local.id} says ${local.cloud}; the record is used`);
    }
    return done(local.cloud, `local factory installer deployment record ${local.id}`);
  }
  if (opts.given) return done(opts.given, 'given with --cloud');
  return done('unknown', 'not found');
}

/** The factory Keymaster names of an agent's GitHub App id and private key (agent-factory githubAppSecretNames). */
export function factoryGithubAppSecretNames(agentId: string): { id: string; privateKey: string } {
  const a = `GITHUB_APP_${agentId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return { id: `${a}_ID`, privateKey: `${a}_PRIVATE_KEY` };
}

/**
 * Names in Keymaster that satisfy a fleet definition secret reference for this agent.
 * github-app-<role>-id and github-app-<role>-private-key map to the factory's GITHUB_APP_<AGENT_ID> names.
 */
export function referenceNames(fleetName: string, agentId: string): string[] {
  const names = [fleetName];
  const m = /^github-app-[a-z0-9-]+-(id|private-key)$/.exec(fleetName);
  if (m) {
    const f = factoryGithubAppSecretNames(agentId);
    names.push(m[1] === 'id' ? f.id : f.privateKey);
  }
  return names;
}

export function renderCloud(d: CloudDetection): string {
  const label = d.cloud === 'gcp' ? 'GCP' : d.cloud === 'aws' ? 'AWS' : 'unknown';
  const lines = [`Factory cloud: ${label} (${d.source}).`, `Fleet agent credentials: Keymaster references, stored in ${d.secretStore}; names only, never values.`];
  for (const n of d.notes) lines.push(`  note: ${n}`);
  if (d.cloud === 'gcp') {
    lines.push('  note: Thanos is given the skill aws-deploy, which targets AWS. On GCP, Thanos provisions and deploys with the cloud-neutral thanos/ commands.');
  }
  return `${lines.join('\n')}\n`;
}
