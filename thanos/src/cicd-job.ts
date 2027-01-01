// The CI/CD job and its permissions for a product environment (docs/thanos-environments.md section 4a).
// thanos cicd --create creates or updates the CodeBuild build and deploy projects (AWS) or the Cloud Build service account and
// trigger (GCP), with permissions limited to that product environment. Records hold names only.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { namesOf, readInfra, shortName, withNames, type EnvironmentRecord } from './record.ts';
import { resolveCredentialAsync, credentialChildEnv } from './credentials.ts';
import { run, type Exec, type ExecResult } from './exec.ts';
import { RealCloudRefused, checkCredential } from './provision.ts';
import { assertNoSecrets } from './secrets.ts';
import { awsBuildspec, awsImageBuildspec, escapeRe, gcpCloudBuild, gcpPullBuild, gcpTrigger, IMAGES, UNTRUSTED_PREFIX, type GitHubAppRef } from './cicd.ts';
import { roleLimit } from './role-limit.ts';
import { packTool, type PackedTool } from './tool.ts';
import { sinkOf } from './results.ts';
import { previewSettings } from './previews.ts';
import { assertMayCreate, pushSwitch } from './switch.ts';
import { factoryAddress, wakeRefProblem, type WakeRef } from './wake.ts';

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
  /** The agent a failed deploy starts, and the name of the secret of its hook. */
  wake?: WakeRef;
  /** The job that builds code nobody has approved, and its identity, which has no deploy permissions. Google Cloud: only with previews. */
  buildJob?: string;
  buildIdentity?: string;
  /** Google Cloud: where the triggers are, when the repository is linked to the project's connection with GitHub. Else they are global. */
  triggerRegion?: string;
  /** Checksum of the deploy tool the job runs. */
  toolSha256?: string;
}

export interface CicdResult {
  status: 'created' | 'updated' | 'exists' | 'missing' | 'outdated' | 'refused' | 'failed';
  job?: CicdJobRecord;
  detail: string;
  steps?: string[];
}

export const jobFile = (stateDir: string, product: string) => join(stateDir, 'cicd', product, 'job.json');

export async function readCicdJob(stateDir: string, product: string): Promise<CicdJobRecord | undefined> {
  try { return JSON.parse(await readFile(jobFile(stateDir, product), 'utf8')) as CicdJobRecord; } catch { return undefined; }
}

async function writeCicdJob(stateDir: string, rec: CicdJobRecord): Promise<void> {
  assertNoSecrets(rec);
  await mkdir(join(stateDir, 'cicd', rec.product), { recursive: true });
  await writeFile(jobFile(stateDir, rec.product), JSON.stringify(rec, null, 2) + '\n');
  await sinkOf(stateDir)?.job(rec);
}

export function cicdNames(env: EnvironmentRecord) {
  const { prefix: p, runtimeAccount } = namesOf(env);
  return {
    prefix: p,
    codebuildProject: p + '-deploy',
    codebuildRole: p + '-codebuild',
    buildProject: p + '-build',
    buildRole: p + '-build',
    startRole: p + '-start-deploy',
    gcpBuildAccountId: shortName(p + '-build', 30),
    gcpRuntimeAccountId: runtimeAccount,
    gcpTrigger: p + '-deploy',
    gcpBranchTrigger: p + '-branch',
    /** Before: a trigger for pull requests, where Google held each one of a GitHub App until a person wrote /gcbrun. */
    gcpOldPullTrigger: p + '-pr',
    gcpPullAccountId: shortName(p + '-pr', 30),
    gcpPullImages: p + '-pr',
    stateBucket: p + '-fleet-state',
  };
}

/** Policy of the AWS build job, which runs repository code: write its own logs and its own output, read no file. */
export function buildRolePolicy(env: EnvironmentRecord): Record<string, unknown> {
  const n = cicdNames(env);
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'Logs', Effect: 'Allow', Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'], Resource: `arn:aws:logs:${env.region}:${env.account}:log-group:/aws/codebuild/${n.buildProject}*` },
      { Sid: 'BuildOutput', Effect: 'Allow', Action: ['s3:PutObject'], Resource: `arn:aws:s3:::${n.stateBucket}/${UNTRUSTED_PREFIX}/*` },
      // CodeBuild looks these up before it stores output; they do not list or read anything in the bucket.
      { Sid: 'BuildOutputBucket', Effect: 'Allow', Action: ['s3:GetBucketAcl', 's3:GetBucketLocation'], Resource: `arn:aws:s3:::${n.stateBucket}` },
    ],
  };
}

/** Least-privilege policy for the CodeBuild deploy role: only this product environment's resources. */
export function codebuildPolicy(env: EnvironmentRecord, github?: GitHubAppRef, taskRole?: string, wake?: WakeRef): Record<string, unknown> {
  const n = cicdNames(env);
  const acct = env.account;
  const region = env.region;
  // Secrets Manager adds a random suffix to the ARN.
  const readSecret = (Sid: string, name: string) => ({ Sid, Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: name.startsWith('arn:') ? name : 'arn:aws:secretsmanager:' + region + ':' + acct + ':secret:' + name + '-*' });
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'Logs', Effect: 'Allow', Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'], Resource: 'arn:aws:logs:' + region + ':' + acct + ':log-group:/aws/codebuild/' + n.codebuildProject + '*' },
      { Sid: 'ReadBuildRecord', Effect: 'Allow', Action: ['codebuild:BatchGetBuilds'], Resource: 'arn:aws:codebuild:' + region + ':' + acct + ':project/' + n.buildProject },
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
      // Only the secrets that hold Thanos's GitHub App private key and the secret of the hook that starts him.
      ...(github ? [readSecret('ReadGitHubAppKey', github.keySecret)] : []),
      ...(wake ? [readSecret('ReadWakeSecret', wake.secret)] : []),
      { Sid: 'PassTaskRole', Effect: 'Allow', Action: ['iam:PassRole'], Resource: 'arn:aws:iam::' + acct + ':role/' + (taskRole ?? n.prefix + '*'), Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } },
    ],
  };
}

