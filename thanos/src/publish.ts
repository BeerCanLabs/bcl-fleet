// Copy the deployment record from a CI/CD job to the state bucket (docs/thanos-environments.md section 5). Only
// this one file is written, so a job never overwrites other records with older copies.

import { cicdNames } from './cicd-job.ts';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { run, type Exec } from './exec.ts';
import { deploymentPath, type EnvironmentRecord } from './record.ts';

export async function publishDeployment(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<void> {
  if (env.cloud === 'local') return;
  const file = deploymentPath(stateDir, env.product, env.environment);
  const to = `${cicdNames(env).stateBucket}/environments/${env.product}/deployments/${env.environment}.json`;
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  const r = env.cloud === 'aws'
    ? await exec('aws', ['s3', 'cp', file, 's3://' + to, '--region', env.region, ...c.args], { env: credentialChildEnv(c) })
    : await exec('gcloud', ['storage', 'cp', file, 'gs://' + to, '--project', env.account, ...c.args], { env: credentialChildEnv(c) });
  if (r.code !== 0) throw new Error('the deployment record could not be written to the state bucket: ' + (r.stderr.trim().split('\n').pop() ?? ''));
}
