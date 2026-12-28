// A preview environment for each pull request (docs/thanos-environments.md section 5b). Local fake and a stand-in AWS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertNoPreviews, listPreviews, previewDown, previewSettings, previewSweep, previewUp, setPreviewSettings } from '../src/previews.ts';
import { apply, destroy } from '../src/provision.ts';
import { infraPath, readDeployment, readInfra, validateEnvironment, writeEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { sharedStore } from '../src/shared-store.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const sample = join(import.meta.dirname, '..', 'sample-product');
const cli = join(import.meta.dirname, '..', 'cli.ts');
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-preview-')));
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const HOUR = 3_600_000;
const local = (product = 'notes') => validateEnvironment({ product, cloud: 'local', environment: 'test' }).record!;
const aws = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: '203.0.113.0/24' }).record!;
const real = { allowRealCloud: true };
const ok = (stdout = '{}'): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 255, stdout: '', stderr, missing: false });

test('previews are off until someone turns them on, and the limits are bounded', async () => {
  const dir = tmp();
  assert.deepEqual(await previewSettings(dir, 'notes'), { enabled: false, max: 2, maxAgeHours: 24 });
  await assert.rejects(previewUp({ stateDir: dir, env: local(), pr: 7, sha: A, buildDir: sample }), /previews are off/);
  assert.ok(!existsSync(infraPath(dir, 'notes', 'pr-7')));
  await setPreviewSettings(dir, 'notes', { enabled: true });
  assert.deepEqual(await previewSettings(dir, 'notes'), { enabled: true, max: 2, maxAgeHours: 24 });
  for (const bad of [{ max: 0 }, { max: 11 }, { maxAgeHours: 0 }, { maxAgeHours: 169 }, { max: 1.5 }]) await assert.rejects(setPreviewSettings(dir, 'notes', bad), /between/);
  await setPreviewSettings(dir, 'notes', { enabled: false });
  await assert.rejects(previewUp({ stateDir: dir, env: local(), pr: 7, sha: A, buildDir: sample }), /previews are off/);
});

test('local: two pull requests run at the same time with databases of their own; cleanup leaves the main environment alone', async () => {
  const dir = tmp();
  const env = local();
  await writeEnvironment(dir, env);
  await setPreviewSettings(dir, 'notes', { enabled: true });
  await assert.rejects(previewUp({ stateDir: dir, env, pr: 7, sha: A, buildDir: sample }), /main environment notes\/test is not created/);
  await apply(dir, env);
  try {
    const [seven, eight] = await Promise.all([
      previewUp({ stateDir: dir, env, pr: 7, sha: A, buildDir: sample }),
      previewUp({ stateDir: dir, env, pr: 8, sha: B, buildDir: sample }),
    ]);
    for (const p of [seven, eight]) assert.equal(p.status, 'deployed', p.reason);
    assert.notEqual(seven.url, eight.url);
    await fetch(new URL('/api/notes', seven.url!), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'only in seven' }) });
    const notes = async (u: string) => JSON.stringify(await (await fetch(new URL('/api/notes', u))).json());
    assert.ok((await notes(seven.url!)).includes('only in seven'));
    assert.ok(!(await notes(eight.url!)).includes('only in seven'));
    // Tessa reads environments/<product>/deployments/<environment>.json, with the fields she already uses.
    const rec = await readDeployment(dir, 'notes', 'pr-7');
    assert.deepEqual([rec?.product, rec?.environment, rec?.status, rec?.sha, rec?.pr], ['notes', 'pr-7', 'deployed', A, 7]);

    await assert.rejects(previewUp({ stateDir: dir, env, pr: 9, sha: A, buildDir: sample }), /2 of 2 previews/);
    assert.ok(!existsSync(infraPath(dir, 'notes', 'pr-9')), 'nothing was created for the third');
    await assert.rejects(assertNoPreviews(dir, env), /#7, #8/);
    const d = spawnSync(process.execPath, [cli, 'destroy', '--product', 'notes', '--state-dir', dir], { encoding: 'utf8' });
    assert.match(d.stderr, /#7, #8/);

    // A new commit replaces the version and does not extend the age.
    const before = (await listPreviews(dir, env)).find((p) => p.pr === 7)!;
    const again = await previewUp({ stateDir: dir, env, pr: 7, sha: B, buildDir: sample });
    assert.equal(again.sha, B);
    const after = (await listPreviews(dir, env)).find((p) => p.pr === 7)!;
    assert.deepEqual([after.sha, after.createdAt, after.expiresAt], [B, before.createdAt, before.expiresAt]);

    await previewDown({ stateDir: dir, env, pr: 7 });
    assert.deepEqual((await listPreviews(dir, env)).map((p) => p.pr), [8]);
    assert.equal(await readDeployment(dir, 'notes', 'pr-7'), undefined);
    await assert.rejects(fetch(seven.url!));
    assert.equal((await fetch(eight.url!)).status, 200);
    assert.equal((await readInfra(dir, 'notes', 'test'))?.status, 'ready');
  } finally {
    for (const pr of [7, 8]) await previewDown({ stateDir: dir, env, pr });
    await destroy(dir, env);
  }
});

