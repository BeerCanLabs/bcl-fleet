// What a product's first deploy needs when its story was merged before there was a CI/CD job (docs/thanos-environments.md section 4e).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readRequest } from '../src/agent-job.ts';
import { buildCommit, createCicdJob, jobFile, SETTLE_MS, whyNot } from '../src/cicd-job.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { plan } from '../src/provision.ts';
import { validateEnvironment, writeEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { writeSwitch } from '../src/switch.ts';
import { connectorRange } from '../templates/gcp.ts';

const SHA = 'a'.repeat(40);
const ok = (v: unknown): ExecResult => ({ code: 0, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '', missing: false });
const env = (cloud: 'aws' | 'gcp', product = 'notes'): EnvironmentRecord => validateEnvironment({
  product, cloud, environment: 'test', ...(cloud === 'aws' ? { account: '123456789012', region: 'us-east-1', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] } : { account: 'example-products', region: 'us-central1', credentialRef: 'gcp-default' }),
}).record!;

async function world(cloud: 'aws' | 'gcp', o: { thanos?: 'on' | 'off'; job?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'first-build-'));
  const e = env(cloud);
  await writeEnvironment(dir, e);
  await writeSwitch(dir, { product: 'notes', thanos: o.thanos ?? 'on', deploy: true });
  if (o.job !== false) {
    await mkdir(dirname(jobFile(dir, 'notes')), { recursive: true });
    await writeFile(jobFile(dir, 'notes'), JSON.stringify({ product: 'notes', environment: 'test', cloud, repo: 'acme/notes', ...(cloud === 'gcp' ? { triggerRegion: 'us-central1' } : {}) }));
  }
  return { dir, e };
}

/** A cloud that remembers the builds it was asked for. */
function builds(cloud: 'aws' | 'gcp', there: Array<{ sha: string; status: string; version?: string }> = []) {
  const started: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    const said = args.join(' ');
    if (cloud === 'gcp') {
      if (said.startsWith('builds triggers describe')) return ok({ id: 't1' });
      if (said.startsWith('builds list')) return ok(there.map((b) => ({ buildTriggerId: 't1', status: b.status, substitutions: { COMMIT_SHA: b.sha } })));
      if (said.startsWith('builds triggers run')) { started.push(args); there.push({ sha: SHA, status: 'QUEUED' }); return ok({}); }
    } else {
      if (said.startsWith('codebuild list-builds-for-project')) return ok({ ids: there.map((_, i) => `b:${i}`) });
      if (said.startsWith('codebuild batch-get-builds')) return ok({ builds: there.map((b) => ({ sourceVersion: b.version ?? b.sha, resolvedSourceVersion: b.sha, buildStatus: b.status })) });
      if (said.startsWith('codebuild start-build')) { started.push(args); there.push({ sha: SHA, status: 'IN_PROGRESS' }); return ok({}); }
    }
    return { code: 1, stdout: '', stderr: 'unexpected: ' + said, missing: false };
  };
  return { exec, started };
}

for (const cloud of ['gcp', 'aws'] as const) {
  test(`${cloud}: a commit from before the job is built once, whoever asks again`, async () => {
    const { dir, e } = await world(cloud);
    const c = builds(cloud);
    assert.equal((await buildCommit(dir, e, SHA, { allowRealCloud: true }, c.exec)).started, true);
    assert.equal((await buildCommit(dir, e, SHA, { allowRealCloud: true }, c.exec)).started, false);
    assert.equal(c.started.length, 1);
    assert.ok(c.started[0]!.includes(SHA) && c.started[0]!.includes(cloud === 'gcp' ? 'bcl-notes-test-deploy' : 'bcl-notes-test-build'));
    // A build that failed is for whoever repairs it; one that never ran to its end is started again.
    for (const [status, again] of [[cloud === 'gcp' ? 'FAILURE' : 'FAILED', false], [cloud === 'gcp' ? 'CANCELLED' : 'STOPPED', true]] as const) {
      assert.equal((await buildCommit(dir, e, SHA, { allowRealCloud: true }, builds(cloud, [{ sha: SHA, status }]).exec)).started, again, status);
    }
  });

  test(`${cloud}: no build without the flag, the setting, a job, or a look at what there is`, async () => {
    const c = builds(cloud);
    const on = await world(cloud);
    await assert.rejects(buildCommit(on.dir, on.e, SHA, {}, c.exec), /without --allow-real-cloud/);
    await assert.rejects(buildCommit(on.dir, on.e, 'main', { allowRealCloud: true }, c.exec), /full commit/);
    const off = await world(cloud, { thanos: 'off' });
    await assert.rejects(buildCommit(off.dir, off.e, SHA, { allowRealCloud: true }, c.exec), /not allowed to create and deploy/);
    const none = await world(cloud, { job: false });
    await assert.rejects(buildCommit(none.dir, none.e, SHA, { allowRealCloud: true }, c.exec), /has no CI\/CD job/);
    await assert.rejects(buildCommit(on.dir, on.e, SHA, { allowRealCloud: true }, async () => ({ code: 1, stdout: '', stderr: 'PERMISSION_DENIED', missing: false })), /so none was started: PERMISSION_DENIED/);
    assert.equal(c.started.length, 0);
  });
}

test('aws: the build of a pull request is not the build of its merge', async () => {
  const { dir, e } = await world('aws');
  assert.equal((await buildCommit(dir, e, SHA, { allowRealCloud: true }, builds('aws', [{ sha: SHA, status: 'SUCCEEDED', version: 'pr/7' }]).exec)).started, true);
});

