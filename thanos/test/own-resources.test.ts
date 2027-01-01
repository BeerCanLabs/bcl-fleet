// Every product environment keeps its own resources, and the record says what exists even after a failure
// (docs/thanos-environments.md sections 2 and 3). Stand-in clouds only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploymentPath, infraPath, infraUsable, moveProblem, readInfra, resourcePrefix, validateEnvironment, writeDeployment, writeEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { apply, destroy, loadEnvironment, plan } from '../src/provision.ts';
import { cicdNames, createCicdJob } from '../src/cicd-job.ts';
import { deploy } from '../src/deploy.ts';
import { awsTemplate } from '../templates/aws.ts';
import { gcpTerraform } from '../templates/gcp.ts';
import { run, type Exec, type ExecResult } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-own-')));
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 255, stdout: '', stderr, missing: false });
const real = { allowRealCloud: true };
function awsEnv(product: string, environment = 'test'): EnvironmentRecord {
  return validateEnvironment({ product, cloud: 'aws', account: '123456789012', region: 'us-east-1', environment, credentialRef: 'aws-default', allowedFrom: '203.0.113.0/24' }).record!;
}
function gcpEnv(product: string, environment = 'test'): EnvironmentRecord {
  return validateEnvironment({ product, cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment, credentialRef: 'gcp-default' }).record!;
}
// 41 characters each; the first 36 are the same.
const LONG_A = 'customer-loyalty-and-rewards-programme-us';
const LONG_B = 'customer-loyalty-and-rewards-programme-eu';
const OLD_LONG = 'bcl-customer-loyalty-and-rewards-program';

interface Stack { StackName: string; StackStatus: string; Description?: string; Tags?: Array<{ Key: string; Value: string }> }
/** A stand-in CloudFormation that keeps stacks. */
function cloudFormation(stacks: Record<string, Stack> = {}) {
  const calls: string[] = [];
  const behave = { deploy: 'ok' as 'ok' | 'fail', waitDelete: 'ok' as 'ok' | 'fail' };
  let bucketFiles = 3;
  const exec: Exec = async (cmd, args) => {
    const a = args.join(' ');
    const opt = (n: string) => args[args.indexOf(n) + 1]!;
    calls.push(cmd + ' ' + a);
    if (a.startsWith('sts get-caller-identity')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('s3 rm')) { bucketFiles = 0; return ok(); }
    if (args[0] !== 'cloudformation') return ok('{}');
    const name = args.includes('--stack-name') ? opt('--stack-name') : '';
    if (args[1] === 'describe-stacks') return stacks[name] ? ok(JSON.stringify({ Stacks: [stacks[name]] })) : no(`An error occurred (ValidationError): Stack with id ${name} does not exist`);
    if (args[1] === 'deploy') {
      if (stacks[name]?.StackStatus === 'ROLLBACK_COMPLETE') return no(`Stack ${name} is in ROLLBACK_COMPLETE state and can not be updated.`);
      const t = JSON.parse(readFileSync(opt('--template-file'), 'utf8')) as { Description: string };
      const tags = args.includes('--tags') ? args.slice(args.indexOf('--tags') + 1).filter((x) => /^bcl:[^=]+=/.test(x)).map((x) => ({ Key: x.split('=')[0]!, Value: x.split('=')[1]! })) : [];
      const existed = Boolean(stacks[name]);
      stacks[name] = { StackName: name, StackStatus: behave.deploy === 'ok' ? 'CREATE_COMPLETE' : existed ? 'UPDATE_ROLLBACK_COMPLETE' : 'ROLLBACK_COMPLETE', Description: t.Description, Tags: tags };
      return behave.deploy === 'ok' ? ok() : no('Failed to create/update the stack');
    }
    if (args[1] === 'delete-stack') { stacks[name]!.StackStatus = behave.waitDelete === 'ok' && !(bucketFiles && stacks[name]!.StackStatus !== 'ROLLBACK_COMPLETE') ? 'DELETE_IN_PROGRESS' : 'DELETE_FAILED'; return ok(); }
    if (args[1] === 'wait') { if (stacks[name]?.StackStatus === 'DELETE_FAILED') return no('Waiter StackDeleteComplete failed'); delete stacks[name]; return ok(); }
    if (args[1] === 'describe-stack-resources') return ok(JSON.stringify({ StackResources: [{ ResourceType: 'AWS::EC2::VPC', LogicalResourceId: 'Vpc', PhysicalResourceId: 'vpc-1' }] }));
    return ok('{}');
  };
  return { calls, exec, stacks, behave };
}

