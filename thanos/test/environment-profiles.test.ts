// Who may reach a test environment on AWS, and the production profile (docs/thanos-environments.md section 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy } from '../src/deploy.ts';
import type { Exec } from '../src/exec.ts';
import { previewUp } from '../src/previews.ts';
import { apply, destroy, plan } from '../src/provision.ts';
import { addressRange, readInfra, validateEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { awsTemplate } from '../templates/aws.ts';
import { gcpTerraform } from '../templates/gcp.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'thanos-profile-'));
const env = (over: Record<string, unknown> = {}): EnvironmentRecord => {
  const { record, errors } = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', ...over });
  assert.deepEqual(errors, []);
  return record!;
};
const gcp = (over: Record<string, unknown> = {}) => env({ cloud: 'gcp', account: 'my-project-1', region: 'us-central1', credentialRef: 'gcp-default', ...over });
const real = { allowRealCloud: true };
const resources = (e: EnvironmentRecord, opts = {}) => awsTemplate(e, opts).Resources as Record<string, any>;

function cloud() {
  const calls: string[] = [];
  const templates: Array<Record<string, any>> = [];
  const exec: Exec = async (cmd, args) => {
    const a = args.join(' ');
    calls.push(`${cmd} ${a}`);
    const ok = (stdout = '{}') => ({ code: 0, stdout, stderr: '', missing: false });
    if (a.startsWith('sts')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('cloudformation describe-stacks')) return templates.length ? ok(JSON.stringify({ Stacks: [{ StackName: 'bcl-notes-test', StackStatus: 'CREATE_COMPLETE', Tags: [{ Key: 'bcl:owner', Value: 'notes/test' }] }] })) : { code: 255, stdout: '', stderr: 'Stack does not exist', missing: false };
    if (a.startsWith('cloudformation deploy')) templates.push(JSON.parse(readFileSync(args[args.indexOf('--template-file') + 1]!, 'utf8')));
    return ok(a.includes('describe-stack-resources') ? '{"StackResources":[]}' : '{}');
  };
  return { calls, templates, exec };
}

test('AWS: with no allowed addresses, apply refuses before asking the cloud, plan says so, and nothing opens to everyone', async () => {
  const c = cloud();
  await assert.rejects(apply(tmp(), env(), real, c.exec), /no addresses may reach notes\/test yet.*does not open it to everyone.*--allow-from/s);
  assert.deepEqual(c.calls, []);
  const p = await plan(tmp(), env(), c.exec);
  assert.equal(p.failed, true);
  assert.match(p.notes.at(-1)!, /apply would refuse: no addresses/);
  assert.deepEqual(resources(env()).AppSecurityGroup.Properties.SecurityGroupIngress, []);
});

test('AWS: only the allowed addresses are let in, and each is a range AWS keeps as written', async () => {
  const e = env({ allowedFrom: '203.0.113.7, 198.51.100.99/24,203.0.113.7/32' });
  assert.deepEqual(e.allowedFrom, ['203.0.113.7/32', '198.51.100.0/24']);
  const c = cloud();
  await apply(tmp(), e, real, c.exec);
  assert.deepEqual(c.templates[0]!.Resources.AppSecurityGroup.Properties.SecurityGroupIngress.map((r: any) => r.CidrIp), e.allowedFrom);
  for (const bad of ['0.0.0.0/0', '0.0.0.0/1', '128.0.0.0/1', '10.0.0.0/7', '1.2.3', '1.2.3.256', '::/0', '1.2.3.4/33', 'anywhere']) assert.equal(addressRange(bad), undefined, bad);
  assert.match(validateEnvironment({ ...e, allowedFrom: ['203.0.113.7', '0.0.0.0/0'] }).errors.join(), /no wider than \/8/);
  assert.match(validateEnvironment({ ...gcp(), allowedFrom: '203.0.113.7' }).errors.join(), /only be set for an AWS environment/);
});

test('the production profile protects the database; a test environment is made as before', () => {
  const from = { allowedFrom: '203.0.113.7' };
  const [test_, prod] = [resources(env(from)).Database, resources(env({ ...from, profile: 'production' })).Database];
  assert.deepEqual([test_.DeletionPolicy, test_.UpdateReplacePolicy, test_.Properties.DeletionProtection, test_.Properties.BackupRetentionPeriod], ['Delete', undefined, false, 1]);
  assert.deepEqual([prod.DeletionPolicy, prod.UpdateReplacePolicy, prod.Properties.DeletionProtection, prod.Properties.BackupRetentionPeriod], ['Snapshot', 'Snapshot', true, 14]);
  assert.deepEqual(awsTemplate(env({ ...from, profile: 'test' })), awsTemplate(env(from)));
  // Everything but the database is the same in both.
  const rest = (e: EnvironmentRecord) => ({ ...resources(e), Database: null });
  assert.deepEqual(rest(env({ ...from, profile: 'production' })), rest(env(from)));
  const [g, gp] = [gcpTerraform(gcp()), gcpTerraform(gcp({ profile: 'production' }))];
  assert.match(g, /backup_configuration \{ enabled = false \}/);
  assert.doesNotMatch(g, /deletion_protection_enabled|deletion_protection\s*= true/);
  assert.match(gp, /deletion_protection = true[\s\S]*deletion_protection_enabled = true[\s\S]*point_in_time_recovery_enabled = true[\s\S]*retained_backups = 14/);
});

test('a production environment is destroyed only after its protection was turned off, and a later apply turns it on again', async () => {
  const dir = tmp();
  const c = cloud();
  const e = env({ allowedFrom: '203.0.113.7', profile: 'production' });
  await apply(dir, e, real, c.exec);
  await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion.*--allow-delete.*final snapshot/s);
  assert.equal(c.calls.some((x) => /delete-stack|s3 rm/.test(x)), false);
  await apply(dir, e, { ...real, allowDelete: true }, c.exec);
  assert.deepEqual([c.templates[1]!.Resources.Database.DeletionPolicy, c.templates[1]!.Resources.Database.Properties.DeletionProtection], ['Snapshot', false]);
  await apply(dir, e, real, c.exec);
  assert.equal((await readInfra(dir, 'notes', 'test'))?.deletable, undefined);
  await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion/);
  await apply(dir, e, { ...real, allowDelete: true }, c.exec);
  await destroy(dir, e, real, c.exec);
  assert.equal(await readInfra(dir, 'notes', 'test'), undefined);
  await assert.rejects(apply(dir, env({ allowedFrom: '203.0.113.7' }), { ...real, allowDelete: true }, c.exec), /only for an environment with the production profile/);
});