export const CODEBUILD_PERMISSIONS = ['logs for its own builds', 'read the records of its build job', 'push the product image to its ECR repository', 'read and write its state bucket', 'update its ECS service and register its task definition', 'pass the task execution role to ECS', 'list and describe the tasks of its ECS service and read their network interfaces to find the test environment URL'];
export const GCP_BUILD_ROLES = [
  { role: 'roles/artifactregistry.writer', scope: 'product image repository' },
  { role: 'roles/storage.objectAdmin', scope: 'state bucket' },
  { role: 'roles/run.developer', scope: 'product Cloud Run service' },
  { role: 'roles/logging.logWriter', scope: 'project' },
];

function firstLine(s: string): string { return s.trim().split('\n')[0] ?? ''; }

/** What a change of permissions says for a while after the account was made, or when another one changes the same policy. */
const SETTLES = /service account \S+ does not exist|concurrent|\bABORTED\b|HTTPError 409\b/i;
const REFUSED = /PERMISSION_DENIED|HTTPError 40[13]\b|does not have permission/i;
const GENERAL = /Policy modification failed/i;
const settles = (said: string) => !REFUSED.test(said) && (SETTLES.test(said) || GENERAL.test(said));
/** gcloud begins with "Policy modification failed" and says why on a later line. */
const cause = (said: string) => firstLine(said.split('\n').filter((l) => l.trim() && !GENERAL.test(l)).join('\n') || said);
/** How long all of a command's grants together wait for that. */
export const SETTLE_MS = 120_000;

/** Tries again only for what passes by itself, within one allowance for the whole command. */
function untilSettled(wait: (ms: number) => Promise<void>): (call: () => Promise<ExecResult>) => Promise<ExecResult> {
  let left = SETTLE_MS;
  return async (call) => {
    for (let pause = 5_000; ; pause = Math.min(pause * 2, 30_000)) {
      const r = await call();
      if (r.code === 0 || left <= 0 || !settles(r.stderr)) return r;
      const ms = Math.min(pause, left);
      left -= ms;
      await wait(ms);
    }
  };
}

/** Why a job was not made, or only in part. */
export function whyNot(r: CicdResult): string {
  return r.job?.notes?.filter((x) => NOT_DONE.test(x)).join('; ') || r.detail;
}
const NOT_DONE = /\bnot (granted|created|updated)\b/;

export const NO_GITHUB_NOTE = "the CI/CD job has no GitHub App credentials, so its deploys cannot post the record on the pull request; give them with --github-app-id <id> --github-key-secret <secret>";

export const NO_WAKE_NOTE = 'a failed deploy starts nobody; to have it start Thanos, give --wake-url <factory> --wake-agent <agent id> --wake-secret <secret>';
const canWake = (w: WakeRef) => `read the secret ${w.secret} of the hook that starts ${w.agent} when a deploy fails`;

interface AwsProject { name: string; webhook?: unknown; source?: { type?: string } }