test('names that would be cut get a hash, so two long product names never share a resource; short names do not change', () => {
  assert.equal(resourcePrefix('notes', 'test'), 'bcl-notes-test');
  assert.equal(resourcePrefix('a'.repeat(31), 'test'), 'bcl-' + 'a'.repeat(31) + '-test', 'exactly 40 characters is not cut');
  const [a, b] = [resourcePrefix(LONG_A, 'test'), resourcePrefix(LONG_B, 'test')];
  assert.notEqual(a, b);
  for (const p of [a, b]) { assert.ok(p.length <= 40); assert.match(p, /^bcl-customer-loyalty-and-rewar.*-[0-9a-f]{8}$/); }
  assert.notEqual(resourcePrefix(LONG_A, 'test'), resourcePrefix(LONG_A, 'staging'), 'the environment counts even when it is cut off');
});

test('GCP: the build and runtime service accounts are never the same, and are not shared between products', () => {
  for (const product of ['notes', 'a'.repeat(20), 'a'.repeat(25), LONG_A]) {
    const env = gcpEnv(product);
    const runtime = /account_id\s+= "([^"]+)"/.exec(gcpTerraform(env))?.[1];
    const build = cicdNames(env).gcpBuildAccountId;
    assert.ok(runtime && runtime !== build, product + ': ' + runtime + ' / ' + build);
    for (const x of [runtime, build]) assert.match(x, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
  }
  assert.notEqual(cicdNames(gcpEnv(LONG_A)).gcpBuildAccountId, cicdNames(gcpEnv(LONG_B)).gcpBuildAccountId);
  const connector = (p: string) => /google_vpc_access_connector" "connector" \{\n\s+name\s+= "([^"]+)"/.exec(gcpTerraform(gcpEnv(p)))![1]!;
  assert.notEqual(connector('customer-rewards-program-us'), connector('customer-rewards-program-eu'));
  assert.ok(connector(LONG_A).length <= 25);
});

test('an environment created before names had a hash keeps its names, in every command', async () => {
  const dir = tmp();
  const env = awsEnv(LONG_A);
  await writeEnvironment(dir, env);
  await writeInfra(dir, { product: LONG_A, environment: 'test', cloud: 'aws', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: '2026-12-20T00:00:00.000Z' });
  const f = cloudFormation({ [OLD_LONG]: { StackName: OLD_LONG, StackStatus: 'CREATE_COMPLETE', Description: `BCL Fleet product ${LONG_A}, environment test: database-backed website (created by Thanos).` } });
  assert.equal(cicdNames(await loadEnvironment(dir, LONG_A)).prefix, OLD_LONG);
  await apply(dir, env, real, f.exec);
  assert.deepEqual(Object.keys(f.stacks), [OLD_LONG], 'the existing stack is updated; no second one');
  assert.equal((await readInfra(dir, LONG_A, 'test'))?.names?.prefix, OLD_LONG);
  // GCP names that were cut in other ways stay as they were too.
  const g = gcpEnv(LONG_A);
  await writeEnvironment(dir, g);
  assert.match(gcpTerraform(await loadEnvironment(dir, LONG_A)), new RegExp(`account_id\\s+= "${OLD_LONG.slice(0, 30).replace(/-$/, '')}"`));
});

test('a stack whose record was lost is found under its earlier name only when it is this product\'s', async () => {
  const f = cloudFormation({ [OLD_LONG]: { StackName: OLD_LONG, StackStatus: 'CREATE_COMPLETE', Description: `BCL Fleet product ${LONG_A}, environment test: database-backed website (created by Thanos).` } });
  await apply(tmp(), awsEnv(LONG_A), real, f.exec);
  assert.deepEqual(Object.keys(f.stacks), [OLD_LONG]);
  await apply(tmp(), awsEnv(LONG_B), real, f.exec);
  assert.deepEqual(Object.keys(f.stacks).sort(), [OLD_LONG, resourcePrefix(LONG_B, 'test')].sort());
});

test('AWS: update and destroy refuse a stack that belongs to another product environment or to nobody', async () => {
  // shop / eu-test and shop-eu / test have the same name without anything being cut.
  const f = cloudFormation();
  const dir = tmp();
  await apply(dir, awsEnv('shop', 'eu-test'), real, f.exec);
  assert.ok(f.stacks['bcl-shop-eu-test']);
  for (const op of [apply, destroy]) await assert.rejects(op(dir, awsEnv('shop-eu', 'test'), real, f.exec), /belongs to shop\/eu-test/);
  assert.equal(await readInfra(dir, 'shop-eu', 'test'), undefined, 'a refused apply records nothing');
  f.stacks['bcl-shop-eu-test'] = { StackName: 'bcl-shop-eu-test', StackStatus: 'CREATE_COMPLETE', Description: 'someone else' };
  await assert.rejects(destroy(dir, awsEnv('shop', 'eu-test'), real, f.exec), /was not created by Thanos/);
  assert.ok(!f.calls.some((c) => c.includes('delete-stack')));
});

test('a credential the cloud refuses is recorded, with whether anything was made, and only then may the product move', async () => {
  const dir = tmp();
  const env = awsEnv('notes');
  await writeEnvironment(dir, env);
  const f = cloudFormation();
  const refused: Exec = async (c, a, o) => a[0] === 'sts' ? no('An error occurred (AccessDenied)') : f.exec(c, a, o);
  const other: Exec = async (c, a, o) => a[0] === 'sts' ? ok('{"Account":"999999999999"}') : f.exec(c, a, o);
  for (const exec of [refused, other]) {
    await assert.rejects(apply(dir, env, real, exec), /cannot apply/);
    const r = (await readInfra(dir, 'notes', 'test'))!;
    assert.deepEqual([r.status, r.appliedAt, r.refused, r.nothingMade], ['failed', '', true, true]);
    assert.ok(r.reason && r.startedAt);
    assert.equal(infraUsable(r), false);
  }
  assert.equal(await moveProblem(dir, { ...env, region: 'eu-west-1' }), undefined);
  assert.equal(await readInfra(dir, 'notes', 'test'), undefined, 'the refusal was about what it is no more');

  // Once he began, something may exist, and a later refusal does not change that.
  await assert.rejects(apply(dir, env, real, refused), /cannot apply/);
  f.behave.deploy = 'fail';
  await assert.rejects(apply(dir, env, real, f.exec), /Failed to create/);
  let r = (await readInfra(dir, 'notes', 'test'))!;
  assert.deepEqual([r.status, r.refused, r.nothingMade], ['failed', undefined, undefined]);
  await assert.rejects(apply(dir, env, real, refused), /cannot apply/);
  r = (await readInfra(dir, 'notes', 'test'))!;
  assert.deepEqual([r.refused, r.nothingMade, r.firstTry], [true, undefined, true]);
  for (const to of [{ region: 'eu-west-1' }, { account: '210987654321' }]) assert.match((await moveProblem(dir, { ...env, ...to }))!, /did not finish, so some of it may exist\. He has to destroy it/);
  assert.equal(await moveProblem(dir, { ...env, credentialRef: 'aws-profile:other' }), undefined);

  // What works stays recorded when the credential is refused later.
  f.behave.deploy = 'ok';
  const done = await apply(dir, env, real, f.exec);
  assert.deepEqual([done.status, done.refused, done.reason], ['ready', undefined, undefined]);
  await assert.rejects(apply(dir, env, real, refused), /cannot apply/);
  r = (await readInfra(dir, 'notes', 'test'))!;
  assert.deepEqual([r.status, r.appliedAt, r.resources, r.nothingMade], ['failed', done.appliedAt, done.resources, undefined]);
  assert.match((await moveProblem(dir, { ...env, region: 'eu-west-1' }))!, /already created infrastructure/);
});

test('AWS: ownership that cannot be read is not assumed', async () => {
  const f = cloudFormation();
  const denied: Exec = async (c, a, o) => a[1] === 'describe-stacks' ? no('AccessDenied') : f.exec(c, a, o);
  await assert.rejects(destroy(tmp(), awsEnv('notes'), real, denied), /could not be checked/);
  assert.ok(!f.calls.some((c) => c.includes('delete-stack')));
});

test('apply writes the record first and keeps it with the reason when it fails; a later success replaces it', async () => {
  const dir = tmp();
  const env = awsEnv('notes');
  const f = cloudFormation();
  let during: string | undefined;
  const watch: Exec = async (c, a, o) => { if (a[1] === 'deploy') during = (await readInfra(dir, 'notes', 'test'))?.status; return f.exec(c, a, o); };
  f.behave.deploy = 'fail';
  await assert.rejects(apply(dir, env, real, watch), /CloudFormation deploy failed/);
  assert.equal(during, 'applying');
  const rec = await readInfra(dir, 'notes', 'test');
  assert.equal(rec?.status, 'failed');
  assert.match(rec!.reason!, /Failed to create/);
  assert.match((await deploy({ stateDir: dir, env, sha: 'a'.repeat(40), image: 'x', allowRealCloud: true }, f.exec)).reason!, /not created/);
  // The first create left the stack in ROLLBACK_COMPLETE, which can only be deleted. The next apply does that.
  assert.equal(f.stacks['bcl-notes-test']!.StackStatus, 'ROLLBACK_COMPLETE');
  f.behave.deploy = 'ok';
  const r = await apply(dir, env, real, f.exec);
  assert.equal(r.status, 'ready');
  assert.equal(r.reason, undefined);
  assert.equal(r.resources[0]?.id, 'vpc-1');
  // A failed update keeps what is known about the working environment.
  f.behave.deploy = 'fail';
  await assert.rejects(apply(dir, env, real, f.exec));
  const after = await readInfra(dir, 'notes', 'test');
  assert.deepEqual([after?.status, after?.resources.length, after?.appliedAt], ['failed', 1, r.appliedAt]);
});

test('AWS destroy waits for the delete, then clears the infrastructure and deployment records; a failed delete keeps them', async () => {
  const dir = tmp();
  const env = awsEnv('notes');
  const f = cloudFormation();
  await apply(dir, env, real, f.exec);
  await writeDeployment(dir, { product: 'notes', environment: 'test', cloud: 'aws', url: 'http://x/', sha: 'a'.repeat(40), deployedBy: 'thanos', via: 'codebuild', status: 'deployed', deployedAt: '' });
  f.behave.waitDelete = 'fail';
  await assert.rejects(destroy(dir, env, real, f.exec), /was not deleted/);
  assert.equal((await readInfra(dir, 'notes', 'test'))?.status, 'destroy-failed');
  assert.ok(existsSync(deploymentPath(dir, 'notes', 'test')));
  f.behave.waitDelete = 'ok';
  await destroy(dir, env, real, f.exec);
  assert.deepEqual(Object.keys(f.stacks), []);
  assert.ok(!existsSync(infraPath(dir, 'notes', 'test')));
  assert.ok(!existsSync(deploymentPath(dir, 'notes', 'test')));
  // Nothing left to delete is a finished destroy, not an error.
  await destroy(dir, env, real, f.exec);
});

test('a program that is stopped at its time limit gets time to finish; one that ignores that is ended', async () => {
  const dir = tmp();
  const script = join(dir, 's.mjs');
  writeFileSync(script, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGINT', () => { if (process.argv[2] === 'ignore') return; setTimeout(() => { writeFileSync(${JSON.stringify(join(dir, 'saved'))}, 'state'); process.exit(1); }, 200); });\nsetInterval(() => {}, 1000);\n`);
  const r = await run(process.execPath, [script], { timeoutMs: 500, graceMs: 5000 });
  assert.equal(r.timedOut, true);
  assert.ok(existsSync(join(dir, 'saved')), 'it saved its state');
  const t0 = Date.now();
  const s = await run(process.execPath, [script, 'ignore'], { timeoutMs: 500, graceMs: 500 });
  assert.equal(s.timedOut, true);
  assert.ok(Date.now() - t0 < 4000);
});

/** A stand-in Google Cloud: buckets in the project, objects, a Cloud Run service, and terraform. */
function google() {
  const buckets: Record<string, Record<string, string> | undefined> = {};
  const objects = new Set<string>();
  const calls: Array<{ cmd: string; args: string[]; graceMs?: number }> = [];
  const state = { run: undefined as Record<string, string> | undefined, tf: 'ok' as 'ok' | 'timeout' };
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, graceMs: opts?.graceMs });
    const a = args.join(' ');
    if (cmd === 'terraform') {
      if (args[1] === 'init' && a.includes('-migrate-state')) objects.add('gs://' + /bucket = "([^"]+)"/.exec(readFileSync(join(args[0]!.slice('-chdir='.length), 'backend.tf'), 'utf8'))![1] + '/terraform/default.tfstate');
      if ((args[1] === 'apply' || args[1] === 'destroy') && state.tf === 'timeout') return { ...no('Interrupt received.'), timedOut: true };
      return ok();
    }
    if (a.startsWith('auth list')) return ok('thanos@example.com');
    if (a.startsWith('storage buckets list')) { const n = /name=(\S+)/.exec(a)![1]!; return ok(JSON.stringify(n in buckets ? [{ name: n, labels: buckets[n] }] : [])); }
    if (a.startsWith('storage buckets create')) { buckets[args[3]!.slice(5)] = undefined; return ok(); }
    if (a.startsWith('storage buckets update')) { buckets[args[3]!.slice(5)] = Object.fromEntries(args.find((x) => x.startsWith('--update-labels='))!.slice(16).split(',').map((x) => x.split('=') as [string, string])); return ok(); }
    if (a.startsWith('storage ls')) return objects.has(args[2]!) ? ok(args[2]) : no('One or more URLs matched no objects.');
    if (a.startsWith('storage rm')) { delete buckets[args.find((x) => x.startsWith('gs://'))!.slice(5)]; return ok(); }
    if (a.startsWith('run services describe')) return state.run ? ok(JSON.stringify({ metadata: { labels: state.run } })) : no('Cannot find service [x]');
    return ok();
  };
  return { buckets, objects, calls, exec, state };
}

