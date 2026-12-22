// The CI/CD job and its permissions for a product environment (docs/thanos-environments.md section 4a).
// thanos cicd --create creates or updates the CodeBuild project (AWS) or the Cloud Build service account and
// trigger (GCP), with permissions limited to that product environment. Records hold names only.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resourcePrefix, type EnvironmentRecord } from './record.ts';
import { resolveCredentialAsync, credentialChildEnv } from './credentials.ts';
import { run, type Exec } from './exec.ts';
import { RealCloudRefused, checkCredential } from './provision.ts';
import { assertNoSecrets } from './secrets.ts';
import { awsBuildspec, gcpCloudBuild, type GitHubAppRef } from './cicd.ts';

export type { GitHubAppRef };

export interface CicdJobRecord {
  product: string;
  environment: string;
  cloud: string;
  job: string;
  kind: 'codebuild-project' | 'cloud-build-trigger' | 'local-job';
  serviceIdentity: string;
  repo?: string;
  branch?: string;
  permissions: string[];
  createdAt: string;
  notes?: string[];
  /** Thanos's GitHub App given to the job by reference (names only). */
  githubApp?: GitHubAppRef;
}

export interface CicdResult {
  status: 'created' | 'updated' | 'exists' | 'missing' | 'refused' | 'failed';
  job?: CicdJobRecord;
  detail: string;
  steps?: string[];
}

const jobFile = (stateDir: string, product: string) => join(stateDir, 'cicd', product, 'job.json');

export async function readCicdJob(stateDir: string, product: string): Promise<CicdJobRecord | undefined> {
  try { return JSON.parse(await readFile(jobFile(stateDir, product), 'utf8')) as CicdJobRecord; } catch { return undefined; }
}

async function writeCicdJob(stateDir: string, rec: CicdJobRecord): Promise<void> {
  assertNoSecrets(rec);
  await mkdir(join(stateDir, 'cicd', rec.product), { recursive: true });
  await writeFile(jobFile(stateDir, rec.product), JSON.stringify(rec, null, 2) + '\n');
}

export function cicdNames(env: EnvironmentRecord) {
  const p = resourcePrefix(env.product, env.environment);
  return {
    prefix: p,
    codebuildProject: p + '-deploy',
    codebuildRole: p + '-codebuild',
    gcpBuildAccountId: (p + '-build').slice(0, 30).replace(/-+$/, ''),
    gcpTrigger: p + '-deploy',
    stateBucket: p + '-fleet-state',
  };
}

/** Least-privilege policy for the CodeBuild service role: only this product environment's resources. */
export function codebuildPolicy(env: EnvironmentRecord, github?: GitHubAppRef): Record<string, unknown> {
  const n = cicdNames(env);
  const acct = env.account;
  const region = env.region;
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'Logs', Effect: 'Allow', Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'], Resource: 'arn:aws:logs:' + region + ':' + acct + ':log-group:/aws/codebuild/' + n.codebuildProject + '*' },
      { Sid: 'EcrLogin', Effect: 'Allow', Action: ['ecr:GetAuthorizationToken'], Resource: '*' },
      { Sid: 'EcrPush', Effect: 'Allow', Action: ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage', 'ecr:PutImage', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:DescribeRepositories'], Resource: 'arn:aws:ecr:' + region + ':' + acct + ':repository/' + n.prefix },
      { Sid: 'StateBucket', Effect: 'Allow', Action: ['s3:ListBucket', 's3:GetBucketLocation'], Resource: 'arn:aws:s3:::' + n.stateBucket },
      { Sid: 'StateObjects', Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], Resource: 'arn:aws:s3:::' + n.stateBucket + '/*' },
      { Sid: 'DeployService', Effect: 'Allow', Action: ['ecs:DescribeServices', 'ecs:UpdateService', 'ecs:DescribeClusters'], Resource: ['arn:aws:ecs:' + region + ':' + acct + ':service/' + n.prefix + '/' + n.prefix, 'arn:aws:ecs:' + region + ':' + acct + ':cluster/' + n.prefix] },
      // The deploy finds the test environment URL from the running task (deploy.ts): list and describe the product service's tasks.
      { Sid: 'FindRunningTask', Effect: 'Allow', Action: ['ecs:ListTasks', 'ecs:DescribeTasks'], Resource: '*', Condition: { ArnEquals: { 'ecs:cluster': 'arn:aws:ecs:' + region + ':' + acct + ':cluster/' + n.prefix } } },
      // Read-only; DescribeNetworkInterfaces does not support resource-level permissions.
      { Sid: 'ReadTaskAddress', Effect: 'Allow', Action: ['ec2:DescribeNetworkInterfaces'], Resource: '*' },
      { Sid: 'TaskDefinitions', Effect: 'Allow', Action: ['ecs:DescribeTaskDefinition', 'ecs:RegisterTaskDefinition'], Resource: '*' },
      // Only the secret that holds Thanos's GitHub App private key (Secrets Manager adds a random suffix to the ARN).
      ...(github ? [{ Sid: 'ReadGitHubAppKey', Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: github.keySecret.startsWith('arn:') ? github.keySecret : 'arn:aws:secretsmanager:' + region + ':' + acct + ':secret:' + github.keySecret + '-*' }] : []),
      { Sid: 'PassTaskRole', Effect: 'Allow', Action: ['iam:PassRole'], Resource: 'arn:aws:iam::' + acct + ':role/' + n.prefix + '*', Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } },
    ],
  };
}