/** AWS: a build job without the deploy role, a deploy job without a source, and a rule that starts the second after the first. */
async function createAwsJobs(stateDir: string, env: EnvironmentRecord, opts: { repo?: string; branch: string; github?: GitHubAppRef; wake?: WakeRef }, before: CicdJobRecord | undefined, exec: Exec): Promise<CicdResult> {
  const { repo, branch, github, wake } = opts;
  const n = cicdNames(env);
  const steps: string[] = [];
  const c = await resolveCredentialAsync('aws', env.credentialRef);
  const e = credentialChildEnv(c);
  const aws = (args: string[]) => exec('aws', [...args, '--region', env.region, ...c.args], { env: e, timeoutMs: 120_000 });
  const arn = (service: string, rest: string) => `arn:aws:${service}:${env.region}:${env.account}:${rest}`;
  const roleArn = (role: string) => `arn:aws:iam::${env.account}:role/${role}`;
  const failed = (detail: string): CicdResult => ({ status: 'failed', detail, steps });
  const limit = await roleLimit(env.account, aws);
  const outside = limit && [github?.keySecret, wake?.secret].find((s) => s && !/^(arn:aws:secretsmanager:[^:]*:[^:]*:secret:)?bcl-/.test(s));
  if (outside) return failed(`the secret ${outside} has to have a name that starts with bcl-: in this account a job can read no other`);

  const project = async (name: string): Promise<AwsProject | undefined> => {
    const r = await aws(['codebuild', 'batch-get-projects', '--names', name, '--output', 'json']);
    try { return (JSON.parse(r.stdout) as { projects?: AwsProject[] }).projects?.[0]; } catch { return undefined; }
  };
  /** Create or update a role that only `source` in this account can use. Returns an error text, or undefined. */
  const role = async (name: string, service: string, source: string, description: string, policyName: string, policy: unknown): Promise<string | undefined> => {
    const trust = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: service }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': env.account }, ArnEquals: { 'aws:SourceArn': source } } }] });
    const exists = (await aws(['iam', 'get-role', '--role-name', name])).code === 0;
    // A role from before the account had the limit gets it first: without it AWS lets Thanos change nothing about the role.
    if (exists && limit) {
      const b = await aws(['iam', 'put-role-permissions-boundary', '--role-name', name, '--permissions-boundary', limit]);
      if (b.code !== 0) return 'could not limit the role ' + name + ': ' + firstLine(b.stderr);
    }
    const r = exists
      ? await aws(['iam', 'update-assume-role-policy', '--role-name', name, '--policy-document', trust])
      : await aws(['iam', 'create-role', '--role-name', name, '--assume-role-policy-document', trust, '--description', description, ...(limit ? ['--permissions-boundary', limit] : [])]);
    if (r.code !== 0) return 'could not ' + (exists ? 'update' : 'create') + ' the role ' + name + ': ' + firstLine(r.stderr);
    const p = await aws(['iam', 'put-role-policy', '--role-name', name, '--policy-name', policyName, '--policy-document', JSON.stringify(policy)]);
    if (p.code !== 0) return 'could not set the permissions of ' + name + ': ' + firstLine(p.stderr);
    steps.push((exists ? 'updated' : 'created') + ' role ' + name);
    return undefined;
  };
  const putProject = async (def: Record<string, unknown> & { name: string }, exists: boolean): Promise<string | undefined> => {
    // A new role can take a few seconds to be usable by CodeBuild.
    let r = { code: 1, stderr: '' };
    for (let i = 0; i < 6; i++) {
      r = await aws(['codebuild', exists ? 'update-project' : 'create-project', '--cli-input-json', JSON.stringify(def)]);
      if (r.code === 0 || !/role|assume/i.test(r.stderr)) break;
      await new Promise((res) => setTimeout(res, 5000));
    }
    if (r.code !== 0) return 'could not ' + (exists ? 'update' : 'create') + ' the CodeBuild project ' + def.name + ': ' + firstLine(r.stderr);
    steps.push((exists ? 'updated' : 'created') + ' CodeBuild project ' + def.name);
    return undefined;
  };

  // The deploy job is started by the rule below, never by a webhook.
  const oldDeploy = await project(n.codebuildProject);
  if (oldDeploy?.webhook) {
    const d = await aws(['codebuild', 'delete-webhook', '--project-name', n.codebuildProject]);
    if (d.code !== 0) return failed('could not remove the webhook of the deploy job ' + n.codebuildProject + ': ' + firstLine(d.stderr));
    steps.push('removed the webhook of the deploy job ' + n.codebuildProject);
  }

  const tool = packTool();
  const stored = await storeTool(tool, (file) => aws(['s3', 'cp', file, `s3://${n.stateBucket}/tools/${tool.file}`]));
  if (stored) return failed(stored);
  const switched = await pushSwitch(stateDir, env, exec);
  if (switched) return failed(switched);
  steps.push('stored the deploy tool ' + tool.sha256.slice(0, 12) + ' in the state bucket');

  let err: string | undefined;
  if (repo) {
    err = await role(n.buildRole, 'codebuild.amazonaws.com', arn('codebuild', 'project/' + n.buildProject), `BCL Fleet image build for ${env.product} ${env.environment}: no deploy permissions`, 'build-' + n.prefix, buildRolePolicy(env))
      ?? await putProject({
        name: n.buildProject,
        description: `BCL Fleet image build of ${env.product}: runs repository code, holds no deploy role and no secret`,
        source: { type: 'GITHUB', location: `https://github.com/${repo}.git`, buildspec: awsImageBuildspec(env) },
        artifacts: { type: 'S3', location: n.stateBucket, path: UNTRUSTED_PREFIX, namespaceType: 'BUILD_ID', name: 'image.zip', packaging: 'ZIP', encryptionDisabled: true },
        // Building an image needs privileged mode; this project has nothing to protect but its own output.
        environment: { type: 'LINUX_CONTAINER', image: IMAGES.codebuild, computeType: 'BUILD_GENERAL1_SMALL', privilegedMode: true, environmentVariables: [] },
        serviceRole: roleArn(n.buildRole),
        timeoutInMinutes: 30,
      }, Boolean(await project(n.buildProject)));
    if (err) return failed(err);
  }

  const taskRole = (await readInfra(stateDir, env.product, env.environment))?.resources.find((r) => r.name === 'TaskExecutionRole')?.id;
  err = await role(n.codebuildRole, 'codebuild.amazonaws.com', arn('codebuild', 'project/' + n.codebuildProject), `BCL Fleet CI/CD deploy role for ${env.product} ${env.environment}`, 'deploy-' + n.prefix, codebuildPolicy(env, github, taskRole, wake))
    ?? await putProject({
      name: n.codebuildProject,
      description: 'BCL Fleet deploy of ' + env.product + ' to ' + env.environment,
      source: { type: 'NO_SOURCE', buildspec: awsBuildspec(env, { toolSha256: tool.sha256, repo, branch, buildProject: n.buildProject, wake: Boolean(wake) }) },
      ...(oldDeploy ? { sourceVersion: '' } : {}),
      artifacts: { type: 'NO_ARTIFACTS' },
      environment: {
        type: 'LINUX_CONTAINER', image: IMAGES.codebuild, computeType: 'BUILD_GENERAL1_SMALL', privilegedMode: false,
        environmentVariables: [...(github ? [
          { name: 'THANOS_GITHUB_APP_ID', value: github.appId, type: 'PLAINTEXT' },
          ...(github.installationId ? [{ name: 'THANOS_GITHUB_APP_INSTALLATION_ID', value: github.installationId, type: 'PLAINTEXT' }] : []),
          { name: 'THANOS_GITHUB_APP_PRIVATE_KEY', value: github.keySecret, type: 'SECRETS_MANAGER' },
        ] : []), ...(wake ? [
          { name: 'THANOS_WAKE_URL', value: factoryAddress(wake.url), type: 'PLAINTEXT' },
          { name: 'THANOS_WAKE_AGENT', value: wake.agent, type: 'PLAINTEXT' },
          { name: 'THANOS_WAKE_SECRET', value: wake.secret, type: 'SECRETS_MANAGER' },
        ] : [])],
      },
      serviceRole: roleArn(n.codebuildRole),
      // Long enough to wait for the test environment (section 5a) and then deploy.
      timeoutInMinutes: 240,
    }, Boolean(oldDeploy));
  if (err) return failed(err);

  const notes: string[] = [];
  let webhookFailed = false;
  if (repo) {
    const rule = arn('events', 'rule/' + n.codebuildProject);
    const deployArn = arn('codebuild', 'project/' + n.codebuildProject);
    err = await role(n.startRole, 'events.amazonaws.com', rule, `BCL Fleet: start the deploy job of ${env.product} ${env.environment}`, 'start-' + n.prefix, { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['codebuild:StartBuild'], Resource: deployArn }] });
    if (err) return failed(err);
    const pr = await aws(['events', 'put-rule', '--name', n.codebuildProject, '--description', `Start ${n.codebuildProject} after ${n.buildProject} ${wake ? 'ends' : 'succeeds'}`, '--event-pattern', JSON.stringify({ source: ['aws.codebuild'], 'detail-type': ['CodeBuild Build State Change'], // A failed build of a merge is a failed deploy: the deploy job then deploys nothing and starts Thanos.
      detail: { 'build-status': ['SUCCEEDED', ...(wake ? ['FAILED', 'FAULT', 'TIMED_OUT'] : [])], 'project-name': [n.buildProject] } })]);
    const target = [{ Id: 'deploy', Arn: deployArn, RoleArn: roleArn(n.startRole), InputTransformer: { InputPathsMap: { build: '$.detail.build-id' }, InputTemplate: '{"environmentVariablesOverride":[{"name":"BCL_BUILD_ID","value":<build>,"type":"PLAINTEXT"}]}' } }];
    const pt = pr.code === 0 ? await aws(['events', 'put-targets', '--rule', n.codebuildProject, '--targets', JSON.stringify(target), '--output', 'json']) : pr;
    let refused = 0;
    try { refused = (JSON.parse(pt.stdout) as { FailedEntryCount?: number }).FailedEntryCount ?? 0; } catch { /* no body */ }
    if (pt.code !== 0 || refused) return failed('could not create the rule that starts ' + n.codebuildProject + ': ' + (firstLine(pt.stderr) || 'the target was refused'));
    steps.push('rule ' + n.codebuildProject + ' starts the deploy job after a ' + (wake ? 'finished' : 'successful') + ' build');

    // Last, so no build starts before both jobs are in place.
    const hook = ['--project-name', n.buildProject,
      '--filter-groups', JSON.stringify([
        [{ type: 'EVENT', pattern: 'PUSH' }, { type: 'HEAD_REF', pattern: '^refs/heads/' + escapeRe(branch) + '$' }],
        [{ type: 'EVENT', pattern: 'PULL_REQUEST_CREATED,PULL_REQUEST_UPDATED,PULL_REQUEST_REOPENED' }],
      ]),
      '--pull-request-build-policy', JSON.stringify({ requiresCommentApproval: 'FORK_PULL_REQUESTS', approverRoles: ['GITHUB_WRITE', 'GITHUB_MAINTAIN', 'GITHUB_ADMIN'] })];
    let wh = await aws(['codebuild', 'create-webhook', ...hook]);
    if (wh.code !== 0 && /already exists/i.test(wh.stderr)) wh = await aws(['codebuild', 'update-webhook', ...hook]);
    if (wh.code !== 0) { webhookFailed = true; notes.push('webhook not created: ' + firstLine(wh.stderr) + ' (the AWS account must be connected to GitHub)'); }
    else steps.push('webhook on ' + repo + ' for pull requests (forks need a comment by a maintainer) and pushes to ' + branch);
  } else notes.push('no --repo given: only the deploy job exists, and nothing builds images for it');

  if (!github) notes.push(NO_GITHUB_NOTE);
  if (!wake) notes.push(NO_WAKE_NOTE);
  const rec: CicdJobRecord = {
    product: env.product, environment: env.environment, cloud: 'aws', job: n.codebuildProject, kind: 'codebuild-project', serviceIdentity: roleArn(n.codebuildRole), repo, branch,
    ...(repo ? { buildJob: n.buildProject, buildIdentity: roleArn(n.buildRole) } : {}), toolSha256: tool.sha256,
    permissions: [...CODEBUILD_PERMISSIONS, ...(github ? ['read the secret ' + github.keySecret + " holding Thanos's GitHub App private key"] : []), ...(wake ? [canWake(wake)] : [])],
    ...(github ? { githubApp: github } : {}), ...(wake ? { wake } : {}), createdAt: new Date().toISOString(), ...(notes.length ? { notes } : {}),
  };
  await writeCicdJob(stateDir, rec);
  const did = oldDeploy || before ? 'updated' : 'created';
  return { status: webhookFailed ? 'failed' : did, job: rec, detail: 'CodeBuild projects ' + (repo ? n.buildProject + ' (builds, no deploy role) and ' : '') + n.codebuildProject + ' ' + did + ' with role ' + n.codebuildRole + (webhookFailed ? ', but the webhook on ' + repo + ' was not created' : ''), steps };
}