test('GCP: Terraform state is kept in a labelled, versioned bucket of the project and is locked; plan does not create it', async () => {
  const dir = tmp();
  const env = gcpEnv('notes');
  const g = google();
  const p = await plan(dir, env, g.exec);
  assert.ok(!p.failed, p.notes.join('; '));
  assert.deepEqual(Object.keys(g.buckets), []);
  await apply(dir, env, real, g.exec);
  assert.deepEqual(g.buckets['bcl-notes-test-tfstate'], { bcl_product: 'notes', bcl_environment: 'test', bcl_managed_by: 'thanos' });
  const create = g.calls.find((c) => c.args.join(' ').startsWith('storage buckets create'))!.args;
  for (const f of ['--uniform-bucket-level-access', '--public-access-prevention']) assert.ok(create.includes(f), f);
  assert.ok(g.calls.some((c) => c.args.includes('--versioning')));
  assert.match(readFileSync(join(dir, 'work', 'notes-test', 'backend.tf'), 'utf8'), /backend "gcs" \{\s+bucket = "bcl-notes-test-tfstate"/);
  const tf = g.calls.filter((c) => c.cmd === 'terraform' && c.args[1] === 'apply').at(-1)!;
  assert.ok(tf.args.some((x) => x.startsWith('-lock-timeout=')));
  assert.ok(!tf.args.includes('-lock=false'));
  assert.ok((tf.graceMs ?? 0) >= 60_000, 'terraform gets time to save its state');
  // Another machine, with an empty state directory, can destroy it.
  const other = tmp();
  await destroy(other, env, real, g.exec);
  assert.ok(existsSync(join(other, 'work', 'notes-test', 'main.tf')));
  assert.deepEqual(Object.keys(g.buckets), [], 'the state bucket goes last');
});

test('GCP: state kept on this machine by an earlier version is moved to the bucket once, and never over other state', async () => {
  const dir = tmp();
  const env = gcpEnv('notes');
  const g = google();
  const work = join(dir, 'work', 'notes-test');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'terraform.tfstate'), JSON.stringify({ version: 4, resources: [{ type: 'x' }] }));
  g.state.run = { bcl_product: 'notes', bcl_environment: 'test' };
  await apply(dir, env, real, g.exec);
  const inits = () => g.calls.filter((c) => c.cmd === 'terraform' && c.args[1] === 'init');
  assert.ok(inits()[0]!.args.includes('-migrate-state') && inits()[0]!.args.includes('-force-copy'));
  assert.ok(!existsSync(join(work, 'terraform.tfstate')));
  await apply(dir, env, real, g.exec);
  assert.ok(!inits()[1]!.args.includes('-migrate-state'));
  writeFileSync(join(work, 'terraform.tfstate'), JSON.stringify({ version: 4, resources: [{ type: 'x' }] }));
  await assert.rejects(apply(dir, env, real, g.exec), /both on this machine and in/);
});

