// Thanos provisioning, deploy records and readiness (#108, #111). Local cloud fake only; no real cloud calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateEnvironment, readDeployment, readEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { resolveCredential } from '../src/credentials.ts';
import { scrub, findSecretKinds } from '../src/secrets.ts';
import { plan, apply, destroy, checkCredential, RealCloudRefused } from '../src/provision.ts';
import { deploy } from '../src/deploy.ts';
import { destroy as destroyLocal } from '../src/provision.ts';
import { readiness } from '../src/readiness.ts';
import { awsTemplate } from '../templates/aws.ts';
import { gcpTerraform } from '../templates/gcp.ts';
import { awsBuildspec, awsImageBuildspec, gcpCloudBuild } from '../src/cicd.ts';
import type { Exec } from '../src/exec.ts';

const SHA = 'a'.repeat(40);
const sample = join(import.meta.dirname, '..', 'sample-product');
const tmp = () => mkdtempSync(join(tmpdir(), 'thanos-test-'));

function envOf(input: Record<string, unknown>): EnvironmentRecord {
  const { record, errors } = validateEnvironment(input);
  assert.deepEqual(errors, []);
  return record!;
}

test('environment records need a credential reference, never a secret value', () => {
  const bad = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'AKIA' + 'ABCDEFGHIJKLMNOP' });
  assert.ok(bad.errors.some((e) => e.includes('secret_rejected')), bad.errors.join('; '));
  assert.ok(!bad.errors.join(' ').includes('ABCDEFGHIJKLMNOP'), 'the secret value is not repeated');
  const value = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'raw-secret-value' });
  assert.ok(value.errors.some((e) => e.includes('credentialRef must be a reference')));
  const ok = envOf({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:thanos/aws-role' });
  assert.equal(ok.credentialRef, 'keymaster:thanos/aws-role');
  assert.ok(validateEnvironment({ product: 'Notes', cloud: 'local', environment: 'test' }).errors.length > 0);
});

test('credential references resolve without exposing values, and missing ones say why', () => {
  const missing = resolveCredential('aws', 'env:THANOS', {});
  assert.equal(missing.ok, false);
  assert.match(missing.reason!, /THANOS_AWS_ACCESS_KEY_ID/);
  const present = resolveCredential('aws', 'env:THANOS', { THANOS_AWS_ACCESS_KEY_ID: 'id', THANOS_AWS_SECRET_ACCESS_KEY: 'value' });
  assert.equal(present.ok, true);
  assert.equal(present.env.AWS_SECRET_ACCESS_KEY, 'value');
  assert.ok(!present.describe.includes('value'));
  assert.deepEqual(resolveCredential('aws', 'aws-profile:thanos').args, ['--profile', 'thanos']);
  assert.deepEqual(resolveCredential('gcp', 'gcp-account:thanos@example.com').args, ['--account', 'thanos@example.com']);
  const km = resolveCredential('aws', 'keymaster:thanos/aws-role');
  assert.equal(km.ok, false);
  assert.equal(km.via, 'keymaster');
  assert.equal(resolveCredential('gcp', 'aws-profile:x').ok, false);
});

test('cloud output is scrubbed of secret-shaped values', () => {
  const s = scrub('key AKIA' + 'ABCDEFGHIJKLMNOP' + ' and ya29.' + 'a'.repeat(30));
  assert.ok(!s.includes('ABCDEFGHIJKLMNOP'));
  assert.ok(!s.includes('a'.repeat(30)));
  assert.deepEqual(findSecretKinds({ a: '-----BEGIN RSA PRIVATE KEY-----' }), ['private-key']);
});

