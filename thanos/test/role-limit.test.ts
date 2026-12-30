// In an AWS account with the limit of docs/it/aws-access.yaml, every role Thanos makes carries it; elsewhere nothing changes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { awsJobTrust } from '../src/agent-workflows.ts';
import { apply } from '../src/provision.ts';
import { createCicdJob } from '../src/cicd-job.ts';
import { validateEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { roleLimit } from '../src/role-limit.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const LIMIT = 'arn:aws:iam::123456789012:policy/bcl-fleet-boundary';
const env = (): EnvironmentRecord => validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: '203.0.113.7' }).record!;
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'role-limit-')));
const ok = (stdout = '{}'): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 254, stdout: '', stderr, missing: false });

function account(has: { limit?: boolean; roles?: boolean }) {
  const calls: string[][] = [];
  const templates: Array<Record<string, any>> = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.startsWith('sts')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('iam get-policy ')) return has.limit ? ok(LIMIT + '\n') : no('NoSuchEntity');
    if (a.startsWith('iam get-role')) return has.roles ? ok() : no('NoSuchEntity');
    if (a.startsWith('cloudformation describe-stacks') && !templates.length) return no('does not exist');
    if (a.startsWith('cloudformation describe-stacks')) return ok('{"Stacks":[{"StackName":"bcl-notes-test","StackStatus":"CREATE_COMPLETE","Outputs":[]}]}');
    if (a.startsWith('cloudformation deploy')) templates.push(JSON.parse(readFileSync(args[args.indexOf('--template-file') + 1]!, 'utf8')));
    if (a.includes('describe-stack-resources')) return ok('{"StackResources":[]}');
    if (a.startsWith('codebuild batch-get-projects')) return ok('{"projects":[]}');
    if (a.startsWith('events put-targets')) return ok('{"FailedEntryCount":0,"FailedEntries":[]}');
    return ok();
  };
  return { calls, templates, exec, iam: (what: string) => calls.filter((c) => c[0] === 'iam' && c[1] === what) };
}

const jobs = (f: ReturnType<typeof account>, over = {}) => createCicdJob(tmp(), env(), { repo: 'example-org/notes', branch: 'main', allowRealCloud: true, ...over }, f.exec);
const limitOf = (c: string[]) => c.includes('--permissions-boundary') ? c[c.indexOf('--permissions-boundary') + 1] : undefined;

test('the environment: its role carries the limit where the account has one, and only there', async () => {
  for (const limit of [true, false]) {
    const f = account({ limit });
    await apply(tmp(), env(), { allowRealCloud: true }, f.exec);
    const roles = Object.values(f.templates.at(-1)!.Resources as Record<string, any>).filter((r) => r.Type === 'AWS::IAM::Role');
    assert.ok(roles.length);
    for (const r of roles) assert.equal(r.Properties.PermissionsBoundary, limit ? LIMIT : undefined);
    assert.equal(f.templates.at(-1)!.Resources.TaskDefinition.DeletionPolicy, limit ? 'Retain' : undefined);
  }
});

test('the CI/CD job: new roles are made with the limit, and older ones get it before anything else about them changes', async () => {
  const fresh = account({ limit: true });
  assert.equal((await jobs(fresh)).status, 'created');
  assert.ok(fresh.iam('create-role').length >= 2);
  for (const c of fresh.iam('create-role')) assert.equal(limitOf(c), LIMIT);
  assert.deepEqual(fresh.iam('put-role-permissions-boundary'), []);

  const old = account({ limit: true, roles: true });
  assert.notEqual((await jobs(old)).status, 'failed');
  assert.ok(old.iam('update-assume-role-policy').length >= 2);
  for (const p of [...old.iam('update-assume-role-policy'), ...old.iam('put-role-policy')]) {
    const name = p[p.indexOf('--role-name') + 1]!;
    const limited = old.calls.findIndex((c) => c[1] === 'put-role-permissions-boundary' && c.includes(name) && limitOf(c) === LIMIT);
    assert.ok(limited >= 0 && limited < old.calls.indexOf(p), name);
  }

  const without = account({});
  assert.equal((await jobs(without)).status, 'created');
  for (const c of [...without.iam('create-role'), ...without.iam('put-role-permissions-boundary')]) assert.equal(limitOf(c), undefined);
});

test('a secret the limit would keep from the job is refused at once, with the reason', async () => {
  const f = account({ limit: true });
  const r = await jobs(f, { githubApp: { appId: '1', keySecret: 'thanos-key' } });
  assert.equal(r.status, 'failed');
  assert.match(r.detail, /thanos-key has to have a name that starts with bcl-/);
  assert.deepEqual(f.iam('create-role'), []);
  assert.equal((await jobs(account({ limit: true }), { githubApp: { appId: '1', keySecret: 'bcl-thanos-key' } })).status, 'created');
  assert.equal((await jobs(account({}), { githubApp: { appId: '1', keySecret: 'thanos-key' } })).status, 'created');
});

test('only a clear no counts as no limit: a failure to ask stops the work', async () => {
  for (const r of [no('NoSuchEntity'), no('AccessDenied')]) assert.equal(await roleLimit('123456789012', async () => r), undefined);
  for (const r of [no('Rate exceeded (Throttling)'), no('Could not connect to the endpoint URL'), no('')]) await assert.rejects(roleLimit('123456789012', async () => r), /nothing was changed; try again/);
});