/** A stand-in AWS: CloudFormation stacks, conditional objects, one stored image. */
function cloud() {
  const stacks = new Map<string, { owner: string; status: string }>();
  const objects = new Map<string, { body: string; tag: string }>();
  const state = { failDeploy: false, failDelete: '' };
  const calls: string[] = [];
  let tag = 0;
  const exec: Exec = async (_cmd, args) => {
    const a = args.join(' ');
    calls.push(a);
    const opt = (n: string) => args[args.indexOf(n) + 1]!;
    if (a.startsWith('sts ')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('ecr describe-images')) return a.includes('imageTag=' + A) ? ok(JSON.stringify({ imageDetails: [{ imageDigest: 'sha256:' + '7'.repeat(64) }] })) : no('ImageNotFoundException');
    if (args[0] === 's3api') {
      const k = opt('--bucket') + '/' + opt('--key');
      const o = objects.get(k);
      if (args[1] === 'get-object') { if (!o) return no('NoSuchKey'); writeFileSync(args[6]!, o.body); return ok(JSON.stringify({ ETag: o.tag })); }
      if ((args.includes('--if-none-match') ? undefined : opt('--if-match')) !== o?.tag) return no('PreconditionFailed');
      objects.set(k, { body: readFileSync(opt('--body'), 'utf8'), tag: `"${++tag}"` });
      return ok();
    }
    if (args[0] === 'cloudformation') {
      const n = opt('--stack-name');
      const s = stacks.get(n);
      if (args[1] === 'describe-stacks') return s ? ok(JSON.stringify({ Stacks: [{ StackStatus: s.status, Tags: [{ Key: 'bcl:owner', Value: s.owner }] }] })) : no('does not exist');
      if (args[1] === 'deploy') { stacks.set(n, { owner: args.find((x) => x.startsWith('bcl:owner='))!.slice(10), status: state.failDeploy ? 'ROLLBACK_COMPLETE' : 'CREATE_COMPLETE' }); return state.failDeploy ? no('quota') : ok(); }
      if (args[1] === 'wait') { if (state.failDelete === n) { s!.status = 'DELETE_FAILED'; return no('Waiter failed'); } stacks.delete(n); return ok(); }
      if (args[1] === 'describe-stack-resources') return ok(JSON.stringify({ StackResources: [{ ResourceType: 'x', LogicalResourceId: 'y', PhysicalResourceId: 'z' }] }));
    }
    if (a.startsWith('ecs describe-task-definition')) return no('stop here'); // the deploy itself is covered by handoff.test.ts
    return ok();
  };
  return { exec, stacks, state, calls, objects };
}
async function awsReady(max = 2) {
  const dir = tmp();
  await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  await setPreviewSettings(dir, 'notes', { enabled: true, max });
  return dir;
}
const up = (dir: string, c: ReturnType<typeof cloud>, pr: number, extra: object = {}) => previewUp({ stateDir: dir, env: aws, pr, sha: A, ...real, ...extra }, c.exec);

test('AWS: a preview is a stack of its own that runs the stored image; needs --allow-real-cloud and a stored build', async () => {
  const dir = await awsReady();
  const c = cloud();
  await assert.rejects(previewUp({ stateDir: dir, env: aws, pr: 7, sha: A }, c.exec), /--allow-real-cloud/);
  await assert.rejects(previewUp({ stateDir: dir, env: aws, pr: 7, sha: B, ...real }, c.exec), /no checked build of bbbbbbbbbbbb/);
  assert.equal(c.stacks.size, 0);
  assert.deepEqual(await listPreviews(dir, aws, c.exec), [], 'no place is taken for a version that cannot run');
  await up(dir, c, 7);
  assert.deepEqual([...c.stacks].map(([n, s]) => [n, s.owner]), [['bcl-notes-pr-7', 'notes/pr-7']]);
  assert.ok(c.objects.has('bcl-notes-test-fleet-state/previews/test.json'));
});