test('AWS and GCP templates describe networking, a database, an image store and hosting, with no password in outputs', () => {
  const aws = awsTemplate(envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' }));
  const types = Object.values(aws.Resources as Record<string, { Type: string }>).map((r) => r.Type);
  for (const t of ['AWS::EC2::VPC', 'AWS::EC2::SecurityGroup', 'AWS::RDS::DBInstance', 'AWS::ECR::Repository', 'AWS::ECS::Service', 'AWS::SecretsManager::Secret']) assert.ok(types.includes(t), t);
  const db = (aws.Resources as Record<string, { Properties: Record<string, unknown> }>).Database!;
  assert.equal(db.Properties.PubliclyAccessible, false);
  assert.match(JSON.stringify(db.Properties.MasterUserPassword), /resolve:secretsmanager/);
  assert.ok(!JSON.stringify(aws.Outputs).toLowerCase().includes('password":{"value'));
  const gcp = gcpTerraform(envOf({ product: 'shop', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }));
  for (const r of ['google_sql_database_instance', 'google_vpc_access_connector', 'google_artifact_registry_repository', 'google_cloud_run_v2_service', 'google_secret_manager_secret']) assert.ok(gcp.includes(r), r);
  assert.ok(gcp.includes('/cloudsql/${google_sql_database_instance.db.connection_name}'));
  // Google refuses a connector without an upper limit; Terraform's own check does not see that.
  assert.match(gcp, /"google_vpc_access_connector" "connector" \{[^}]*machine_type\s+= "e2-micro"\n\s+min_instances = 2\n\s+max_instances = 3\n/);
  assert.ok(!/password\s*=\s*"[^r]/.test(gcp), 'no literal password');
});

test('CI/CD definitions build the commit, deploy through Thanos and keep the deployment record', () => {
  const awsEnv = envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  // AWS: the build job builds the exact commit; the deploy job deploys that finished build through Thanos.
  assert.match(awsImageBuildspec(awsEnv), /docker build -t bcl-image:\$CODEBUILD_RESOLVED_SOURCE_VERSION \./);
  const aws = awsBuildspec(awsEnv);
  assert.match(aws, /thanos\/cli\.ts deploy-build --product shop --build-id "\$BCL_BUILD_ID" --build-project bcl-shop-test-build/);
  assert.match(aws, /deployments\/test\.json/);
  const gcp = gcpCloudBuild(envOf({ product: 'shop', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }));
  assert.match(gcp, /thanos\/cli\.ts deploy --product shop --sha \$COMMIT_SHA/);
  assert.match(gcp, /cloudsdktool\/cloud-sdk/, 'the deploy step has gcloud');
  assert.doesNotMatch(gcp, /\|\| true/, 'a missing state bucket is not ignored');
  assert.match(gcp, /deployments\/test\.json/);
});

test('real cloud apply and destroy refuse without --allow-real-cloud', async () => {
  const dir = tmp();
  const env = envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const noCalls: Exec = async () => { throw new Error('no cloud call expected'); };
  await assert.rejects(apply(dir, env, {}, noCalls), RealCloudRefused);
  await assert.rejects(destroy(dir, env, {}, noCalls), RealCloudRefused);
});

test('plan on AWS without a reachable credential validates the template locally and creates nothing', async () => {
  const dir = tmp();
  const env = envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'env:NOPE' });
  const p = await plan(dir, env);
  assert.equal(p.mode, 'dry-run');
  assert.equal(p.credential.status, 'not-reachable');
  assert.ok(p.changes.length >= 15);
  assert.ok(existsSync(p.templateFile!));
});