/** docs/it/aws-access.yaml, with !Ref and the like read as { Ref: ... }. */
function setupFile(): Record<string, any> {
  const yaml = createRequire(new URL('../../portal/package.json', import.meta.url))('yaml');
  const tag = (name: string) => [undefined, 'map', 'seq'].map((collection) => ({ tag: '!' + name, ...(collection ? { collection } : {}), resolve: (v: any) => ({ [name]: collection ? v.toJSON() : v }) }));
  return yaml.parse(readFileSync(new URL('../../docs/it/aws-access.yaml', import.meta.url), 'utf8'), { customTags: ['Ref', 'Sub', 'If', 'Not', 'Equals', 'GetAtt', 'Join'].flatMap(tag) }).Resources;
}

test('the setup file: Thanos may set permissions only on roles with the limit, never on himself, and cannot lift or change it', () => {
  const { Boundary, Jobs } = setupFile();
  assert.equal(Boundary.Properties.ManagedPolicyName, 'bcl-fleet-boundary');
  const all: any[] = Jobs.Properties.Policies[0].PolicyDocument.Statement;
  const said = all.map((s) => (s.If ? s.If[1] : s));
  const list = (x: any) => [x].flat() as string[];
  const gives = said.filter((s) => s.Effect === 'Allow' && list(s.Action).some((a) => /^iam:(\*|(Create|Attach|Put|Delete|Detach|Update).*)$/.test(a)));
  const free = new Set(['iam:DeleteRole', 'iam:CreateServiceLinkedRole']);
  for (const s of gives) {
    if (JSON.stringify(s.Condition?.StringEquals?.['iam:PermissionsBoundary']) === '{"Ref":"Boundary"}') continue;
    for (const a of list(s.Action).filter((x) => /^iam:(\*|(Create|Attach|Put|Delete|Detach|Update).*)$/.test(x))) assert.ok(free.has(a), `${s.Sid}: ${a}`);
  }
  assert.doesNotMatch(JSON.stringify(said.filter((s) => s.Effect === 'Allow')), /iam:\*|DeleteRolePermissionsBoundary|PolicyVersion|iam:DeletePolicy"/);
  assert.match(JSON.stringify(said.find((s) => s.Sid === 'NeverHimself')), /"Deny".*iam:\*.*role\/bcl-fleet-jobs/);
  // What reaches past his own things: containers in any network, other systems' task definitions, buckets of other accounts.
  const limit: any[] = Boundary.Properties.PolicyDocument.Statement.map((s: any) => (s.If ? s.If[1] : s));
  assert.match(JSON.stringify(said.find((s) => s.Sid === 'NoSingleContainers')), /"Deny".*ecs:RunTask/);
  for (const s of [...said, ...limit].filter((x) => x.Effect === 'Allow' && list(x.Resource).includes('*'))) assert.doesNotMatch(JSON.stringify(s.Action), /RegisterTaskDefinition|DeregisterTaskDefinition|ec2:Describe\*/, s.Sid);
  for (const s of [...said, ...limit].filter((x) => x.Effect === 'Allow' && JSON.stringify(x.Resource).includes(':s3:::') && x.Action !== 's3:CreateBucket')) assert.ok(s.Condition?.StringEquals?.['s3:ResourceAccount'], s.Sid);
  for (const [where, what] of [[said, 'ecs:CreateService'], [said, 'elasticloadbalancing:CreateLoadBalancer'], [limit, 'ecs:UpdateService']] as const) assert.ok(where.some((s) => s.Effect === 'Deny' && list(s.Action).includes(what) && JSON.stringify(s.Condition).includes('ProtectedSubnets')), what);
  // The limit itself lets a role neither become another one nor make one.
  assert.doesNotMatch(JSON.stringify(Boundary.Properties.PolicyDocument), /"sts:|"iam:(?!PassRole|PassedToService)|"\*:\*"|"Action":"\*"/);
});

test('the setup file has exactly the trust that the fleet expects, and besides it only the organization', () => {
  const asked = JSON.parse(JSON.stringify(setupFile().Jobs.Properties.AssumeRolePolicyDocument).replaceAll('{"Ref":"OrganizationId"}', '"4242"').replaceAll('{"Ref":"ThanosId"}', '"777"'));
  assert.deepEqual(asked.Statement[0].Condition.StringLike, { 'token.actions.githubusercontent.com:sub': [{ Sub: 'repo:${OrganizationName}/*' }, { Sub: 'repo:${OrganizationName}@${OrganizationId}/*' }] });
  delete asked.Statement[0].Condition.StringLike;
  asked.Statement[0].Principal.Federated = asked.Statement[0].Principal.Federated.If[2].Sub.replace('${AWS::Partition}', 'aws').replace('${AWS::AccountId}', '123456789012');
  assert.deepEqual(asked, awsJobTrust('123456789012', '4242', '777'));
});

test('the limit covers what the roles need', async () => {
  const f = account({ limit: true });
  await jobs(f, { githubApp: { appId: '1', keySecret: 'bcl-key' }, wake: undefined });
  const allowed = setupFile().Boundary.Properties.PolicyDocument.Statement.filter((s: any) => s.Effect === 'Allow').flatMap((s: any) => [s.Action].flat()) as string[];
  const role = (f.iam('put-role-policy').map((c) => JSON.parse(c[c.indexOf('--policy-document') + 1]!)));
  const needed = new Set(role.flatMap((p) => p.Statement.flatMap((s: any) => [s.Action].flat())) as string[]);
  assert.ok(needed.size > 10);
  assert.deepEqual([...needed].filter((a) => !allowed.includes(a)), []);
});