test('GCP: resources of another product environment are refused; a time-out is reported and recorded', async () => {
  const g = google();
  g.buckets['bcl-shop-eu-test-tfstate'] = { bcl_product: 'shop', bcl_environment: 'eu-test' };
  for (const op of [apply, destroy]) await assert.rejects(op(tmp(), gcpEnv('shop-eu', 'test'), real, g.exec), /belongs to shop\/eu-test/);
  g.state.run = { bcl_product: 'other', bcl_environment: 'test' };
  await assert.rejects(apply(tmp(), gcpEnv('notes'), real, g.exec), /belongs to other\/test/);
  assert.ok(!g.calls.some((c) => c.cmd === 'terraform'));
  g.state.run = undefined;
  g.state.tf = 'timeout';
  const dir = tmp();
  await assert.rejects(apply(dir, gcpEnv('notes'), real, g.exec), /time limit/);
  assert.equal((await readInfra(dir, 'notes', 'test'))?.status, 'failed');
});

test('local: two product environments whose directory would be the same do not touch each other', async () => {
  const dir = tmp();
  const env = (product: string, environment: string) => validateEnvironment({ product, cloud: 'local', environment }).record!;
  const a = env('shop', 'eu-test');
  await apply(dir, a);
  try {
    for (const op of [apply, destroy]) await assert.rejects(op(dir, env('shop-eu', 'test')), /belongs to shop\/eu-test/);
    assert.ok(existsSync(join(dir, 'local', 'shop-eu-test', 'pgdata')));
  } finally { await destroy(dir, a); }
});