test('a production environment gets no pull request and no preview', async () => {
  const e = env({ allowedFrom: '203.0.113.7', profile: 'production' });
  await assert.rejects(deploy({ stateDir: tmp(), env: e, sha: 'a'.repeat(40), pr: 7, image: 'x', ...real }, cloud().exec), /production environment; a pull request is tested in a test environment/);
  await assert.rejects(previewUp({ stateDir: tmp(), env: e, pr: 7, sha: 'a'.repeat(40), ...real }, cloud().exec), /previews belong to a test environment/);
});

test('env set keeps the addresses and the profile it is not given, and never turns existing production into test', async () => {
  const dir = tmp();
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const args = ['env', 'set', '--state-dir', dir, '--product', 'notes', '--cloud', 'aws', '--account', '123456789012', '--region', 'us-east-1', '--environment', 'test', '--credential-ref', 'aws-default'];
  const set = (...more: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args, ...more], { encoding: 'utf8' })) as { recorded: EnvironmentRecord; note?: string };
  assert.match(set().note!, /no addresses may reach/);
  assert.equal(set('--allow-from', '203.0.113.7', '--profile', 'production').note, undefined);
  const again = set().recorded;
  assert.deepEqual([again.allowedFrom, again.profile], [['203.0.113.7/32'], 'production']);
  await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: 'x', status: 'ready' });
  const refused = spawnSync(process.execPath, [cli, ...args, '--profile', 'test'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /keeps the production profile/);
});