export const CODEBUILD_PERMISSIONS = ['logs for its own builds', 'push the product image to its ECR repository', 'read and write its state bucket', 'update its ECS service and register its task definition', 'pass the task execution role to ECS', 'list and describe the tasks of its ECS service and read their network interfaces to find the test environment URL'];
export const GCP_BUILD_ROLES = [
  { role: 'roles/artifactregistry.writer', scope: 'product image repository' },
  { role: 'roles/storage.objectAdmin', scope: 'state bucket' },
  { role: 'roles/run.developer', scope: 'product Cloud Run service' },
  { role: 'roles/logging.logWriter', scope: 'project' },
];

function firstLine(s: string): string { return s.trim().split('\n')[0] ?? ''; }
const escapeRe = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

export const NO_GITHUB_NOTE = "the CI/CD job has no GitHub App credentials, so its deploys cannot post the record on the pull request; give them with --github-app-id <id> --github-key-secret <secret>";

export async function createCicdJob(stateDir: string, env: EnvironmentRecord, opts: { repo?: string; branch?: string; allowRealCloud?: boolean; githubApp?: GitHubAppRef } = {}, exec: Exec = run): Promise<CicdResult> {
  const n = cicdNames(env);
  const before = await readCicdJob(stateDir, env.product);
  // A later --create without the GitHub flags keeps what an earlier one gave the job.
  const github = opts.githubApp ?? before?.githubApp;
  const ghNote = github ? [] : [NO_GITHUB_NOTE];
  if (env.cloud === 'local') {
    const rec: CicdJobRecord = { product: env.product, environment: env.environment, cloud: 'local', job: n.prefix + '-deploy', kind: 'local-job', serviceIdentity: 'this machine', repo: opts.repo, branch: opts.branch, permissions: ['runs the deploy steps on this machine'], ...(github ? { githubApp: github } : {}), createdAt: new Date().toISOString() };
    await writeCicdJob(stateDir, rec);
    return { status: before ? 'updated' : 'created', job: rec, detail: 'local CI job ' + rec.job + ' recorded' };
  }
  if (!opts.allowRealCloud) throw new RealCloudRefused('refusing to create real ' + env.cloud.toUpperCase() + ' CI/CD resources without --allow-real-cloud');
  const cred = await checkCredential(env, exec);
  if (cred.status !== 'reachable') return { status: 'failed', detail: 'cannot create the CI/CD job: ' + cred.detail };
  const steps: string[] = [];
  const notes: string[] = [];

  if (env.cloud === 'aws') {
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    const e = credentialChildEnv(c);
    const aws = (args: string[]) => exec('aws', [...args, '--region', env.region, ...c.args], { env: e, timeoutMs: 120_000 });
    const trust = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'codebuild.amazonaws.com' }, Action: 'sts:AssumeRole' }] });
    const roleArn = 'arn:aws:iam::' + env.account + ':role/' + n.codebuildRole;
    const got = await aws(['iam', 'get-role', '--role-name', n.codebuildRole]);
    if (got.code !== 0) {
      const mk = await aws(['iam', 'create-role', '--role-name', n.codebuildRole, '--assume-role-policy-document', trust, '--description', 'BCL Fleet CI/CD deploy role for ' + env.product + ' ' + env.environment]);
      if (mk.code !== 0) return { status: 'failed', detail: 'could not create the CodeBuild role ' + n.codebuildRole + ': ' + firstLine(mk.stderr), steps };
      steps.push('created role ' + n.codebuildRole);
    } else steps.push('role ' + n.codebuildRole + ' exists');
    const pol = await aws(['iam', 'put-role-policy', '--role-name', n.codebuildRole, '--policy-name', 'deploy-' + n.prefix, '--policy-document', JSON.stringify(codebuildPolicy(env, github))]);
    if (pol.code !== 0) return { status: 'failed', detail: 'could not set the permissions of ' + n.codebuildRole + ': ' + firstLine(pol.stderr), steps };
    steps.push('permissions set on ' + n.codebuildRole + ': ' + CODEBUILD_PERMISSIONS.join('; '));

    const source = opts.repo
      ? { type: 'GITHUB', location: 'https://github.com/' + opts.repo + '.git', buildspec: awsBuildspec(env) }
      : { type: 'NO_SOURCE', buildspec: awsBuildspec(env) };
    const project = {
      name: n.codebuildProject,
      description: 'BCL Fleet deploy of ' + env.product + ' to ' + env.environment,
      source,
      artifacts: { type: 'NO_ARTIFACTS' },
      environment: {
        type: 'LINUX_CONTAINER', image: 'aws/codebuild/standard:7.0', computeType: 'BUILD_GENERAL1_SMALL', privilegedMode: true,
        ...(github ? { environmentVariables: [
          { name: 'THANOS_GITHUB_APP_ID', value: github.appId, type: 'PLAINTEXT' },
          ...(github.installationId ? [{ name: 'THANOS_GITHUB_APP_INSTALLATION_ID', value: github.installationId, type: 'PLAINTEXT' }] : []),
          { name: 'THANOS_GITHUB_APP_PRIVATE_KEY', value: github.keySecret, type: 'SECRETS_MANAGER' },
        ] } : {}),
      },
      serviceRole: roleArn,
      ...(opts.repo && opts.branch ? { sourceVersion: opts.branch } : {}),
    };
    const exists = await aws(['codebuild', 'batch-get-projects', '--names', n.codebuildProject, '--output', 'json']);
    let present = false;
    try { present = ((JSON.parse(exists.stdout) as { projects: unknown[] }).projects ?? []).length > 0; } catch { /* treat as absent */ }
    // A new role can take a few seconds to be usable by CodeBuild.
    let r = { code: 1, stdout: '', stderr: '' };
    for (let i = 0; i < 6; i++) {
      r = await aws(['codebuild', present ? 'update-project' : 'create-project', '--cli-input-json', JSON.stringify(project)]);
      if (r.code === 0 || !/role|assume/i.test(r.stderr)) break;
      await new Promise((res) => setTimeout(res, 5000));
    }
    if (r.code !== 0) return { status: 'failed', detail: 'could not ' + (present ? 'update' : 'create') + ' the CodeBuild project ' + n.codebuildProject + ': ' + firstLine(r.stderr), steps };
    steps.push((present ? 'updated' : 'created') + ' CodeBuild project ' + n.codebuildProject);
    if (opts.repo) {
      const wh = await aws(['codebuild', 'create-webhook', '--project-name', n.codebuildProject, '--filter-groups', JSON.stringify([[{ type: 'EVENT', pattern: 'PUSH' }], [{ type: 'EVENT', pattern: 'PULL_REQUEST_CREATED,PULL_REQUEST_UPDATED,PULL_REQUEST_REOPENED' }]])]);
      if (wh.code !== 0 && !/already exists/i.test(wh.stderr)) notes.push('webhook not created: ' + firstLine(wh.stderr) + ' (the AWS account must be connected to GitHub)');
      else steps.push('webhook on ' + opts.repo + ' for pushes and pull requests');
    }
    const rec: CicdJobRecord = { product: env.product, environment: env.environment, cloud: 'aws', job: n.codebuildProject, kind: 'codebuild-project', serviceIdentity: roleArn, repo: opts.repo, branch: opts.branch, permissions: [...CODEBUILD_PERMISSIONS, ...(github ? ["read the secret " + github.keySecret + " holding Thanos's GitHub App private key"] : [])], ...(github ? { githubApp: github } : {}), createdAt: new Date().toISOString(), ...([...notes, ...ghNote].length ? { notes: [...notes, ...ghNote] } : {}) };
    await writeCicdJob(stateDir, rec);
    const webhookFailed = notes.some((x) => /webhook not created/.test(x));
    return { status: webhookFailed ? 'failed' : present ? 'updated' : 'created', job: rec, detail: 'CodeBuild project ' + n.codebuildProject + (present ? ' updated' : ' created') + ' with role ' + n.codebuildRole + (webhookFailed ? ', but its webhook on ' + opts.repo + ' was not created' : ''), steps };
  }

  // GCP
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  const e = credentialChildEnv(c);
  const g = (args: string[]) => exec('gcloud', [...args, '--project', env.account, ...c.args], { env: e, timeoutMs: 180_000 });
  const sa = n.gcpBuildAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  const gotSa = await g(['iam', 'service-accounts', 'describe', sa]);
  if (gotSa.code !== 0) {
    const mk = await g(['iam', 'service-accounts', 'create', n.gcpBuildAccountId, '--display-name', 'BCL Fleet CI/CD deploy for ' + env.product + ' ' + env.environment]);
    if (mk.code !== 0) return { status: 'failed', detail: 'could not create the Cloud Build service account ' + sa + ': ' + firstLine(mk.stderr), steps };
    steps.push('created service account ' + sa);
  } else steps.push('service account ' + sa + ' exists');
  const member = 'serviceAccount:' + sa;
  const bind = async (label: string, args: string[]) => {
    const r = await g(args);
    if (r.code !== 0) notes.push(label + ' not granted: ' + firstLine(r.stderr));
    else steps.push(label);
  };
  await bind('Artifact Registry writer on ' + n.prefix, ['artifacts', 'repositories', 'add-iam-policy-binding', n.prefix, '--location', env.region, '--member', member, '--role', 'roles/artifactregistry.writer', '--format=none']);
  await bind('storage object admin on ' + n.stateBucket, ['storage', 'buckets', 'add-iam-policy-binding', 'gs://' + n.stateBucket, '--member', member, '--role', 'roles/storage.objectAdmin', '--format=none']);
  await bind('Cloud Run developer on ' + n.prefix, ['run', 'services', 'add-iam-policy-binding', n.prefix, '--region', env.region, '--member', member, '--role', 'roles/run.developer', '--format=none']);
  const appSa = n.prefix.slice(0, 30).replace(/-+$/, '') + '@' + env.account + '.iam.gserviceaccount.com';
  await bind('service account user on ' + appSa, ['iam', 'service-accounts', 'add-iam-policy-binding', appSa, '--member', member, '--role', 'roles/iam.serviceAccountUser', '--format=none']);
  await bind('log writer on the project', ['projects', 'add-iam-policy-binding', env.account, '--member', member, '--role', 'roles/logging.logWriter', '--condition=None', '--format=none']);

  const specDir = join(stateDir, 'cicd', env.product);
  await mkdir(specDir, { recursive: true });
  const spec = join(specDir, 'cloudbuild.yaml');
  await writeFile(spec, gcpCloudBuild(env, 'bcl-fleet', opts.repo, github));
  if (github) await bind("read the secret " + github.keySecret + " holding Thanos's GitHub App private key", ['secrets', 'add-iam-policy-binding', github.keySecret, '--member', member, '--role', 'roles/secretmanager.secretAccessor', '--format=none']);
  let present = false;
  if (opts.repo) {
    const [owner, name] = opts.repo.split('/');
    const branch = opts.branch ?? 'main';
    const t = await g(['builds', 'triggers', 'describe', n.gcpTrigger, '--region', 'global']);
    present = t.code === 0;
    // --inline-config takes a local file; --build-config is a path inside the repository.
    const common = ['--region', 'global', '--inline-config', spec, '--service-account', 'projects/' + env.account + '/serviceAccounts/' + sa];
    const r = present
      ? await g(['builds', 'triggers', 'update', 'github', n.gcpTrigger, ...common])
      : await g(['builds', 'triggers', 'create', 'github', '--name', n.gcpTrigger, '--repo-owner', owner ?? '', '--repo-name', name ?? '', '--branch-pattern', '^' + escapeRe(branch) + '$', ...common]);
    if (r.code !== 0) notes.push('Cloud Build trigger ' + n.gcpTrigger + ' not ' + (present ? 'updated' : 'created') + ': ' + firstLine(r.stderr) + ' (the GitHub repository must be connected to Cloud Build)');
    else steps.push((present ? 'updated' : 'created') + ' Cloud Build trigger ' + n.gcpTrigger + ' on ' + opts.repo + ' branch ' + branch);
  } else {
    notes.push('no --repo given: the service account and its permissions are set, and no trigger is created; builds can be started with gcloud builds submit --config cloudbuild.yaml --service-account ' + sa);
  }
  const rec: CicdJobRecord = { product: env.product, environment: env.environment, cloud: 'gcp', job: opts.repo ? n.gcpTrigger : sa, kind: 'cloud-build-trigger', serviceIdentity: sa, repo: opts.repo, branch: opts.branch, permissions: [...GCP_BUILD_ROLES.map((x) => x.role + ' on the ' + x.scope), 'service account user on the Cloud Run runtime service account', ...(github ? ["secret accessor on " + github.keySecret + " holding Thanos's GitHub App private key"] : [])], ...(github ? { githubApp: github } : {}), createdAt: new Date().toISOString(), ...([...notes, ...ghNote].length ? { notes: [...notes, ...ghNote] } : {}) };
  await writeCicdJob(stateDir, rec);
  return { status: notes.some((x) => /not granted|trigger .* not (created|updated)/.test(x)) ? 'failed' : present ? 'updated' : 'created', job: rec, detail: 'Cloud Build service account ' + sa + ' set up for ' + env.product + '/' + env.environment, steps };
}