/** Write the packed tool to a private temporary file, upload it, remove the file. Returns an error text, or undefined. */
async function storeTool(tool: PackedTool, upload: (file: string) => Promise<ExecResult>): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'thanos-tool-'));
  try {
    const file = join(dir, tool.file);
    await writeFile(file, tool.bytes);
    const r = await upload(file);
    return r.code === 0 ? undefined : 'could not store the deploy tool in the state bucket (run thanos apply first): ' + firstLine(r.stderr);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function createCicdJob(stateDir: string, env: EnvironmentRecord, opts: { repo?: string; branch?: string; allowRealCloud?: boolean; githubApp?: GitHubAppRef; wake?: WakeRef; wait?: (ms: number) => Promise<void> } = {}, exec: Exec = run): Promise<CicdResult> {
  env = await withNames(stateDir, env);
  const n = cicdNames(env);
  const before = await readCicdJob(stateDir, env.product);
  // A later --create without the GitHub flags keeps what an earlier one gave the job.
  const github = opts.githubApp ?? before?.githubApp;
  const wake = opts.wake ?? (before?.wake?.secret ? before.wake : undefined);
  const badWake = wake && wakeRefProblem(wake);
  if (badWake) throw new Error(badWake);
  const repo = opts.repo ?? before?.repo;
  const branch = opts.branch ?? before?.branch ?? 'main';
  // Both are written into the job's commands.
  if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('--repo must be owner/repo');
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(branch)) throw new Error('--branch may hold letters, digits, dots, slashes, hyphens and underscores');
  if (env.cloud === 'local') {
    const rec: CicdJobRecord = { product: env.product, environment: env.environment, cloud: 'local', job: n.prefix + '-deploy', kind: 'local-job', serviceIdentity: 'this machine', repo, branch, permissions: ['runs the deploy steps on this machine'], ...(github ? { githubApp: github } : {}), ...(wake ? { wake } : {}), createdAt: new Date().toISOString() };
    await writeCicdJob(stateDir, rec);
    return { status: before ? 'updated' : 'created', job: rec, detail: 'local CI job ' + rec.job + ' recorded' };
  }
  if (!opts.allowRealCloud) throw new RealCloudRefused('refusing to create real ' + env.cloud.toUpperCase() + ' CI/CD resources without --allow-real-cloud');
  await assertMayCreate(stateDir, env);
  const cred = await checkCredential(env, exec);
  if (cred.status !== 'reachable') return { status: 'failed', detail: 'cannot create the CI/CD job: ' + cred.detail };
  const steps: string[] = [];
  if (env.cloud === 'aws') return createAwsJobs(stateDir, env, { repo, branch, github, wake }, before, exec);

  // GCP
  const notes: string[] = [];
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  const e = credentialChildEnv(c);
  const g = (args: string[]) => exec('gcloud', [...args, '--project', env.account, ...c.args], { env: e, timeoutMs: 180_000 });
  const sa = n.gcpBuildAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  const account = async (id: string, use: string): Promise<string | undefined> => {
    const email = id + '@' + env.account + '.iam.gserviceaccount.com';
    if ((await g(['iam', 'service-accounts', 'describe', email])).code === 0) { steps.push('service account ' + email + ' exists'); return undefined; }
    const mk = await g(['iam', 'service-accounts', 'create', id, '--display-name', `BCL Fleet ${use} for ${env.product} ${env.environment}`]);
    if (mk.code !== 0) return 'could not create the Cloud Build service account ' + email + ': ' + firstLine(mk.stderr);
    steps.push('created service account ' + email);
    return undefined;
  };
  const noAccount = await account(n.gcpBuildAccountId, 'CI/CD deploy');
  if (noAccount) return { status: 'failed', detail: noAccount, steps };
  const member = 'serviceAccount:' + sa;
  const settled = untilSettled(opts.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))));
  const bind = async (label: string, args: string[]) => {
    const r = await settled(() => g(args));
    if (r.code !== 0) notes.push(label + ' not granted: ' + cause(r.stderr));
    else steps.push(label);
  };
  await bind('Artifact Registry writer on ' + n.prefix, ['artifacts', 'repositories', 'add-iam-policy-binding', n.prefix, '--location', env.region, '--member', member, '--role', 'roles/artifactregistry.writer', '--format=none']);
  await bind('storage object admin on ' + n.stateBucket, ['storage', 'buckets', 'add-iam-policy-binding', 'gs://' + n.stateBucket, '--member', member, '--role', 'roles/storage.objectAdmin', '--format=none']);
  await bind('Cloud Run developer on ' + n.prefix, ['run', 'services', 'add-iam-policy-binding', n.prefix, '--region', env.region, '--member', member, '--role', 'roles/run.developer', '--format=none']);
  const appSa = n.gcpRuntimeAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  await bind('service account user on ' + appSa, ['iam', 'service-accounts', 'add-iam-policy-binding', appSa, '--member', member, '--role', 'roles/iam.serviceAccountUser', '--format=none']);
  await bind('log writer on the project', ['projects', 'add-iam-policy-binding', env.account, '--member', member, '--role', 'roles/logging.logWriter', '--condition=None', '--format=none']);

  const tool = packTool();
  const stored = await storeTool(tool, (file) => g(['storage', 'cp', file, `gs://${n.stateBucket}/tools/${tool.file}`]));
  if (stored) return { status: 'failed', detail: stored, steps };
  const switched = await pushSwitch(stateDir, env, exec);
  if (switched) return { status: 'failed', detail: switched, steps };
  steps.push('stored the deploy tool ' + tool.sha256.slice(0, 12) + ' in the state bucket');
  const specDir = join(stateDir, 'cicd', env.product);
  await mkdir(specDir, { recursive: true });
  const spec = join(specDir, 'cloudbuild.yaml');
  await writeFile(spec, gcpCloudBuild(env, tool.sha256, repo, github, wake));
  if (github) await bind("read the secret " + github.keySecret + " holding Thanos's GitHub App private key", ['secrets', 'add-iam-policy-binding', github.keySecret, '--member', member, '--role', 'roles/secretmanager.secretAccessor', '--format=none']);
  if (wake) await bind(canWake(wake), ['secrets', 'add-iam-policy-binding', wake.secret, '--member', member, '--role', 'roles/secretmanager.secretAccessor', '--format=none']);
  let present = false;
  let place: TriggerPlace | undefined;
  if (repo) {
    const recorded = before?.cloud === 'gcp' && before.repo === repo ? before.triggerRegion : undefined;
    // Before the record is written: a lookup that failed must not make the record forget where the triggers are.
    try { place = await triggerPlace(env, repo, recorded, g, steps); } catch (x) { return { status: 'failed', detail: (x as Error).message, job: before, steps }; }
    present = (await g(['builds', 'triggers', 'describe', n.gcpTrigger, '--region', place.region])).code === 0;
    const at = place;
    const r = await settled(async () => putTrigger(g, specDir, at, { name: n.gcpTrigger, description: `BCL Fleet: deploys ${env.product} to ${env.environment}`, serviceAccount: 'projects/' + env.account + '/serviceAccounts/' + sa, branch, build: await readFile(spec, 'utf8') }));
    if (r.code !== 0) notes.push('Cloud Build trigger ' + n.gcpTrigger + ' not ' + (present ? 'updated' : 'created') + ': ' + firstLine(r.stderr) + notConnected(env, place));
    else steps.push((present ? 'updated' : 'created') + ' Cloud Build trigger ' + n.gcpTrigger + ' on ' + repo + ' branch ' + branch);
  } else {
    notes.push('no --repo given: the service account and its permissions are set, and no trigger is created; builds can be started with gcloud builds submit --config cloudbuild.yaml --service-account ' + sa);
  }
  const pulls = place && repo && (await previewSettings(stateDir, env.product)).enabled ? await gcpPullJob(env, { branch, specDir, place, before }, { g, account, bind, steps, notes }) : undefined;
  let stillThere: Pick<CicdJobRecord, 'buildJob' | 'buildIdentity'> | undefined;
  if (!pulls && before?.buildJob && before.cloud === 'gcp') {
    // Previews were turned off: pull requests are not built any more.
    for (const name of [n.gcpOldPullTrigger, n.gcpBranchTrigger]) {
      if (!await removeTrigger(name, before.triggerRegion ?? 'global', 'previews are off', { g, steps, notes })) stillThere = { buildJob: name, buildIdentity: before.buildIdentity };
    }
  }
  if (before?.cloud === 'gcp' && before.serviceIdentity.includes('@') && before.serviceIdentity !== sa) notes.push('the job no longer runs as ' + before.serviceIdentity + '; remove the roles it was given for builds' + (before.serviceIdentity === appSa ? ' (the app still runs as it)' : ' and then the account'));
  if (!github) notes.push(NO_GITHUB_NOTE);
  if (!wake) notes.push(NO_WAKE_NOTE);
  const rec: CicdJobRecord = { product: env.product, environment: env.environment, cloud: 'gcp', job: repo ? n.gcpTrigger : sa, kind: 'cloud-build-trigger', serviceIdentity: sa, ...(pulls ?? stillThere ?? {}), ...(place && place.region !== 'global' ? { triggerRegion: place.region } : {}), toolSha256: tool.sha256, repo, branch, permissions: [...GCP_BUILD_ROLES.map((x) => x.role + ' on the ' + x.scope), 'service account user on the Cloud Run runtime service account', ...(github ? ["secret accessor on " + github.keySecret + " holding Thanos's GitHub App private key"] : []), ...(wake ? [canWake(wake)] : [])], ...(github ? { githubApp: github } : {}), ...(wake ? { wake } : {}), createdAt: new Date().toISOString(), ...(notes.length ? { notes } : {}) };
  await writeCicdJob(stateDir, rec);
  return { status: notes.some((x) => NOT_DONE.test(x)) ? 'failed' : present ? 'updated' : 'created', job: rec, detail: 'Cloud Build service account ' + sa + ' set up for ' + env.product + '/' + env.environment, steps };
}