test('the job takes cicd-build with a commit only', () => {
  const ask = (more: object) => readRequest(JSON.stringify({ action: 'cicd-build', product: 'notes', records: { environment: env('gcp'), switch: { thanos: 'on', deploy: true } }, ...more }), 'acme/notes');
  assert.deepEqual(ask({ sha: SHA }).args, ['cicd', '--build', '--product', 'notes', '--sha', SHA, '--allow-real-cloud']);
  assert.throws(() => ask({}), /needs sha/);
  assert.throws(() => ask({ sha: SHA, branch: 'main' }), /does not take branch/);
});

test('two products never get one address range for their connectors, and one that has a range keeps it', async () => {
  const e = env('gcp');
  const first = connectorRange(e);
  const second = connectorRange(e, new Set([first]));
  assert.notEqual(second, first);
  assert.match(second, /^10\.43\.\d+\.\d+\/28$/);
  const planned = async (connectors: unknown[]) => {
    let written = '';
    const dir = await mkdtemp(join(tmpdir(), 'range-'));
    const exec: Exec = async (cmd, args) => {
      const said = args.join(' ');
      if (said.includes('connectors list')) return ok(connectors);
      if (said.startsWith('auth list')) return ok('thanos@example.com');
      if (said.startsWith('projects describe')) return ok('example-products');
      if (cmd === 'terraform' && said.includes(' plan ')) {
        written = (await import('node:fs')).readFileSync(join(args[0]!.slice('-chdir='.length), 'main.tf'), 'utf8');
        return ok('  # google_sql_database_instance.db must be replaced\n  # google_storage_bucket.state will be created\n');
      }
      return cmd === 'terraform' ? ok('') : { code: 1, stdout: '', stderr: 'NOT_FOUND: does not exist', missing: false };
    };
    const p = await plan(dir, e, exec);
    return { range: /ip_cidr_range = "(10\.43[^"]+)"/.exec(written)?.[1], actions: p.changes.map((c) => c.action) };
  };
  const at = (name: string, ipCidrRange: string, state = 'READY') => ({ name: `projects/p/locations/us-central1/connectors/${name}`, ipCidrRange, state });
  assert.deepEqual(await planned([]), { range: first, actions: ['replace', 'create'] });
  assert.equal((await planned([at('bcl-shop-test', first)])).range, second);
  assert.equal((await planned([at('bcl-notes-test', second), at('bcl-shop-test', first)])).range, second);
  assert.equal((await planned([at('bcl-notes-test', first, 'ERROR'), at('bcl-shop-test', first)])).range, second, 'what failed because of it is made with another one');
});

test('a permission for an account that was just made is tried again until it is known, and only for that', async () => {
  const LATE = 'ERROR: Policy modification failed. For a binding with condition, run "gcloud alpha iam policies lint-condition".\nERROR: (gcloud.projects.add-iam-policy-binding) INVALID_ARGUMENT: Service account bcl-notes-test-build@example-products.iam.gserviceaccount.com does not exist.';
  const create = async (grant: (said: string, nth: number) => string | undefined) => {
    const { dir, e } = await world('gcp', { job: false });
    const waits: number[] = [], grants: Record<string, number> = {};
    const exec: Exec = async (_cmd, args) => {
      const said = args.join(' ');
      if (said.includes('add-iam-policy-binding')) {
        const key = said.split(' --member')[0]!;
        const err = grant(key, grants[key] = (grants[key] ?? 0) + 1);
        return err ? { code: 1, stdout: '', stderr: err, missing: false } : ok('');
      }
      if (said.startsWith('iam service-accounts describe') || said.startsWith('builds triggers describe')) return { code: 1, stdout: '', stderr: 'NOT_FOUND', missing: false };
      if (said.startsWith('auth list')) return ok('thanos@example.com');
      if (said.startsWith('projects describe')) return ok('example-products');
      if (said.includes('list')) return ok([]);
      return ok('');
    };
    const r = await createCicdJob(dir, e, { allowRealCloud: true, wait: async (ms) => { waits.push(ms); } }, exec);
    return { r, waited: waits.reduce((a, b) => a + b, 0), grants };
  };
  // The bucket's grant knows the account at the third try; the project's policy is changed by another product once.
  const good = await create((key, nth) => key.startsWith('storage') && nth < 3 ? 'HTTPError 400: Service account x@y does not exist.' : key.startsWith('projects') && nth < 2 ? 'ERROR: ABORTED: There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.' : undefined);
  assert.equal(good.r.status, 'created', whyNot(good.r));
  assert.equal(good.waited, 20_000);
  // It ends, and says the cause and not gcloud's first line.
  const never = await create(() => LATE);
  assert.deepEqual([never.r.status, never.waited], ['failed', SETTLE_MS]);
  assert.match(whyNot(never.r), /log writer on the project not granted: .*does not exist/);
  assert.doesNotMatch(whyNot(never.r), /Policy modification failed|--repo/);
  // What a person has to allow is not waited for.
  const denied = await create(() => 'ERROR: Policy modification failed.\nERROR: PERMISSION_DENIED: missing resourcemanager.projects.setIamPolicy');
  assert.deepEqual([denied.r.status, denied.waited, Object.values(denied.grants).every((n) => n === 1)], ['failed', 0, true]);
});
