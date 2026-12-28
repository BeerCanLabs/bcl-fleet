// Copy the deployment record from a CI/CD job to the state bucket (docs/thanos-environments.md section 5). Only
// this one file is written, so a job never overwrites other records with older copies.

import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { cicdNames } from './cicd-job.ts';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { run, type Exec, type ExecResult } from './exec.ts';
import { deploymentPath, readDeployment, writeDeployment, type EnvironmentRecord } from './record.ts';
import { sinkOf } from './results.ts';

async function copy(stateDir: string, env: EnvironmentRecord, up: boolean, exec: Exec): Promise<ExecResult> {
  const file = deploymentPath(stateDir, env.product, env.environment);
  await mkdir(dirname(file), { recursive: true });
  const object = `${env.cloud === 'aws' ? 's3' : 'gs'}://${cicdNames(env).stateBucket}/environments/${env.product}/deployments/${env.environment}.json`;
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const paths = up ? [file, object] : [object, file];
  return env.cloud === 'aws'
    ? exec('aws', ['s3', 'cp', ...paths, '--region', env.region, ...c.args], { env: credentialChildEnv(c) })
    : exec('gcloud', ['storage', 'cp', ...paths, '--project', env.account, ...c.args], { env: credentialChildEnv(c) });
}

/** Bring the record a CI/CD job wrote to this machine, where Tessa reads it. */
export async function fetchDeployment(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<void> {
  if (env.cloud === 'local') return;
  const had = sinkOf(stateDir) ? await readDeployment(stateDir, env.product, env.environment) : undefined;
  const r = await copy(stateDir, env, false, exec);
  if (r.code !== 0) throw new Error('the deployment record could not be read from the state bucket: ' + (r.stderr.trim().split('\n').pop() ?? ''));
  if (!sinkOf(stateDir)) return;
  // On a factory the portal may hold a later deploy that Thanos made himself; the later one is kept.
  const got = await readDeployment(stateDir, env.product, env.environment);
  const latest = had && got && Date.parse(had.deployedAt) > Date.parse(got.deployedAt) ? had : got;
  if (latest) await writeDeployment(stateDir, latest);
}

export async function publishDeployment(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<void> {
  if (env.cloud === 'local') return;
  const r = await copy(stateDir, env, true, exec);
  if (r.code !== 0) throw new Error('the deployment record could not be written to the state bucket: ' + (r.stderr.trim().split('\n').pop() ?? ''));
}