type Gcloud = (args: string[]) => Promise<ExecResult>;
interface GcpSetup { g: Gcloud; account: (id: string, use: string) => Promise<string | undefined>; bind: (label: string, args: string[]) => Promise<void>; steps: string[]; notes: string[] }

/** The connection of the company's GitHub organization with Cloud Build: made once in a project and region by a person (docs/it/cloud-access-for-ci-jobs-gcp.md). */
export const GCP_CONNECTION = 'bcl-fleet';
interface TriggerPlace { region: string; /** How a trigger names the repository (gcpTrigger). */ repository: string; /** Why the connection was not used although there is one. */ refused?: string }
const notConnected = (env: EnvironmentRecord, p: TriggerPlace) => p.refused ? ` (${p.refused})` : p.region === 'global'
  ? ` (Cloud Build does not know the repository: the project ${env.account} has no usable connection ${GCP_CONNECTION} in ${env.region}, which a person makes once, and the repository was not connected by hand either)` : '';

/**
 * Where the triggers of a repository go. With the project's connection Thanos links the repository himself, so nobody connects
 * each one by hand. A trigger that exists already for a repository connected by hand stays where it is. Throws when Google does not
 * say whether something is there.
 */
async function triggerPlace(env: EnvironmentRecord, repo: string, recorded: string | undefined, g: Gcloud, steps: string[]): Promise<TriggerPlace> {
  const [owner = '', name = ''] = repo.split('/');
  const byHand: TriggerPlace = { region: 'global', repository: `github:\n  owner: '${owner}'\n  name: '${name}'` };
  let said = '';
  const there = async (what: string, args: string[]) => {
    const r = await g(args);
    said = firstLine(r.stderr);
    if (r.code !== 0 && !/not.?found|may not exist/i.test(r.stderr)) throw new Error(`could not look for ${what}, so no trigger was changed: ${firstLine(r.stderr)}`);
    return r.code === 0;
  };
  if (!recorded && await there('the trigger ' + cicdNames(env).gcpTrigger, ['builds', 'triggers', 'describe', cicdNames(env).gcpTrigger, '--region', 'global'])) return byHand;
  const at = ['--connection', GCP_CONNECTION, '--region', env.region];
  if (!await there('the Cloud Build connection ' + GCP_CONNECTION, ['builds', 'connections', 'describe', GCP_CONNECTION, '--region', env.region])) {
    if (recorded) throw new Error(`the Cloud Build connection ${GCP_CONNECTION} in ${env.region}, which the triggers of ${repo} use, is gone or may not be read: ${said}`);
    // Google words a refusal as "denied (or it may not exist)": say so, because the repair is another one.
    return /denied/i.test(said) ? { ...byHand, refused: `the Cloud Build connection ${GCP_CONNECTION} in ${env.region} may not be read, or there is none: ${said}` } : byHand;
  }
  // Two repositories never get one name: what is left out of the name is in the checksum.
  const id = `${`${owner}-${name}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 50)}-${createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 8)}`;
  if (!await there('the repository ' + repo, ['builds', 'repositories', 'describe', id, ...at])) {
    const c = await g(['builds', 'repositories', 'create', id, ...at, '--remote-uri', `https://github.com/${repo}.git`]);
    if (c.code !== 0) {
      const refused = `could not link ${repo} to the Cloud Build connection ${GCP_CONNECTION}: ${firstLine(c.stderr)}`;
      if (recorded) throw new Error(refused);
      steps.push(refused);
      return { ...byHand, refused };
    }
    steps.push(`linked ${repo} to the Cloud Build connection ${GCP_CONNECTION}`);
  }
  return { region: env.region, repository: `repositoryEventConfig:\n  repository: 'projects/${env.account}/locations/${env.region}/connections/${GCP_CONNECTION}/repositories/${id}'` };
}