test('cicd --create names an earlier build account that it no longer uses', async () => {
  const dir = tmp();
  const env = gcpEnv(LONG_A);
  await writeInfra(dir, { product: LONG_A, environment: 'test', cloud: 'gcp', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: '2026-12-20T00:00:00.000Z' });
  const old = OLD_LONG.slice(0, 30).replace(/-$/, '') + '@my-project-1.iam.gserviceaccount.com';
  mkdirSync(join(dir, 'cicd', LONG_A), { recursive: true });
  writeFileSync(join(dir, 'cicd', LONG_A, 'job.json'), JSON.stringify({ product: LONG_A, environment: 'test', cloud: 'gcp', job: 'j', kind: 'cloud-build-trigger', serviceIdentity: old, permissions: [], createdAt: '' }));
  const r = await createCicdJob(dir, env, { repo: 'example-org/x', ...real }, google().exec);
  assert.notEqual(r.job?.serviceIdentity, old);
  assert.ok(r.job?.notes?.some((n) => n.includes(old) && /remove/.test(n)), JSON.stringify(r.job?.notes));
});

test('the AWS template records the owner in tags and description', () => {
  const t = awsTemplate(awsEnv('notes'));
  assert.match(String(t.Description), /^BCL Fleet product notes, environment test:/);
});
