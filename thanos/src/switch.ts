// Whether Thanos may create, deploy and set up CI/CD (docs/thanos-environments.md section 3, "Let Thanos create and
// deploy"). The Product Portal writes one file next to each product's environment record: the fleet admin's choice, and
// the product's own deploy setting. Thanos only reads it. No file, or one that cannot be read, means off.

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { run, type Exec } from './exec.ts';
import { assertProductSlug, cicdStateBucket, environmentPath, infraPath, writeJson, type EnvironmentRecord } from './record.ts';
import { sinkOf } from './results.ts';

export interface ThanosSwitch {
  product: string;
  /**
   * The fleet admin's choice. `unanswered`: nobody has made it yet, as on an install from before the question.
   * `unreadable`: the portal could not read its settings.
   */
  thanos: 'on' | 'off' | 'unanswered' | 'unreadable';
  /** The product's own setting, deploy.enabled. */
  deploy: boolean;
}

export class ThanosOff extends Error {}

export const switchPath = (stateDir: string, product: string) => join(stateDir, 'environments', product, 'switch.json');

const WHERE = 'A fleet admin turns it on in the Product Portal: fleet setup, "Let Thanos create and deploy". Reading, planning and destroying still work.';

/** Why Thanos may not create or deploy for the product, or undefined when he may. */
export async function switchProblem(stateDir: string, product: string): Promise<string | undefined> {
  assertProductSlug(product);
  let s: Partial<ThanosSwitch> | null;
  try {
    s = JSON.parse(await readFile(switchPath(stateDir, product), 'utf8')) as Partial<ThanosSwitch> | null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? `it is not recorded that Thanos may create and deploy for ${product}, so he does not. ${WHERE}`
      : `the record of whether Thanos may create and deploy for ${product} cannot be read, so he does not. A fleet admin saves fleet setup again in the Product Portal to write it anew.`;
  }
  if (s?.product !== product || !['on', 'off', 'unanswered', 'unreadable'].includes(String(s.thanos)) || typeof s.deploy !== 'boolean') {
    return `the record of whether Thanos may create and deploy for ${product} is not valid, so he does not. A fleet admin saves fleet setup again in the Product Portal to write it anew.`;
  }
  if (s.thanos === 'unreadable') return `the Product Portal could not read whether Thanos may create and deploy for ${product}, so he does not. A fleet admin saves fleet setup again there once its settings can be read.`;
  if (s.thanos === 'unanswered') return `no fleet admin has said yet whether Thanos may create and deploy, so he does not. ${WHERE}`;
  if (s.thanos === 'off') return `Thanos is not allowed to create and deploy. ${WHERE}`;
  if (!s.deploy) return `deploys are off for ${product} (deploy.enabled), so Thanos creates and deploys nothing for it. The product owner turns them on in the product's settings.`;
  return undefined;
}

/** Called before anything is written or created. The local fake makes nothing in any cloud, so it is always allowed. */
export async function assertMayCreate(stateDir: string, env: Pick<EnvironmentRecord, 'product' | 'cloud'>): Promise<void> {
  if (env.cloud === 'local') return;
  // On a factory the portal is asked again each time: a wait for a turn can be long.
  await sinkOf(stateDir)?.refreshSwitch(env.product);
  const problem = await switchProblem(stateDir, env.product);
  if (problem) throw new ThanosOff(`refused, and nothing was changed: ${problem}`);
}

/** Written by the Product Portal. */
export async function writeSwitch(stateDir: string, s: ThanosSwitch): Promise<void> {
  assertProductSlug(s.product);
  await mkdir(dirname(switchPath(stateDir, s.product)), { recursive: true });
  await writeJson(switchPath(stateDir, s.product), s);
}

/**
 * Copies the switch as it is now to the state bucket, where the CI/CD job reads it. Works when it is off: that stops the
 * job. On a factory nobody has a state directory to upload, so the environment and its infrastructure record go too, also from
 * a CI job (agent-job.ts), which has no portal of its own.
 */
export async function pushSwitch(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<string | undefined> {
  if (env.cloud === 'local') return undefined;
  const root = `${env.cloud === 'aws' ? 's3' : 'gs'}://${cicdStateBucket(env)}/environments/`;
  const files: Array<[string, string]> = [[switchPath(stateDir, env.product), `${env.product}/switch.json`]];
  if (sinkOf(stateDir) || process.env.BCL_FLEET_JOB) {
    files.push([environmentPath(stateDir, env.product), `${env.product}.json`]);
    const infra = infraPath(stateDir, env.product, env.environment);
    if (existsSync(infra)) files.push([infra, `${env.product}/infra/${env.environment}.json`]);
  }
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok && c.via === 'keymaster') return `the setting could not be copied to the state bucket, so the CI/CD job does not have it: ${c.reason}`;
  for (const [file, to] of files) {
    const r = env.cloud === 'aws'
      ? await exec('aws', ['s3', 'cp', file, root + to, '--region', env.region, ...c.args], { env: credentialChildEnv(c) })
      : await exec('gcloud', ['storage', 'cp', file, root + to, '--project', env.account, ...c.args], { env: credentialChildEnv(c) });
    if (r.code !== 0) return `the setting could not be copied to the state bucket, so the CI/CD job does not have it: ${r.stderr.trim().split('\n').pop() ?? ''}`;
  }
  return undefined;
}