/**
 * The trigger that builds every branch but the main one, so that pull requests have a check and an image for a preview; its image store
 * and its account, which may do nothing else. It acts on pushes to the repository itself, which need write access: the fleet's apps
 * and the team build at once, and a pull request from a fork is not built.
 */
async function gcpPullJob(env: EnvironmentRecord, o: { branch: string; specDir: string; place: TriggerPlace; before?: CicdJobRecord }, s: GcpSetup): Promise<Pick<CicdJobRecord, 'buildJob' | 'buildIdentity'>> {
  const { g, bind, steps, notes } = s;
  const n = cicdNames(env);
  const sa = n.gcpPullAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  const made = { buildJob: n.gcpBranchTrigger, buildIdentity: sa };
  // What was there is still there, and stays in the record.
  const failed = (why: string) => { notes.push('Cloud Build trigger ' + n.gcpBranchTrigger + ' not created: ' + why); return o.before?.cloud === 'gcp' && o.before.buildJob ? { buildJob: o.before.buildJob, buildIdentity: o.before.buildIdentity } : made; };
  const noAccount = await s.account(n.gcpPullAccountId, 'pull request builds');
  if (noAccount) return failed(noAccount);
  const store = ['--location', env.region];
  if ((await g(['artifacts', 'repositories', 'describe', n.gcpPullImages, ...store])).code !== 0) {
    const c = await g(['artifacts', 'repositories', 'create', n.gcpPullImages, '--repository-format', 'docker', ...store, '--labels', `bcl_product=${env.product},bcl_environment=${env.environment},bcl_managed_by=thanos`]);
    if (c.code !== 0) return failed('its image store could not be created: ' + firstLine(c.stderr));
    steps.push('created the image store ' + n.gcpPullImages + ' for pull request builds');
  }
  // Longer than a preview can live.
  const policy = join(o.specDir, 'pull-images-cleanup.json');
  await writeFile(policy, JSON.stringify([{ name: 'old-pull-requests', action: { type: 'Delete' }, condition: { tagState: 'any', olderThan: '14d' } }]));
  const p = await g(['artifacts', 'repositories', 'set-cleanup-policies', n.gcpPullImages, ...store, '--policy', policy, '--no-dry-run']);
  if (p.code !== 0) notes.push('old images of pull requests are not removed by themselves: ' + firstLine(p.stderr));
  const member = 'serviceAccount:' + sa;
  await bind('Artifact Registry writer on ' + n.gcpPullImages, ['artifacts', 'repositories', 'add-iam-policy-binding', n.gcpPullImages, ...store, '--member', member, '--role', 'roles/artifactregistry.writer', '--format=none']);
  await bind('log writer on the project for pull request builds', ['projects', 'add-iam-policy-binding', env.account, '--member', member, '--role', 'roles/logging.logWriter', '--condition=None', '--format=none']);
  const build = gcpPullBuild(env);
  await writeFile(join(o.specDir, 'cloudbuild-pr.yaml'), build);
  const exists = (await g(['builds', 'triggers', 'describe', n.gcpBranchTrigger, '--region', o.place.region])).code === 0;
  const r = await putTrigger(g, o.specDir, o.place, { name: n.gcpBranchTrigger, description: `BCL Fleet: builds the branches of ${env.product}, without deploy permissions`, serviceAccount: 'projects/' + env.account + '/serviceAccounts/' + sa, branch: o.branch, butNot: true, build });
  if (r.code !== 0) return failed(firstLine(r.stderr) + notConnected(env, o.place));
  steps.push((exists ? 'updated' : 'created') + ' Cloud Build trigger ' + n.gcpBranchTrigger + ' for every branch but ' + o.branch + ' (pull requests from forks are not built)');
  // Only now, so that a step that failed leaves the one that works. Tried each time, because it may have failed before.
  await removeTrigger(n.gcpOldPullTrigger, o.place.region, 'its place is taken by ' + n.gcpBranchTrigger, s);
  return made;
}

