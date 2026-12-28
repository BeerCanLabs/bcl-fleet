// CI/CD deploy path (docs/thanos-environments.md sections 4 and 5): deploy an exact commit to the product's
// test environment, wait for health, and record the test environment URL for Tessa.

import { infraUsable, namesOf, readInfra, withNames, writeDeployment, type DeploymentRecord, type EnvironmentRecord } from './record.ts';
import { checkHealth, localDeploy } from './local.ts';
import { resolveCredentialAsync, credentialChildEnv } from './credentials.ts';
import { run, type Exec } from './exec.ts';
import { RealCloudRefused } from './provision.ts';
import { assertMayCreate } from './switch.ts';

export interface DeployInput {
  stateDir: string;
  env: EnvironmentRecord;
  sha: string;
  pr?: number;
  /** local: the build directory. aws/gcp: the image tag or URI to run. */
  buildDir?: string;
  image?: string;
  allowRealCloud?: boolean;
}

function via(env: EnvironmentRecord): DeploymentRecord['via'] {
  return env.cloud === 'aws' ? 'codebuild' : env.cloud === 'gcp' ? 'cloud-build' : 'local';
}

export async function deploy(input: DeployInput, exec: Exec = run): Promise<DeploymentRecord> {
  const { stateDir, sha } = input;
  const env = await withNames(stateDir, input.env);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('sha must be the 40-character lowercase hex commit SHA being deployed');
  const record = (status: DeploymentRecord['status'], url: string | null, extra: Partial<DeploymentRecord> = {}): DeploymentRecord => ({
    product: env.product, environment: env.environment, cloud: env.cloud, url, sha, ...(input.pr ? { pr: input.pr } : {}),
    deployedBy: 'thanos', via: via(env), status, deployedAt: new Date().toISOString(), ...extra,
  });
  const fail = async (reason: string) => { const r = record('failed', null, { reason }); await writeDeployment(stateDir, r); return r; };

  // Refuse real-cloud deploys before anything is recorded, whether or not the infrastructure exists yet.
  if (env.cloud !== 'local' && !input.allowRealCloud) throw new RealCloudRefused(`refusing to deploy to real ${env.cloud.toUpperCase()} resources without --allow-real-cloud`);

  await assertMayCreate(stateDir, env);

  const infra = await readInfra(stateDir, env.product, env.environment);
  if (!infraUsable(infra)) return fail(`infrastructure for ${env.product}/${env.environment} is not created; Thanos must apply it before deploying`);

  if (env.cloud === 'local') {
    if (!input.buildDir) return fail('local deploy needs --build-dir');
    try {
      const d = await localDeploy(stateDir, env, input.buildDir, sha);
      const r = d.databaseReachable
        ? record('deployed', d.url, { database: { engine: 'postgres', reachable: true } })
        : record('failed', d.url, { reason: 'the deployed build answers, but its database is not reachable', database: { engine: 'postgres', reachable: false } });
      await writeDeployment(stateDir, r);
      return r;
    } catch (e) {
      return fail((e as Error).message);
    }
  }

  if (!input.image) return fail('cloud deploy needs --image');
  const name = namesOf(env).prefix;
  let url: string | null = null;
  if (env.cloud === 'aws') {
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    if (!c.ok && c.via === 'keymaster') return fail(c.reason ?? 'credential reference could not be resolved');
    const childEnv = credentialChildEnv(c);
    // Update the task definition to the new image, then the service.
    const td = await exec('aws', ['ecs', 'describe-task-definition', '--task-definition', name, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv });
    if (td.code !== 0) return fail(`cannot read task definition ${name}`);
    let def: Record<string, unknown>;
    try {
      const parsed = JSON.parse(td.stdout) as { taskDefinition: Record<string, unknown> & { containerDefinitions: Array<{ image: string; command?: string[]; environment?: Array<{ name: string; value: string }> }> } };
      def = parsed.taskDefinition;
      for (const k of ['taskDefinitionArn', 'revision', 'status', 'requiresAttributes', 'compatibilities', 'registeredAt', 'registeredBy']) delete def[k];
      // The first apply gives a command only to its placeholder image; the product's own image has its own.
      const app = parsed.taskDefinition.containerDefinitions[0]!;
      delete app.command;
      app.image = input.image;
      app.environment = [...(app.environment ?? []).filter((v) => v.name !== 'BUILD_SHA'), { name: 'BUILD_SHA', value: sha }];
    } catch { return fail('task definition could not be read'); }
    const reg = await exec('aws', ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(def), '--region', env.region, '--output', 'json', ...c.args], { env: childEnv });
    if (reg.code !== 0) return fail('could not register the new task definition');
    const arn = (JSON.parse(reg.stdout) as { taskDefinition: { taskDefinitionArn: string } }).taskDefinition.taskDefinitionArn;
    const up = await exec('aws', ['ecs', 'update-service', '--cluster', name, '--service', name, '--task-definition', arn, '--force-new-deployment', '--region', env.region, ...c.args], { env: childEnv });
    if (up.code !== 0) return fail('could not update the ECS service');
    const wait = await exec('aws', ['ecs', 'wait', 'services-stable', '--cluster', name, '--services', name, '--region', env.region, ...c.args], { env: childEnv, timeoutMs: 1_200_000 });
    if (wait.code !== 0) return fail('the ECS service did not become stable');
    // The domain of the last apply. One recorded since then has no address yet.
    const https = infra.domain !== undefined;
    if (https) url = `https://${infra.domain}/`;
    const tasks = https ? undefined : await exec('aws', ['ecs', 'list-tasks', '--cluster', name, '--service-name', name, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv });
    if (tasks) try {
      const taskArn = (JSON.parse(tasks.stdout) as { taskArns: string[] }).taskArns[0]!;
      const d = await exec('aws', ['ecs', 'describe-tasks', '--cluster', name, '--tasks', taskArn, '--region', env.region, '--output', 'json', ...c.args], { env: childEnv });
      const t = (JSON.parse(d.stdout) as { tasks: Array<{ attachments: Array<{ details: Array<{ name: string; value: string }> }> }> }).tasks[0]!;
      const eni = t.attachments.flatMap((a) => a.details).find((x) => x.name === 'networkInterfaceId')?.value;
      if (eni) {
        const n = await exec('aws', ['ec2', 'describe-network-interfaces', '--network-interface-ids', eni, '--region', env.region, '--query', 'NetworkInterfaces[0].Association.PublicIp', '--output', 'text', ...c.args], { env: childEnv });
        if (n.code === 0 && n.stdout.trim()) url = `http://${n.stdout.trim()}:8080/`;
      }
    } catch { /* url stays unknown */ }
  } else {
    const c = await resolveCredentialAsync('gcp', env.credentialRef);
    if (!c.ok && c.via === 'keymaster') return fail(c.reason ?? 'credential reference could not be resolved');
    const childEnv = credentialChildEnv(c);
    const up = await exec('gcloud', ['run', 'services', 'update', name, '--image', input.image, '--update-env-vars', 'BUILD_SHA=' + sha, '--region', env.region, '--project', env.account, '--format=value(status.url)', ...c.args], { env: childEnv, timeoutMs: 900_000 });
    if (up.code !== 0) return fail('could not update the Cloud Run service');
    url = up.stdout.trim() ? `${up.stdout.trim().replace(/\/$/, '')}/` : null;
  }
  if (!url) return fail('the deploy finished but the test environment URL could not be found');
  let h = await checkHealth(url, 10_000);
  for (let i = 0; i < 30 && h.status === undefined; i++) {
    await new Promise((res) => setTimeout(res, 5_000));
    h = await checkHealth(url, 10_000);
  }
  const dbReachable = h.body?.database === 'reachable';
  const runningSha = typeof h.body?.sha === 'string' ? h.body.sha : undefined;
  const r = !h.ok
    ? record('failed', url, { reason: `the deployed build did not pass its health check (${h.reason ?? 'HTTP ' + h.status})${env.cloud === 'aws' && h.status === undefined ? '. Nothing answered from here: check that the allowed addresses include the machine that deploys (docs/thanos-environments.md section 3)' : ''}`, database: { engine: 'postgres', reachable: dbReachable } })
    : !dbReachable
      ? record('failed', url, { reason: 'the deployed build answers, but its health check does not report the database reachable', database: { engine: 'postgres', reachable: false } })
      : runningSha !== undefined && runningSha !== sha
        ? record('failed', url, { reason: `the running build reports ${/^[0-9a-f]{40}$/.test(runningSha) ? 'commit ' + runningSha : 'something that is not a commit'}, not the commit being deployed ${sha}`, database: { engine: 'postgres', reachable: true } })
        : record('deployed', url, { database: { engine: 'postgres', reachable: true } });
  await writeDeployment(stateDir, r);
  return r;
}