export async function cicdStatus(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<CicdResult> {
  const n = cicdNames(env);
  const rec = await readCicdJob(stateDir, env.product);
  const ghStatus = env.cloud !== 'local' && rec && !rec.githubApp ? '; ' + NO_GITHUB_NOTE : '';
  if (env.cloud === 'local') return rec ? { status: 'exists', job: rec, detail: 'local CI job ' + rec.job + ' is recorded' } : { status: 'missing', detail: 'no local CI job is recorded; run thanos cicd --create' };
  const cred = await checkCredential(env, exec);
  if (cred.status !== 'reachable') return { status: 'failed', detail: 'cannot check the CI/CD job: ' + cred.detail, job: rec };
  if (env.cloud === 'aws') {
    const c = await resolveCredentialAsync('aws', env.credentialRef);
    const e = credentialChildEnv(c);
    const p = await exec('aws', ['codebuild', 'batch-get-projects', '--names', n.codebuildProject, '--region', env.region, '--output', 'json', ...c.args], { env: e });
    let present = false;
    try { present = ((JSON.parse(p.stdout) as { projects: unknown[] }).projects ?? []).length > 0; } catch { /* absent */ }
    const role = await exec('aws', ['iam', 'get-role', '--role-name', n.codebuildRole, ...c.args], { env: e });
    if (!present) return { status: 'missing', detail: 'CodeBuild project ' + n.codebuildProject + ' does not exist', job: rec };
    return { status: 'exists', detail: 'CodeBuild project ' + n.codebuildProject + ' exists; role ' + n.codebuildRole + (role.code === 0 ? ' exists' : ' is missing') + ghStatus, job: rec };
  }
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  const e = credentialChildEnv(c);
  const sa = n.gcpBuildAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  const s = await exec('gcloud', ['iam', 'service-accounts', 'describe', sa, '--project', env.account, ...c.args], { env: e });
  if (s.code !== 0) return { status: 'missing', detail: 'Cloud Build service account ' + sa + ' does not exist', job: rec };
  const t = rec?.repo ? await exec('gcloud', ['builds', 'triggers', 'describe', n.gcpTrigger, '--region', 'global', '--project', env.account, ...c.args], { env: e }) : undefined;
  if (t && t.code !== 0) return { status: 'missing', detail: 'Cloud Build service account ' + sa + ' exists, but trigger ' + n.gcpTrigger + ' for ' + rec!.repo + ' is missing' + ghStatus, job: rec };
  return { status: 'exists', detail: 'Cloud Build service account ' + sa + ' exists' + (t ? '; trigger ' + n.gcpTrigger + ' exists' : '') + ghStatus, job: rec };
}