/**
 * Creates the trigger, or replaces the one of that name as a whole. `triggers update` changes only what it is given, so what a new
 * version leaves out, such as a list of images, would stay; and it has no flag for "every branch but this one".
 */
async function putTrigger(g: Gcloud, dir: string, place: TriggerPlace, t: Omit<Parameters<typeof gcpTrigger>[0], 'repository'>): Promise<ExecResult> {
  const file = join(dir, `trigger-${t.name}.yaml`);
  await writeFile(file, gcpTrigger({ ...t, repository: place.repository }));
  return g(['builds', 'triggers', 'import', '--source', file, '--region', place.region]);
}

/** False when it is still there. */
async function removeTrigger(name: string, region: string, why: string, { g, steps, notes }: Pick<GcpSetup, 'g' | 'steps' | 'notes'>): Promise<boolean> {
  const d = await g(['builds', 'triggers', 'delete', name, '--region', region, '--quiet']);
  const gone = d.code === 0 || /not.?found/i.test(d.stderr);
  if (d.code === 0) steps.push('removed Cloud Build trigger ' + name + ': ' + why);
  if (!gone) notes.push('Cloud Build trigger ' + name + ' not updated: it could not be removed: ' + firstLine(d.stderr));
  return gone;
}

export async function cicdStatus(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<CicdResult> {
  env = await withNames(stateDir, env);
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
    let found: AwsProject | undefined;
    try { found = (JSON.parse(p.stdout) as { projects?: AwsProject[] }).projects?.[0]; } catch { /* absent */ }
    const role = await exec('aws', ['iam', 'get-role', '--role-name', n.codebuildRole, ...c.args], { env: e });
    if (!found) return { status: 'missing', detail: 'CodeBuild project ' + n.codebuildProject + ' does not exist', job: rec };
    if (found.webhook || (found.source?.type && found.source.type !== 'NO_SOURCE')) return { status: 'outdated', detail: 'CodeBuild project ' + n.codebuildProject + ' was made by an earlier version; run thanos cicd --create to update it to separate build and deploy jobs', job: rec };
    return { status: 'exists', detail: 'CodeBuild project ' + n.codebuildProject + ' exists; role ' + n.codebuildRole + (role.code === 0 ? ' exists' : ' is missing') + ghStatus, job: rec };
  }
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  const e = credentialChildEnv(c);
  const sa = n.gcpBuildAccountId + '@' + env.account + '.iam.gserviceaccount.com';
  const s = await exec('gcloud', ['iam', 'service-accounts', 'describe', sa, '--project', env.account, ...c.args], { env: e });
  if (s.code !== 0) return { status: 'missing', detail: 'Cloud Build service account ' + sa + ' does not exist', job: rec };
  const t = rec?.repo ? await exec('gcloud', ['builds', 'triggers', 'describe', n.gcpTrigger, '--region', rec.triggerRegion ?? 'global', '--project', env.account, ...c.args], { env: e }) : undefined;
  if (t && t.code !== 0) return { status: 'missing', detail: 'Cloud Build service account ' + sa + ' exists, but trigger ' + n.gcpTrigger + ' for ' + rec!.repo + ' is missing' + ghStatus, job: rec };
  const previews = (await previewSettings(stateDir, env.product)).enabled;
  if (!previews && rec?.buildJob) return { status: 'outdated', detail: 'previews are off, but pull requests are still built; run thanos cicd --create', job: rec };
  if (previews && rec?.buildJob === n.gcpOldPullTrigger) return { status: 'outdated', detail: 'each pull request of a GitHub App still waits for a comment by a person; run thanos cicd --create', job: rec };
  if (rec?.repo && previews && !rec.buildJob) return { status: 'outdated', detail: 'previews are on, but nothing builds pull requests yet; run thanos cicd --create', job: rec };
  return { status: 'exists', detail: 'Cloud Build service account ' + sa + ' exists' + (t ? '; trigger ' + n.gcpTrigger + ' exists' : '') + ghStatus, job: rec };
}