test('credential check reports the cloud identity, and a wrong account is not reachable', async () => {
  const env = envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const fake = (account: string): Exec => async () => ({ code: 0, stdout: JSON.stringify({ Account: account, Arn: `arn:aws:sts::${account}:assumed-role/thanos/x` }), stderr: '', missing: false });
  assert.equal((await checkCredential(env, fake('123456789012'))).status, 'reachable');
  const wrong = await checkCredential(env, fake('210987654321'));
  assert.equal(wrong.status, 'not-reachable');
  assert.match(wrong.detail, /not the environment's account/);
  const refused: Exec = async () => ({ code: 255, stdout: '', stderr: 'InvalidClientTokenId', missing: false });
  assert.equal((await checkCredential(env, refused)).status, 'not-reachable');
});

test('local: plan, apply, deploy records the test environment URL; failed deploys are recorded as failed', async () => {
  const dir = tmp();
  const env = envOf({ product: 'notes', cloud: 'local', environment: 'test' });
  const before = await plan(dir, env);
  assert.ok(before.changes.every((c) => c.action === 'create'));
  const early = await deploy({ stateDir: dir, env, sha: SHA, buildDir: sample });
  assert.equal(early.status, 'failed');
  assert.match(early.reason!, /not created/);
  await apply(dir, env);
  const again = await plan(dir, env);
  assert.ok(again.changes.every((c) => c.action === 'no change'));
  try {
    const d = await deploy({ stateDir: dir, env, sha: SHA, pr: 7, buildDir: sample });
    assert.equal(d.status, 'deployed', d.reason);
    assert.match(d.url!, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(d.via, 'local');
    assert.equal(d.database?.reachable, true);
    const health = await (await fetch(new URL('/health', d.url!))).json() as { sha: string };
    assert.equal(health.sha, SHA);
    const rec = await readDeployment(dir, 'notes', 'test');
    assert.equal(rec?.sha, SHA);
    assert.equal(rec?.pr, 7);
    const bad = await deploy({ stateDir: dir, env, sha: 'b'.repeat(40), buildDir: join(dir, 'missing') });
    assert.equal(bad.status, 'failed');
    assert.equal((await readDeployment(dir, 'notes', 'test'))?.status, 'failed');
  } finally {
    await destroyLocal(dir, env);
  }
});

test('readiness is honest: not configured, not reachable, ready; Tessa not set up until setup ran', async () => {
  const dir = tmp();
  let items = await readiness(dir, 'notes');
  assert.equal(items[0]!.state, 'not-configured');
  assert.equal(items[1]!.state, 'not-set-up');
  const none = await readiness(dir);
  assert.equal(none[0]!.state, 'not-checked');
  const env = envOf({ product: 'notes', cloud: 'local', environment: 'test' });
  const { writeEnvironment } = await import('../src/record.ts');
  await writeEnvironment(dir, env);
  items = await readiness(dir, 'notes');
  assert.equal(items[0]!.state, 'ready');
  const { thanosReadiness } = await import('../src/readiness.ts');
  const nr = await thanosReadiness(dir, 'notes', async () => ({ status: 'not-reachable', detail: 'refused' }));
  assert.equal(nr.state, 'not-reachable');
  assert.match(nr.detail, /cannot create infrastructure/);
});

test('review #116: records changed on disk cannot point outside the state directory', async () => {
  const dir = tmp();
  void 0;
  mkdirSync(join(dir, 'environments'), { recursive: true });
  writeFileSync(join(dir, 'environments', 'trav.json'), JSON.stringify({ product: 'trav', cloud: 'local', account: 'local', region: 'local', environment: 'x/../../../..', credentialRef: 'local', stack: 'database-website', updatedAt: '' }));
  await assert.rejects(readEnvironment(dir, 'trav'), /not a lowercase slug/);
  await assert.rejects(readEnvironment(dir, 'x/../trav'), /lowercase slug/);
  assert.ok(validateEnvironment({ product: 'shop', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'aws-profile:x' }).errors.some((e) => /not a gcp credential/.test(e)));
});

test('review #116: GCP gives each product its own connector range, a runtime identity that can read the password, and a state bucket; AWS creates the state bucket', () => {
  const a = gcpTerraform(envOf({ product: 'shop', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }));
  const b = gcpTerraform(envOf({ product: 'blog', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }));
  const range = (t: string) => /ip_cidr_range = "([^"]+)"/.exec(t)![1];
  assert.notEqual(range(a), range(b));
  assert.match(a, /roles\/secretmanager\.secretAccessor/);
  assert.match(a, /roles\/cloudsql\.client/);
  assert.match(a, /google_storage_bucket" "fleet_state/);
  assert.match(a, /deletion_policy\s+= "ABANDON"/);
  const aws = awsTemplate(envOf({ product: 'shop', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' }));
  const bucket = (aws.Resources as Record<string, { Type: string; Properties: { BucketName: string } }>).StateBucket!;
  assert.equal(bucket.Type, 'AWS::S3::Bucket');
  assert.equal(bucket.Properties.BucketName, 'bcl-shop-test-fleet-state');
});
