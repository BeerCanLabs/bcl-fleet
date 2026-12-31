// Trust boundary of the CI/CD path (docs/thanos-environments.md section 4a): pull request builds hold no deploy
// role and no secret; only the deploy job does, and it runs a pinned copy of the deploy tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { validateEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { createCicdJob, cicdStatus } from '../src/cicd-job.ts';
import { awsBuildspec, gcpCloudBuild } from '../src/cicd.ts';
import { apply, destroy } from '../src/provision.ts';
import { deploy } from '../src/deploy.ts';
import { thanosGitHubToken } from '../src/pr-post.ts';
import { findSecretKinds, scrub } from '../src/secrets.ts';
import { awsTemplate } from '../templates/aws.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { cpuTime } from './cpu-time.ts';
import { switchedOn } from './switched-on.ts';

const SHA = 'e'.repeat(40);
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-trust-')));
export function envOf(input: Record<string, unknown>): EnvironmentRecord {
  const { record, errors } = validateEnvironment(input);
  assert.deepEqual(errors, []);
  return record!;
}
const aws = () => envOf({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
const gcp = () => envOf({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' });
const github = { appId: '12345', keySecret: 'thanos-gh-key' };
const ok = (stdout = '{}'): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 254, stdout: '', stderr, missing: false });

/** Stand-in AWS account: records calls; `existing` lists CodeBuild projects already there. */
function fakeAws(existing: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (a.startsWith('sts get-caller-identity')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('iam get-role')) return no('NoSuchEntity');
    if (a.startsWith('codebuild batch-get-projects')) { const n = args[3]!; return ok(JSON.stringify({ projects: existing[n] ? [existing[n]] : [] })); }
    if (a.startsWith('events put-targets')) return ok('{"FailedEntryCount":0,"FailedEntries":[]}');
    return ok();
  };
  const find = (...prefix: string[]) => calls.filter((c) => prefix.every((p, i) => c[i + 1] === p));
  const opt = (c: string[], name: string) => c[c.indexOf(name) + 1]!;
  return { calls, exec, find, opt };
}
type Project = { name: string; serviceRole: string; source: { type: string; buildspec: string }; environment: { privilegedMode: boolean; image: string; environmentVariables?: Array<{ name: string }> } };
const projects = (f: ReturnType<typeof fakeAws>): Project[] => [...f.find('codebuild', 'create-project'), ...f.find('codebuild', 'update-project')].map((c) => JSON.parse(f.opt(c, '--cli-input-json')) as Project);

test('AWS: the job that builds repository code has no deploy role, no secret and no deploy tool; the deploy job has no source and no privileged mode', async () => {
  const f = fakeAws();
  const r = await createCicdJob(tmp(), aws(), { repo: 'example-org/notes', branch: 'main', allowRealCloud: true, githubApp: github }, f.exec);
  assert.equal(r.status, 'created', r.detail);
  const sourced = projects(f).filter((p) => p.source.type !== 'NO_SOURCE');
  assert.equal(sourced.length, 1, 'one project reads the repository');
  const build = sourced[0]!;
  const dep = projects(f).find((p) => p.source.type === 'NO_SOURCE')!;
  assert.ok(dep, 'a separate deploy project without a source');
  assert.notEqual(build.serviceRole, dep.serviceRole);
  assert.ok(!JSON.stringify(build.environment).includes('THANOS_GITHUB'), 'no GitHub App reference in the build of repository code');
  assert.doesNotMatch(build.source.buildspec, /thanos\/cli\.ts|ecr |fleet-state\//);
  assert.ok(JSON.stringify(dep.environment).includes('THANOS_GITHUB_APP_PRIVATE_KEY'));
  assert.equal(dep.environment.privilegedMode, false);
  // The build role: its own logs, and writing its own output under one prefix. Nothing else.
  const buildRole = build.serviceRole.split('/').pop()!;
  const policy = JSON.parse(f.opt(f.find('iam', 'put-role-policy').find((c) => f.opt(c, '--role-name') === buildRole)!, '--policy-document')) as { Statement: Array<{ Action: string[]; Resource: string | string[] }> };
  assert.deepEqual([...new Set(policy.Statement.flatMap((s) => s.Action))].sort(), ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 's3:GetBucketAcl', 's3:GetBucketLocation', 's3:PutObject']);
  assert.equal(policy.Statement.find((s) => s.Action.includes('s3:PutObject'))!.Resource, 'arn:aws:s3:::bcl-notes-test-fleet-state/untrusted-builds/*');
});

test('AWS: only the build project has a webhook: pull requests with comment approval for forks, and pushes to the configured branch', async () => {
  const f = fakeAws();
  await createCicdJob(tmp(), aws(), { repo: 'example-org/notes', branch: 'release/1.0', allowRealCloud: true, githubApp: github }, f.exec);
  const hooks = f.find('codebuild', 'create-webhook');
  assert.equal(hooks.length, 1);
  assert.equal(f.opt(hooks[0]!, '--project-name'), projects(f).find((p) => p.source.type !== 'NO_SOURCE')!.name);
  const policy = JSON.parse(f.opt(hooks[0]!, '--pull-request-build-policy')) as { requiresCommentApproval: string; approverRoles: string[] };
  assert.equal(policy.requiresCommentApproval, 'FORK_PULL_REQUESTS');
  assert.deepEqual(policy.approverRoles, ['GITHUB_WRITE', 'GITHUB_MAINTAIN', 'GITHUB_ADMIN']);
  const groups = JSON.parse(f.opt(hooks[0]!, '--filter-groups')) as Array<Array<{ type: string; pattern: string }>>;
  const push = groups.filter((g) => g.some((x) => x.type === 'EVENT' && x.pattern.includes('PUSH')));
  assert.equal(push.length, 1);
  assert.deepEqual(push[0]!.find((x) => x.type === 'HEAD_REF')?.pattern, '^refs/heads/release/1\\.0$');
});

test('AWS: --create on an earlier single-job pipeline removes its webhook first and changes the project to the deploy job', async () => {
  const f = fakeAws({ 'bcl-notes-test-deploy': { name: 'bcl-notes-test-deploy', source: { type: 'GITHUB' }, webhook: { url: 'x' } } });
  const dir = tmp();
  const before = await cicdStatus(dir, aws(), f.exec);
  assert.notEqual(before.status, 'exists', 'the earlier pipeline is not reported as fine');
  assert.match(before.detail, /cicd --create/);
  f.calls.length = 0;
  const r = await createCicdJob(dir, aws(), { repo: 'example-org/notes', branch: 'main', allowRealCloud: true, githubApp: github }, f.exec);
  assert.equal(r.status, 'updated', r.detail);
  const del = f.calls.findIndex((c) => c[2] === 'delete-webhook');
  const firstWrite = f.calls.findIndex((c) => /^(create|update|put)-/.test(c[2] ?? ''));
  assert.ok(del >= 0 && del < firstWrite, 'the webhook goes before anything else changes');
  assert.equal(f.opt(f.calls[del]!, '--project-name'), 'bcl-notes-test-deploy');
  assert.equal(projects(f).find((p) => p.name === 'bcl-notes-test-deploy')!.source.type, 'NO_SOURCE');
});

test('AWS: generated role trust names the exact source and account', async () => {
  const f = fakeAws();
  await createCicdJob(tmp(), aws(), { repo: 'example-org/notes', allowRealCloud: true }, f.exec);
  const roles = f.find('iam', 'create-role');
  assert.ok(roles.length >= 2);
  for (const c of roles) {
    const cond = JSON.parse(f.opt(c, '--assume-role-policy-document')).Statement[0].Condition;
    assert.equal(cond?.StringEquals?.['aws:SourceAccount'], '123456789012', f.opt(c, '--role-name'));
    assert.match(cond?.ArnEquals?.['aws:SourceArn'] ?? '', /^arn:aws:(codebuild:us-east-1:123456789012:project|events:us-east-1:123456789012:rule)\/bcl-notes-test-[a-z-]+$/);
  }
  const role = (awsTemplate(aws()).Resources as Record<string, any>).TaskExecutionRole.Properties.AssumeRolePolicyDocument.Statement[0];
  assert.equal(role.Condition.StringEquals['aws:SourceAccount'], '123456789012');
  assert.equal(role.Condition.ArnLike['aws:SourceArn'], 'arn:aws:ecs:us-east-1:123456789012:*');
});

test('build images are pinned by digest and downloads are checked against a checksum, on both clouds', async () => {
  const f = fakeAws();
  await createCicdJob(tmp(), aws(), { repo: 'example-org/notes', allowRealCloud: true }, f.exec);
  for (const p of projects(f)) assert.match(p.environment.image, /@sha256:[0-9a-f]{64}$/, p.name);
  const g = gcpCloudBuild(gcp(), undefined, 'example-org/notes', github);
  const images = [...g.matchAll(/^\s+- name: (\S+)/gm)].map((m) => m[1]!);
  assert.equal(images.length, 3, 'one step each to build and push, to fetch the records and to deploy');
  for (const i of images) assert.match(i, /@sha256:[0-9a-f]{64}$/);
  for (const spec of [awsBuildspec(aws()), g]) {
    const downloads = (spec.match(/https:\/\/(nodejs|github)\.\S+/g) ?? []).length;
    assert.ok(downloads >= 1);
    assert.ok((spec.match(/sha256sum -c/g) ?? []).length >= downloads + 1, 'every download and the deploy tool are checked');
    assert.doesNotMatch(spec, /curl[^\n]*\|\s*tar/, 'nothing is unpacked before it is checked');
  }
});

test('the deploy jobs run a pinned deploy tool from outside the checkout, and state never enters the Docker build context', () => {
  const g = gcpCloudBuild(gcp(), undefined, 'example-org/notes', github);
  assert.doesNotMatch(g, /node bcl-fleet\//);
  assert.match(g, /node \/bcl\/tool\/thanos\/cli\.ts deploy /);
  assert.doesNotMatch(g, /\.bcl-fleet-state/, 'state is on a volume, not in /workspace');
  assert.doesNotMatch(g, /-fleet-state \S|rsync -r gs:\/\/\S+-fleet-state /, 'only the environment records are copied');
  const buildStep = g.split(/\n {2}- name: /).find((s) => s.includes('docker build -t'))!;
  assert.doesNotMatch(buildStep, /volumes|secretEnv/);
  const a = awsBuildspec(aws());
  assert.doesNotMatch(a, /docker build|node bcl-fleet\//);
  assert.match(a, /node \/tmp\/bcl\/tool\/thanos\/cli\.ts /);
});

test('GCP: the trigger only deploys the configured branch, also after it is changed', async () => {
  const calls: string[][] = [];
  const exec: Exec = async (_c, args) => { calls.push(args); return args[0] === 'auth' ? ok('fake@example.com') : ok('x'); };
  const dir = tmp();
  const r = await createCicdJob(dir, gcp(), { repo: 'example-org/notes', branch: 'stable', allowRealCloud: true }, exec);
  assert.equal(r.status, 'updated', r.detail);
  const up = calls.filter((c) => c[0] === 'builds' && c[2] === 'import');
  assert.equal(up.length, 1);
  const trigger = readFileSync(up[0]![up[0]!.indexOf('--source') + 1]!, 'utf8');
  assert.match(trigger, /\n  push:\n    branch: '\^stable\$'\nbuild:/);
  assert.doesNotMatch(trigger, /pullRequest|invertRegex/);
});

test('local: the deployed app and its dependency install get an allow-list of variables, never the environment Thanos runs in', async () => {
  const dir = tmp();
  const build = join(dir, 'build');
  mkdirSync(build);
  writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', type: 'module', scripts: { preinstall: 'node -e "require(\'fs\').writeFileSync(\'install-env.json\', JSON.stringify(Object.keys(process.env)))"' } }));
  writeFileSync(join(build, 'server.ts'), "import { createServer } from 'node:http';\nimport { existsSync, readFileSync } from 'node:fs';\ncreateServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(q.url === '/env' ? JSON.stringify({ app: Object.keys(process.env), install: existsSync('install-env.json') ? JSON.parse(readFileSync('install-env.json', 'utf8')) : null }) : JSON.stringify({ database: 'reachable', sha: process.env.BUILD_SHA })); }).listen(Number(process.env.PORT), '127.0.0.1');\n");
  const env = envOf({ product: 'notes', cloud: 'local', environment: 'test' });
  const planted = ['THANOS_GITHUB_APP_PRIVATE_KEY', 'AWS_SECRET_ACCESS_KEY', 'BCL_SOME_FUTURE_SECRET'];
  const saved = Object.fromEntries(planted.map((k) => [k, process.env[k]]));
  for (const k of planted) process.env[k] = 'planted-' + k;
  try {
    await apply(dir, env);
    const d = await deploy({ stateDir: dir, env, sha: SHA, buildDir: build });
    assert.equal(d.status, 'deployed', d.reason);
    const seen = await (await fetch(new URL('/env', d.url!))).json() as { app: string[]; install: string[] | null };
    // Where product code cannot be kept away from the person's files, its install scripts do not run (no-lasting-keys.test.ts).
    const possible = spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', 'true']).status === 0;
    assert.equal(seen.install !== null, possible);
    for (const k of planted) { assert.ok(!seen.app.includes(k), 'app sees ' + k); assert.ok(!seen.install?.includes(k), 'install sees ' + k); }
    for (const k of ['PATH', 'PORT', 'DB_PASSWORD', 'BUILD_SHA']) assert.ok(seen.app.includes(k), k);
  } finally {
    for (const k of planted) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    await destroy(dir, env);
  }
});

test('the GitHub token asks only for commit statuses, comments and reading pull requests, on the one repository', async () => {
  let asked: unknown;
  const srv = createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') { asked = JSON.parse(b); res.statusCode = 201; res.end('{"token":"t"}'); } else res.end('{"id":5}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const t = await thanosGitHubToken('example-org/notes', { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + (srv.address() as { port: number }).port, THANOS_GITHUB_APP_ID: '1', THANOS_GITHUB_APP_PRIVATE_KEY: key });
    assert.equal(t.token, 't');
    assert.deepEqual(asked, { repositories: ['notes'], permissions: { statuses: 'write', issues: 'write', pull_requests: 'read' } });
  } finally { srv.close(); }
});

test('JWT detection takes linear time and still finds and redacts tokens', () => {
  const jwt = 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(20);
  for (const t of [jwt, 'x-' + jwt, 'token=' + jwt + ',', 'eyJshort.' + jwt, jwt + '-', '-eyJ' + jwt]) {
    assert.ok(findSecretKinds(t).includes('jwt'), t);
    assert.ok(!scrub(t).includes('b'.repeat(20)), t);
  }
  for (const t of ['eyJ' + 'a'.repeat(9) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(20), 'xeyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(20), 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20)]) assert.ok(!findSecretKinds(t).includes('jwt'), t);
  const time = (n: number, runs: number) => { const t = '-eyJaaaaaaaaaaaa'.repeat(n); return cpuTime(() => { findSecretKinds(t); scrub(t); }, runs); };
  // First, so slow code fails here and not minutes later.
  const first = time(20_000, 1);
  assert.ok(first < 1000, 'took ' + first.toFixed(1) + ' ms of CPU time');
  const growth = time(40_000, 5) / time(5_000, 5);
  assert.ok(growth < 20, '8 times the text took ' + growth.toFixed(1) + ' times as long');
});
