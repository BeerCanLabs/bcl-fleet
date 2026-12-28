// Epic 4 demo "Use credentials held in Keymaster" (docs/thanos-environments.md, "Credentials held in Keymaster").
// A local stand-in for the factory harness delivers the Keymaster credential into the environment of the Thanos command,
// and fake aws and gcloud programs stand in for the clouds. No real cloud credential or cloud is used.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { switchedOn } from './switched-on.ts';

const cli = join(import.meta.dirname, '..', 'cli.ts');
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'thanos-keymaster-')); switchedOn(join(dir, 'state'), ['pantry-list', 'pantry-gcp']); return dir; };

// Fake values, not real credentials, and not shaped like a known secret format.
const AWS_ID = 'fakekeyid-for-thanos';
const AWS_SECRET = 'fake-aws-secret-held-in-keymaster-7Q';
const ROLE = 'arn:aws:iam::123456789012:role/thanos-pantry';
const TEMP = { AccessKeyId: 'faketempkeyid-for-thanos', SecretAccessKey: 'fake-temporary-secret-from-sts-3K', SessionToken: 'fake-session-token-from-sts-5W-0123456789' };
const GCP_TOKEN = 'fake-gcp-access-token-held-in-keymaster-9Z';

function fakeClouds(dir: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'aws'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, 'aws ' + process.argv.slice(2).join(' ') + ' id=' + (process.env.AWS_ACCESS_KEY_ID || '') + ' delivered=' + ('AWS_ROLE' in process.env) + '\\n');
const is = (k) => process.env.AWS_ACCESS_KEY_ID === k.id && process.env.AWS_SECRET_ACCESS_KEY === k.secret && (process.env.AWS_SESSION_TOKEN || '') === k.token;
if (process.argv[2] === 'sts' && process.argv[3] === 'assume-role') {
  if (!is({ id: ${JSON.stringify(AWS_ID)}, secret: ${JSON.stringify(AWS_SECRET)}, token: '' }) && process.env.AWS_PROFILE !== 'machine-that-may-assume') { console.error('An error occurred (AccessDenied) when calling the AssumeRole operation'); process.exit(254); }
  console.log(JSON.stringify({ Credentials: { ...${JSON.stringify(TEMP)}, Expiration: new Date(Date.now() + 3600000).toISOString() } }));
  process.exit(0);
}
if (process.argv[2] === 'sts' && process.argv[3] === 'get-caller-identity') {
  if (is(${JSON.stringify({ id: TEMP.AccessKeyId, secret: TEMP.SecretAccessKey, token: TEMP.SessionToken })})) {
    if (process.env.FAKE_ECHO_SECRET) { console.error('InvalidClientTokenId: bad key ' + process.env.AWS_SECRET_ACCESS_KEY + ' id ' + process.env.AWS_ACCESS_KEY_ID); process.exit(255); }
    console.log(JSON.stringify({ UserId: 'AIDAFAKE', Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/thanos-pantry/bcl-thanos' }));
    process.exit(0);
  }
  console.error('Unable to locate credentials');
  process.exit(253);
}
console.error('fake aws: unsupported ' + process.argv.slice(2).join(' '));
process.exit(252);
`);
  writeFileSync(join(bin, 'gcloud'), `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, 'gcloud ' + a.join(' ') + ' token=' + (process.env.CLOUDSDK_AUTH_ACCESS_TOKEN ? 'set' : '') + '\\n');
if (a[0] === 'auth' && a[1] === 'list') { process.exit(0); }
if (a[0] === 'projects' && a[1] === 'describe') {
  if (process.env.CLOUDSDK_AUTH_ACCESS_TOKEN === ${JSON.stringify(GCP_TOKEN)} && a[2] === 'my-project-1') { console.log('my-project-1'); process.exit(0); }
  console.error('ERROR: (gcloud.projects.describe) Request had invalid authentication credentials.');
  process.exit(1);
}
process.exit(2);
`);
  chmodSync(join(bin, 'aws'), 0o755);
  chmodSync(join(bin, 'gcloud'), 0o755);
  return bin;
}

interface Run { code: number; out: string; err: string }
function thanos(dir: string, bin: string, args: string[], extra: Record<string, string> = {}): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin + ':' + process.env.PATH, FAKE_LOG: join(dir, 'fake.log'), ...extra };
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_ROLE', 'aws-role', 'GCP', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_AUTH_ACCESS_TOKEN']) if (!(k in extra)) delete env[k];
  const r = spawnSync(process.execPath, [cli, ...args, '--state-dir', join(dir, 'state')], { env, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function recordEnv(dir: string, bin: string, product: string, cloud: 'aws' | 'gcp', ref: string) {
  const r = thanos(dir, bin, ['env', 'set', '--product', product, '--cloud', cloud, '--account', cloud === 'aws' ? '123456789012' : 'my-project-1', '--region', cloud === 'aws' ? 'us-east-1' : 'us-central1', '--environment', 'test', '--credential-ref', ref, ...(cloud === 'aws' ? ['--allow-from', '203.0.113.7'] : [])]);
  assert.equal(r.code, 0, r.err);
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...allFiles(p)); else out.push(p);
  }
  return out;
}

function assertNoSecretAnywhere(dir: string, ...outputs: string[]) {
  for (const v of [AWS_SECRET, GCP_TOKEN, TEMP.SecretAccessKey, TEMP.SessionToken]) {
    for (const o of outputs) assert.ok(!o.includes(v), 'a secret value was printed');
    for (const f of allFiles(join(dir, 'state'))) assert.ok(!readFileSync(f, 'utf8').includes(v), 'a secret value was written to ' + f);
  }
}

const awsValue = JSON.stringify({ role_arn: ROLE, aws_access_key_id: AWS_ID, aws_secret_access_key: AWS_SECRET });

test('AWS: thanos check resolves a keymaster: reference delivered by the factory harness and the cloud accepts it', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const c = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: awsValue });
  assert.equal(c.code, 0, c.out + c.err);
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'reachable');
  assert.match(j.detail, /keymaster:thanos\/aws-role/);
  const calls = readFileSync(join(dir, 'fake.log'), 'utf8').trim().split('\n');
  assert.deepEqual(calls.map((l) => [/assume-role/.test(l), / id=(\S*)/.exec(l)![1], / delivered=(\S*)/.exec(l)![1]]), [[true, AWS_ID, 'false'], [false, TEMP.AccessKeyId, 'false']], 'the stored keys only assume the role; everything else uses the temporary ones');
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-list'], { AWS_ROLE: awsValue });
  const items = JSON.parse(ready.out);
  assert.equal(items[0].stateLabel, 'Ready');
  // Delivered under both names: neither goes on to another program.
  const both = spawnSync(process.execPath, [cli, 'check', '--product', 'pantry-list', '--state-dir', join(dir, 'state')], { env: { PATH: bin + ':' + process.env.PATH, FAKE_LOG: join(dir, 'fake.log'), HOME: dir, 'aws-role': awsValue, AWS_ROLE: awsValue }, encoding: 'utf8' });
  assert.equal(JSON.parse(both.stdout).status, 'reachable', both.stdout + both.stderr);
  assert.doesNotMatch(readFileSync(join(dir, 'fake.log'), 'utf8'), /delivered=true/);
  // delivered under the name as written
  const c2 = thanos(dir, bin, ['check', '--product', 'pantry-list'], { 'aws-role': awsValue });
  assert.equal(JSON.parse(c2.out).status, 'reachable', c2.out);
  assertNoSecretAnywhere(dir, c.out, c.err, ready.out, ready.err, c2.out, c2.err);
});

test('AWS: a keymaster: reference the harness did not deliver is Not reachable with a reason, never Not checked', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const c = thanos(dir, bin, ['check', '--product', 'pantry-list']);
  assert.equal(c.code, 1);
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'not-reachable');
  assert.match(j.detail, /did not deliver/);
  assert.match(j.detail, /AWS_ROLE/);
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-list']);
  const items = JSON.parse(ready.out);
  assert.equal(items[0].stateLabel, 'Not reachable');
  assert.notEqual(items[0].stateLabel, 'Not checked');
});

test('AWS: a role alone is assumed with the identity of the machine, which is used for nothing else', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const value = JSON.stringify({ role_arn: ROLE, external_id: 'pantry-7' });
  const c = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: value, AWS_PROFILE: 'machine-that-may-assume' });
  assert.equal(JSON.parse(c.out).status, 'reachable', c.out + c.err);
  const calls = readFileSync(join(dir, 'fake.log'), 'utf8');
  assert.match(calls, new RegExp(`assume-role --role-arn ${ROLE} .*--duration-seconds 3600 --external-id pantry-7 `));
  // The machine may not: said plainly, and its own identity is not used instead.
  const no = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: value, AWS_PROFILE: 'other' });
  assert.equal(JSON.parse(no.out).status, 'not-reachable');
  assert.match(JSON.parse(no.out).detail, /could not be assumed: .*AccessDenied/);
  assert.equal(readFileSync(join(dir, 'fake.log'), 'utf8').match(/get-caller-identity/g)!.length, 1);
});

test('AWS: stored keys that do not expire are refused with what to store instead; temporary ones are used as they are', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const lasting = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: JSON.stringify({ aws_access_key_id: AWS_ID, aws_secret_access_key: AWS_SECRET }) });
  assert.equal(JSON.parse(lasting.out).status, 'not-reachable');
  assert.match(JSON.parse(lasting.out).detail, /do not expire.*role_arn/);
  const temporary = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: JSON.stringify({ aws_access_key_id: TEMP.AccessKeyId, aws_secret_access_key: TEMP.SecretAccessKey, aws_session_token: TEMP.SessionToken }) });
  assert.equal(JSON.parse(temporary.out).status, 'reachable', temporary.out);
  for (const role_arn of ['arn:aws:iam::123456789012:user/x', '--profile', 7]) {
    const bad = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: JSON.stringify({ role_arn }) });
    assert.match(JSON.parse(bad.out).detail, /role_arn is not the ARN/);
  }
  // The sign-in service of the role's own part of AWS is asked.
  thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: JSON.stringify({ role_arn: 'arn:aws-us-gov:iam::123456789012:role/x' }), AWS_PROFILE: 'machine-that-may-assume' });
  assert.match(readFileSync(join(dir, 'fake.log'), 'utf8'), /assume-role --role-arn arn:aws-us-gov:\S+ .*--region us-gov-west-1/);
  assertNoSecretAnywhere(dir, lasting.out, lasting.err, temporary.out, temporary.err);
});

test('AWS: a delivered value that is not AWS keys is Not reachable and the value is not repeated', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const c = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: 'not-json-' + AWS_SECRET });
  assert.equal(c.code, 1);
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'not-reachable');
  assert.match(j.detail, /aws_access_key_id/);
  assertNoSecretAnywhere(dir, c.out, c.err);
});

test('AWS: a credential the cloud refuses is Not reachable, and a refused value echoed by the cloud is redacted', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-list', 'aws', 'keymaster:thanos/aws-role');
  const c = thanos(dir, bin, ['check', '--product', 'pantry-list'], { AWS_ROLE: awsValue, FAKE_ECHO_SECRET: '1' });
  assert.equal(c.code, 1);
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'not-reachable');
  assert.match(j.detail, /AWS refused/);
  assert.match(j.detail, /\[redacted\]/);
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-list'], { AWS_ROLE: awsValue, FAKE_ECHO_SECRET: '1' });
  assert.equal(JSON.parse(ready.out)[0].stateLabel, 'Not reachable');
  assertNoSecretAnywhere(dir, c.out, c.err, ready.out, ready.err);
});

test('GCP: thanos check resolves a keymaster: reference delivered as an access token, and reports not delivered as Not reachable', () => {
  const dir = tmp(); const bin = fakeClouds(dir);
  recordEnv(dir, bin, 'pantry-gcp', 'gcp', 'keymaster:thanos/gcp');
  const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: GCP_TOKEN });
  assert.equal(c.code, 0, c.out + c.err);
  assert.equal(JSON.parse(c.out).status, 'reachable');
  const j = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: JSON.stringify({ access_token: GCP_TOKEN }) });
  assert.equal(JSON.parse(j.out).status, 'reachable', j.out);
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-gcp'], { GCP: GCP_TOKEN });
  assert.equal(JSON.parse(ready.out)[0].stateLabel, 'Ready');
  const none = thanos(dir, bin, ['check', '--product', 'pantry-gcp']);
  assert.equal(JSON.parse(none.out).status, 'not-reachable');
  const bad = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: 'wrong-' + GCP_TOKEN + '-x' });
  assert.equal(JSON.parse(bad.out).status, 'not-reachable');
  assert.match(JSON.parse(bad.out).detail, /GCP refused/);
  assertNoSecretAnywhere(dir, c.out, c.err, j.out, j.err, ready.out, ready.err, none.out, none.err, bad.out, bad.err);
});