/**
 * Has the job build and deploy a commit that was merged before the job was there, so its push started nothing. One build for a
 * commit: when there is one that runs, worked or failed, none is started. The commit has to be one of the job's own branch,
 * which whoever calls this has looked at.
 */
export async function buildCommit(stateDir: string, env: EnvironmentRecord, sha: string, opts: { allowRealCloud?: boolean } = {}, exec: Exec = run): Promise<{ started: boolean; detail: string }> {
  env = await withNames(stateDir, env);
  if (env.cloud === 'local') throw new Error('the local cloud has no CI/CD job to start');
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('--sha must be a full commit');
  if (!opts.allowRealCloud) throw new RealCloudRefused('refusing to start a build in ' + env.cloud.toUpperCase() + ' without --allow-real-cloud');
  await assertMayCreate(stateDir, env);
  const rec = await readCicdJob(stateDir, env.product);
  if (!rec?.repo || rec.cloud !== env.cloud || rec.environment !== env.environment) throw new Error(`${env.product} has no CI/CD job with a repository; run thanos cicd --create first`);
  const n = cicdNames(env);
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const cli = async (args: string[], what: string): Promise<string> => {
    const r = env.cloud === 'aws' ? await exec('aws', [...args, '--region', env.region, '--output', 'json', ...c.args], { env: credentialChildEnv(c) })
      : await exec('gcloud', [...args, '--project', env.account, '--region', rec.triggerRegion ?? 'global', '--format=json', ...c.args], { env: credentialChildEnv(c) });
    if (r.code !== 0) throw new Error(`${what}: ${firstLine(r.stderr)}`);
    return r.stdout;
  };
  const read = <T>(text: string, what: string): T => { try { return JSON.parse(text) as T; } catch { throw new Error(what + ': the answer is not JSON'); } };
  const unread = `could not look for a build of ${sha.slice(0, 12)}, so none was started`;
  const there = (status: unknown) => ({ started: false, detail: `${sha.slice(0, 12)} has a build already: ${String(status)}` });
  if (env.cloud === 'aws') {
    const ids = (read<{ ids?: string[] }>(await cli(['codebuild', 'list-builds-for-project', '--project-name', n.buildProject, '--sort-order', 'DESCENDING', '--no-paginate'], unread), unread).ids ?? []).slice(0, 50);
    const builds = ids.length ? read<{ builds?: Array<{ sourceVersion?: string; resolvedSourceVersion?: string; buildStatus?: string }> }>(await cli(['codebuild', 'batch-get-builds', '--ids', ...ids], unread), unread).builds ?? [] : [];
    // A build that a pull request started is not deployed as a merge.
    const one = builds.find((b) => !b.sourceVersion?.startsWith('pr/') && (b.resolvedSourceVersion === sha || b.sourceVersion === sha) && !['STOPPED', 'FAULT'].includes(b.buildStatus ?? ''));
    if (one) return there(one.buildStatus);
    await cli(['codebuild', 'start-build', '--project-name', n.buildProject, '--source-version', sha], `the build of ${sha.slice(0, 12)} could not be started`);
  } else {
    const trigger = read<{ id?: string }>(await cli(['builds', 'triggers', 'describe', n.gcpTrigger], unread), unread).id;
    if (!trigger) throw new Error(unread + ': the trigger has no id');
    const builds = read<Array<{ status?: string; buildTriggerId?: string; substitutions?: Record<string, string> }>>(await cli(['builds', 'list', '--filter', `buildTriggerId=${trigger} AND substitutions.COMMIT_SHA=${sha}`, '--limit', '20'], unread), unread);
    const one = builds.find((b) => b.buildTriggerId === trigger && b.substitutions?.COMMIT_SHA === sha && !['CANCELLED', 'INTERNAL_ERROR', 'EXPIRED'].includes(b.status ?? ''));
    if (one) return there(one.status);
    await cli(['builds', 'triggers', 'run', n.gcpTrigger, '--sha', sha], `the build of ${sha.slice(0, 12)} could not be started`);
  }
  return { started: true, detail: `started the build of ${sha.slice(0, 12)}, which was merged before the CI/CD job was there` };
}