test('AWS: from many machines at once the maximum holds', async () => {
  const c = cloud();
  const dirs = await Promise.all(Array.from({ length: 6 }, () => awsReady(3)));
  const r = await Promise.allSettled(dirs.map((d, i) => up(d, c, i + 1)));
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 3);
  assert.equal(c.stacks.size, 3);
});

test('a preview that fails halfway, or cannot be deleted, keeps its place until it is really gone', async () => {
  const dir = await awsReady(1);
  const c = cloud();
  c.state.failDeploy = true;
  await assert.rejects(up(dir, c, 7), /quota/);
  await assert.rejects(up(dir, c, 8), /1 of 1 previews/);
  c.state.failDelete = 'bcl-notes-pr-7';
  await assert.rejects(previewDown({ stateDir: dir, env: aws, pr: 7, ...real }, c.exec), /was not deleted/);
  assert.deepEqual((await listPreviews(dir, aws, c.exec)).map((p) => p.pr), [7]);
  c.state.failDelete = '';
  c.state.failDeploy = false;
  await previewDown({ stateDir: dir, env: aws, pr: 7, ...real }, c.exec);
  await up(dir, c, 8);
  assert.deepEqual([...c.stacks.keys()], ['bcl-notes-pr-8']);
});

test('sweep removes previews past their age or with a closed pull request, from another machine too, and reports what it could not remove', async () => {
  const dir = await awsReady(3);
  const c = cloud();
  for (const pr of [7, 8, 9]) await up(dir, c, pr);
  const store = await sharedStore(dir, aws, 'previews', c.exec);
  const v = (await store.read<{ previews: Array<{ pr: number; expiresAt: string }> }>())!;
  await store.write({ previews: v.value.previews.map((p) => p.pr === 7 ? { ...p, expiresAt: new Date(Date.now() - HOUR).toISOString() } : p) }, v.version);
  // Another machine: only the main environment is known there.
  const other = await awsReady(3);
  await assert.rejects(previewSweep({ stateDir: other, env: aws }, c.exec), /--allow-real-cloud/);
  c.state.failDelete = 'bcl-notes-pr-8';
  const r = await previewSweep({ stateDir: other, env: aws, ...real, isClosed: async (pr) => pr === 8 }, c.exec);
  assert.deepEqual([r.removed, r.failed.map((f) => f.pr), r.kept], [[7], [8], [9]]);
  assert.deepEqual([...c.stacks.keys()], ['bcl-notes-pr-8', 'bcl-notes-pr-9']);
  // With every place taken, a new one first removes what is past its age.
  c.state.failDelete = '';
  const w = (await store.read<{ previews: Array<{ expiresAt: string }> }>())!;
  await setPreviewSettings(dir, 'notes', { max: 2 });
  await store.write({ previews: w.value.previews.map((p) => ({ ...p, expiresAt: new Date(Date.now() - HOUR).toISOString() })) }, w.version);
  await up(dir, c, 10);
  assert.deepEqual([...c.stacks.keys()], ['bcl-notes-pr-10']);
});

test('Google Cloud and a product whose own environment has a preview name are refused before anything is created', async () => {
  const none: Exec = async () => { throw new Error('no cloud call expected'); };
  const dir = tmp();
  await setPreviewSettings(dir, 'notes', { enabled: true });
  const gcp = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }).record!;
  await assert.rejects(previewUp({ stateDir: dir, env: gcp, pr: 7, sha: A, ...real }, none), /not available on Google Cloud/);
  await assert.rejects(previewUp({ stateDir: dir, env: { ...local(), environment: 'pr-7' } as EnvironmentRecord, pr: 7, sha: A, buildDir: sample }, none), /named like a preview/);
  for (const pr of [0, -1, 1.5, NaN]) await assert.rejects(previewUp({ stateDir: dir, env: local(), pr, sha: A, buildDir: sample }, none), /pull request number/);
});
