// Google Cloud pull requests get previews (docs/thanos-environments.md section 5b). A stand-in Google Cloud that keeps
// what Terraform makes, what runs, what Cloud Build built and what is in the buckets, so what is left over shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cicdStatus, createCicdJob, readCicdJob } from '../src/cicd-job.ts';
import { gcpCloudBuild, gcpPullBuild } from '../src/cicd.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { openPulls } from '../src/pr-post.ts';
import { listPreviews, NoImage, previewDown, previewEnv, previewSync, previewUp, setPreviewSettings } from '../src/previews.ts';
import { apply, destroy, plan } from '../src/provision.ts';
import { readDeployment, readInfra, validateEnvironment } from '../src/record.ts';
import { sharedStore } from '../src/shared-store.ts';
import { gcpTerraform } from '../templates/gcp.ts';
import { switchedOn } from './switched-on.ts';

const { parse } = createRequire(join(import.meta.dirname, '../../portal/package.json'))('yaml') as { parse: (s: string) => any };
const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];
const REPO = 'example-org/notes';
const real = { allowRealCloud: true };
const env = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }).record!;
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr, missing: false });
const digestOf = (sha: string) => 'sha256:' + sha[0]!.repeat(64);
/** What a build step hands to Cloud Build, as its record has it. */
const said = (s: string) => Buffer.from(s).toString('base64');
const PULLS = 'us-central1-docker.pkg.dev/my-project-1/bcl-notes-test-pr/app';

function google() {
  const buckets = new Map<string, Record<string, string>>();
  const objects = new Map<string, { body: string; gen: number }>();
  /** Everything Terraform made and has not destroyed, by the name of its state bucket. */
  const made = new Map<string, string[]>();
  const running = new Map<string, { labels: Record<string, string>; image: string; sha?: string }>();
  const triggers = new Map<string, any>();
  const accounts = new Set<string>();
  const builds: object[] = [];
  const calls: string[] = [];
  const state = { failImport: '', failApply: '', failDestroy: '', failTriggerDelete: false, connected: false, peered: [] as string[], unanswered: '', denied: false, refuseLink: false };
  const linked = new Map<string, string>();
  const where = new Map<string, string>();
  let gen = 0;
  const exec: Exec = async (cmd, args) => {
    const a = args.join(' ');
    calls.push(`${cmd} ${a}`);
    const opt = (n: string) => args[args.indexOf(n) + 1]!;
    if (cmd === 'terraform') {
      const dir = args[0]!.slice('-chdir='.length);
      const tf = readFileSync(join(dir, 'main.tf'), 'utf8');
      const bucket = /bucket = "([^"]+)"/.exec(readFileSync(join(dir, 'backend.tf'), 'utf8'))![1]!;
      const service = /"google_cloud_run_v2_service" "app" \{\s+name\s+= "([^"]+)"/.exec(tf)![1]!;
      const label = (k: string) => new RegExp(`${k} = "([^"]+)"`).exec(tf)![1]!;
      if (args[1] === 'apply') {
        if (state.failApply === service) { made.set(bucket, ['google_sql_database_instance.db']); return no('Error: quota exceeded'); }
        made.set(bucket, [...tf.matchAll(/^resource "(\S+)" "(\S+)"/gm)].map((m) => `${m[1]}.${m[2]}`));
        if (!running.has(service)) running.set(service, { labels: { bcl_product: label('bcl_product'), bcl_environment: label('bcl_environment') }, image: 'placeholder' });
      }
      if (args[1] === 'destroy' && state.failDestroy === service) { running.delete(service); return no('Error: role "app" cannot be dropped'); }
      if (args[1] === 'destroy') { made.delete(bucket); running.delete(service); for (const k of objects.keys()) if (k.startsWith(`gs://${service}-fleet-state/`)) objects.delete(k); }
      return ok();
    }
    if (a.startsWith('auth list')) return ok('thanos@example.com');
    if (a.startsWith('storage buckets list')) { const n = /name=(\S+)/.exec(a)![1]!; return ok(JSON.stringify(buckets.has(n) ? [{ name: n, labels: buckets.get(n) }] : [])); }
    if (a.startsWith('storage buckets create')) { buckets.set(args[3]!.slice(5), {}); return ok(); }
    if (a.startsWith('storage buckets update')) { buckets.set(args[3]!.slice(5), Object.fromEntries(args.find((x) => x.startsWith('--update-labels='))!.slice(16).split(',').map((x) => x.split('=') as [string, string]))); return ok(); }
    if (a.startsWith('storage rm')) { buckets.delete(args.find((x) => x.startsWith('gs://'))!.slice(5)); return ok(); }
    if (a.startsWith('storage ls')) return no('matched no objects');
    if (a.startsWith('storage objects describe')) { const o = objects.get(args[3]!); return o ? ok(String(o.gen)) : no('not found: 404'); }
    if (a.startsWith('storage cat')) return ok(objects.get(args[2]!.split('#')[0]!)!.body);
    if (a.startsWith('storage cp')) {
      const [from, to] = [args[2]!, args[3]!];
      const want = args.find((x) => x.startsWith('--if-generation-match='))?.split('=')[1];
      if (want !== undefined && want !== String(objects.get(to)?.gen ?? 0)) return no('HTTPError 412');
      objects.set(to, { body: readFileSync(from, 'latin1'), gen: ++gen });
      return ok();
    }
    if (a.startsWith('run services describe')) { const s = running.get(args[3]!); return s ? ok(JSON.stringify({ metadata: { labels: s.labels } })) : no('Cannot find service'); }
    if (a.startsWith('run services update')) { const s = running.get(args[3]!)!; s.image = opt('--image'); s.sha = opt('--update-env-vars').slice('BUILD_SHA='.length); return ok(`https://${args[3]}.run.example`); }
    if (state.unanswered && a.startsWith(state.unanswered)) return no('UNAVAILABLE: 503 try again');
    if (a.startsWith('builds repositories create') && state.refuseLink) return no('ALREADY_EXISTS: linked under another name');
    if (a.startsWith('services vpc-peerings list')) return ok(JSON.stringify(state.peered.length ? [{ network: 'default', reservedPeeringRanges: state.peered }] : []));
    if (a.startsWith('builds connections describe')) return state.denied ? no("PERMISSION_DENIED: Permission denied on resource (or it may not exist)") : state.connected ? ok('{}') : no('NOT_FOUND');
    if (a.startsWith('builds repositories describe')) return linked.has(args[3]!) ? ok('{}') : no('NOT_FOUND');
    if (a.startsWith('builds repositories create')) { linked.set(args[3]!, opt('--remote-uri')); return ok(); }
    if (a.startsWith('builds triggers describe')) return triggers.has(args[3]!) && where.get(args[3]!) === opt('--region') ? ok(JSON.stringify({ id: 'id-of-' + args[3] })) : no('NOT_FOUND');
    if (a.startsWith('builds triggers import')) {
      const t = parse(readFileSync(opt('--source'), 'utf8'));
      if (state.failImport === t.name) return no('INVALID_ARGUMENT');
      triggers.set(t.name, t); where.set(t.name, opt('--region')); return ok();
    }
    if (a.startsWith('builds triggers delete') && state.failTriggerDelete) return no('PERMISSION_DENIED');
    if (a.startsWith('builds triggers delete')) return triggers.delete(args[3]!) ? ok() : no('NOT_FOUND: Requested entity was not found.');
    if (a.startsWith('builds list')) return ok(JSON.stringify(builds));
    if (a.startsWith('iam service-accounts create')) { accounts.add(args[3]!); return ok(); }
    if (a.startsWith('iam service-accounts describe')) return accounts.has(args[3]!.split('@')[0]!) ? ok() : no('NOT_FOUND');
    if (a.startsWith('artifacts repositories describe')) return no('NOT_FOUND');
    return ok('{}');
  };
  /** Cloud Build's record of a finished pull request build. */
  const built = (pr: number, sha: string, over: object = {}) => builds.push({ buildTriggerId: 'id-of-bcl-notes-test-branch', status: 'SUCCESS', substitutions: { COMMIT_SHA: sha, BRANCH_NAME: 'branch-of-' + pr }, results: { images: [{ name: `${PULLS}:${sha}`, digest: digestOf(sha) }] }, ...over });
  return { exec, linked, buckets, objects, made, running, triggers, builds, built, calls, state };
}

async function ready(max = 2) {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-preview-')));
  const g = google();
  await apply(dir, env, real, g.exec);
  await setPreviewSettings(dir, 'notes', { enabled: true, max });
  const job = await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec);
  assert.equal(job.status, 'created', JSON.stringify(job));
  return { dir, g };
}

/** The products answer as the services that run: an image by its digest, and the commit they were started with. */
async function answering<T>(g: ReturnType<typeof google>, work: () => Promise<T>): Promise<T> {
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (u: URL) => {
    const s = g.running.get(new URL(String(u)).hostname.replace('.run.example', ''));
    return s?.sha ? new Response(JSON.stringify({ database: 'reachable', sha: s.sha })) : new Response('', { status: 404 });
  }) as typeof fetch;
  try { return await work(); } finally { globalThis.fetch = fetched; }
}
const sync = (dir: string, g: ReturnType<typeof google>, open: Array<{ pr: number; sha: string }>, over: object = {}) => answering(g, () => previewSync({ stateDir: dir, env, repo: REPO, pulls: async () => open, closed: async () => true, movedOn: async () => undefined, ...real, ...over }, g.exec));

test('two pull requests each get a preview that runs their own version; closing both leaves nothing behind', async () => {
  const { dir, g } = await ready();
  const before = { made: [...g.made.keys()], buckets: [...g.buckets.keys()], running: [...g.running.keys()] };
  g.built(7, A); g.built(8, B);
  const r = await sync(dir, g, [{ pr: 7, sha: A }, { pr: 8, sha: B }]);
  assert.deepEqual([r.failed, r.waiting], [[], []]);
  assert.deepEqual(r.created.map((d) => [d.pr, d.environment, d.status, d.sha, d.url]), [
    [7, 'pr-7', 'deployed', A, 'https://bcl-notes-pr-7.run.example/'], [8, 'pr-8', 'deployed', B, 'https://bcl-notes-pr-8.run.example/']]);
  // Each service runs the image Cloud Build recorded for that pull request's commit, by digest.
  assert.deepEqual(['bcl-notes-pr-7', 'bcl-notes-pr-8'].map((s) => [g.running.get(s)!.image, g.running.get(s)!.sha]), [[`${PULLS}@${digestOf(A)}`, A], [`${PULLS}@${digestOf(B)}`, B]]);
  assert.equal(g.running.get('bcl-notes-test')!.image, 'placeholder', 'the main environment is not touched');
  // Each has a database of its own and uses the network of the main environment.
  for (const p of ['bcl-notes-pr-7-tfstate', 'bcl-notes-pr-8-tfstate']) {
    assert.ok(g.made.get(p)!.includes('google_sql_database_instance.db'));
    assert.ok(!g.made.get(p)!.some((x) => /private_services|vpc_access_connector/.test(x)), g.made.get(p)!.join());
  }
  // Running it again does nothing.
  const calls = g.calls.length;
  assert.deepEqual((await sync(dir, g, [{ pr: 7, sha: A }, { pr: 8, sha: B }])).created, []);
  assert.ok(!g.calls.slice(calls).some((c) => /terraform|run services update/.test(c)));

  const closed = await sync(dir, g, []);
  assert.deepEqual([closed.removed, closed.failed], [[7, 8], []]);
  assert.deepEqual({ made: [...g.made.keys()], buckets: [...g.buckets.keys()], running: [...g.running.keys()] }, before);
  assert.deepEqual([...g.objects.keys()].filter((k) => k.includes('-pr-')), []);
  assert.deepEqual(await listPreviews(dir, env, g.exec), []);
  for (const e of ['pr-7', 'pr-8']) assert.deepEqual([await readInfra(dir, 'notes', e), await readDeployment(dir, 'notes', e)], [undefined, undefined]);
});

test('a new commit replaces the version in the same preview; one that is not built yet waits', async () => {
  const { dir, g } = await ready();
  g.built(7, A);
  await sync(dir, g, [{ pr: 7, sha: A }]);
  const wait = await sync(dir, g, [{ pr: 7, sha: C }]);
  assert.match(wait.waiting[0]!.reason, /no finished build of cccccccccccc/);
  assert.equal(g.running.get('bcl-notes-pr-7')!.sha, A);
  g.built(7, C);
  assert.equal((await sync(dir, g, [{ pr: 7, sha: C }])).created[0]!.sha, C);
  assert.equal(g.running.get('bcl-notes-pr-7')!.sha, C);
  assert.equal([...g.running.keys()].filter((k) => k.includes('-pr-')).length, 1);
});

test('previews have a limit on number and on age, and an aged one comes back only with a new commit', async () => {
  const { dir, g } = await ready(1);
  g.built(7, A); g.built(8, B); g.built(7, C);
  const open = [{ pr: 7, sha: A }, { pr: 8, sha: B }];
  const r = await sync(dir, g, open);
  assert.deepEqual([r.created.map((d) => d.pr), r.waiting.map((w) => w.pr)], [[7], [8]]);
  assert.match(r.waiting[0]!.reason, /1 of 1 previews/);
  const age = async () => {
    const store = await sharedStore(dir, env, 'previews', g.exec);
    const v = (await store.read<{ previews: object[] }>())!;
    await store.write({ ...v.value, previews: v.value.previews.map((p) => ({ ...p, expiresAt: new Date(Date.now() - 1000).toISOString() })) }, v.version);
  };
  await age();
  const next = await sync(dir, g, open);
  assert.deepEqual([next.removed, next.created.map((d) => d.pr)], [[7], [8]], 'its place goes to the next');
  assert.match(next.waiting.find((w) => w.pr === 7)!.reason, /reached its age; a new commit/);
  await age();
  const later = await sync(dir, g, [{ pr: 7, sha: C }, { pr: 8, sha: B }]);
  assert.deepEqual([later.removed, later.created.map((d) => [d.pr, d.sha])], [[8], [[7, C]]]);
  // What is remembered about a pull request goes when it closes.
  await sync(dir, g, []);
  const left = await (await sharedStore(dir, env, 'previews', g.exec)).read<object>();
  assert.deepEqual(left!.value, { previews: [] });
});

test('off is the default: nothing is built or created, and turning previews off stops new ones and removes the job', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-off-')));
  const g = google();
  await apply(dir, env, real, g.exec);
  await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec);
  assert.deepEqual([...g.triggers.keys()], ['bcl-notes-test-deploy']);
  assert.equal((await readCicdJob(dir, 'notes'))!.buildJob, undefined);
  g.built(7, A);
  assert.deepEqual((await sync(dir, g, [{ pr: 7, sha: A }])).created, []);
  await assert.rejects(previewUp({ stateDir: dir, env, pr: 7, sha: A, ...real }, g.exec), /previews are off/);

  await setPreviewSettings(dir, 'notes', { enabled: true });
  assert.equal((await cicdStatus(dir, env, g.exec)).status, 'outdated');
  await assert.rejects(previewUp({ stateDir: dir, env, pr: 7, sha: A, ...real }, g.exec), /nothing builds the pull requests of notes yet/);
  await createCicdJob(dir, env, { ...real }, g.exec);
  assert.equal((await cicdStatus(dir, env, g.exec)).status, 'exists');
  await sync(dir, g, [{ pr: 7, sha: A }]);
  await setPreviewSettings(dir, 'notes', { enabled: false });
  assert.equal((await cicdStatus(dir, env, g.exec)).status, 'outdated');
  g.state.failTriggerDelete = true;
  const kept = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([kept.status, kept.job!.buildJob], ['failed', 'bcl-notes-test-branch'], 'a job that could not be removed is not forgotten');
  g.state.failTriggerDelete = false;
  const r = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([[...g.triggers.keys()], r.job!.buildJob], [['bcl-notes-test-deploy'], undefined]);
  assert.deepEqual((await sync(dir, g, [])).removed, [7], 'one that exists still goes when its pull request closes');
});

test('with the project\'s one connection to GitHub, Thanos links the repository himself and its triggers and builds are in the region', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-link-')));
  const g = google();
  g.state.connected = true;
  await apply(dir, env, real, g.exec);
  await setPreviewSettings(dir, 'notes', { enabled: true });
  const made = await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec);
  assert.deepEqual([made.status, made.job!.triggerRegion], ['created', 'us-central1'], made.detail);
  const [[id, uri]] = [...g.linked] as [[string, string]];
  assert.match(id, /^[a-z0-9-]+-[0-9a-f]{8}$/);
  assert.equal(uri, `https://github.com/${REPO}.git`);
  for (const t of g.triggers.values()) assert.deepEqual([t.repositoryEventConfig.repository, t.github], [`projects/my-project-1/locations/us-central1/connections/bcl-fleet/repositories/${id}`, undefined]);
  assert.ok(g.calls.filter((c) => c.includes('builds triggers import')).every((c) => c.includes('--region us-central1 ')));
  assert.equal((await cicdStatus(dir, env, g.exec)).status, 'exists');
  g.built(7, A);
  assert.equal((await answering(g, () => previewUp({ stateDir: dir, env, pr: 7, sha: A, ...real }, g.exec))).status, 'deployed');
  assert.ok(g.calls.some((c) => /builds list .*--region us-central1/.test(c)));
  await createCicdJob(dir, env, { ...real }, g.exec);
  assert.equal(g.calls.filter((c) => c.includes('builds repositories create')).length, 1, 'linked once');
  // Turned off: the trigger is removed where it is.
  await setPreviewSettings(dir, 'notes', { enabled: false });
  await createCicdJob(dir, env, { ...real }, g.exec);
  assert.ok(g.calls.some((c) => /triggers delete bcl-notes-test-branch --region us-central1/.test(c)));
});

test('a project has one private connection for databases: a product uses the one that is there, and keeps its own', async () => {
  for (const [peered, own] of [[[], true], [['bcl-notes-test-psa'], true], [['bcl-fleet-services'], false]] as const) {
    const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-peer-')));
    const g = google();
    g.state.peered = [...peered];
    const r = await apply(dir, env, real, g.exec);
    assert.equal(r.resources.some((x) => x.kind === 'google_service_networking_connection'), own);
    const made = [...g.made.values()].flat();
    assert.equal(made.includes('google_service_networking_connection.private_services'), own);
    assert.ok(made.includes('google_vpc_access_connector.connector'));
    const tf = readFileSync(join(dir, 'work', 'notes-test', 'main.tf'), 'utf8');
    if (!own) assert.doesNotMatch(tf, /private_services/);
    await destroy(dir, env, real, g.exec);
  }
});

test('when Google does not answer, nothing about the triggers is changed or forgotten', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-503-')));
  const g = google();
  g.state.connected = true;
  await apply(dir, env, real, g.exec);
  await setPreviewSettings(dir, 'notes', { enabled: true });
  g.state.unanswered = 'builds triggers describe';
  assert.match((await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec)).detail, /could not look for the trigger/);
  assert.equal(g.triggers.size, 0);
  g.state.unanswered = '';
  await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec);
  await setPreviewSettings(dir, 'notes', { enabled: false });
  for (const what of ['builds connections describe', 'builds repositories describe']) {
    g.state.unanswered = what;
    const r = await createCicdJob(dir, env, { ...real }, g.exec);
    assert.equal(r.status, 'failed');
    assert.match(r.detail, /could not look for .*503/);
    const kept = (await readCicdJob(dir, 'notes'))!;
    assert.deepEqual([kept.triggerRegion, kept.buildJob, g.triggers.size], ['us-central1', 'bcl-notes-test-branch', 2]);
  }
  g.state.unanswered = '';
  assert.equal((await createCicdJob(dir, env, { ...real }, g.exec)).status, 'updated');
  assert.equal(g.triggers.has('bcl-notes-test-branch'), false, 'removed in its region');
  g.state.connected = false;
  assert.match((await createCicdJob(dir, env, { ...real }, g.exec)).detail, /is gone or may not be read: NOT_FOUND/);
  g.state.unanswered = 'services vpc-peerings list';
  await assert.rejects(apply(dir, env, real, g.exec), /could not look for a private database connection/);
  assert.match((await plan(dir, env, g.exec)).notes.join(' '), /private database connection .* assumes that there is none/);
});

test('a repository Google does not let Thanos link is named with the reason', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-refused-')));
  const g = google();
  g.state.connected = g.state.refuseLink = true;
  await apply(dir, env, real, g.exec);
  const exec: Exec = async (cmd, args, o) => args.slice(0, 3).join(' ') === 'builds triggers import' ? { code: 1, stdout: '', stderr: 'INVALID_ARGUMENT', missing: false } : g.exec(cmd, args, o);
  const r = await createCicdJob(dir, env, { repo: REPO, ...real }, exec);
  assert.equal(r.status, 'failed');
  assert.match(r.job!.notes!.join(' '), /not created: INVALID_ARGUMENT \(could not link .*linked under another name\)/);
  g.state.denied = true;
  assert.match((await createCicdJob(dir, env, { repo: REPO, ...real }, exec)).job!.notes!.join(' '), /may not be read, or there is none: PERMISSION_DENIED/);
});

test('in a job Terraform is asked to stop before its access ends, and is not started when too little is left', async () => {
  const g = google();
  const limits: number[] = [];
  const exec: Exec = async (cmd, args, o) => { if (cmd === 'terraform' && (args[1] === 'apply' || args[1] === 'destroy')) limits.push(o?.timeoutMs ?? 0); return g.exec(cmd, args, o); };
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-hour-')));
  try {
    for (const minutes of [0, 58, 40]) {
      if (minutes) process.env.BCL_ACCESS_UNTIL = new Date(Date.now() + minutes * 60_000).toISOString();
      await apply(dir, env, real, exec);
    }
    assert.deepEqual(limits.map((l) => Math.round(l / 60_000)), [40, 40, 29]);
    process.env.BCL_ACCESS_UNTIL = new Date(Date.now() + 20 * 60_000).toISOString();
    await assert.rejects(destroy(dir, env, real, exec), /nothing was started: too little is left/);
    assert.equal((await readInfra(dir, 'notes', 'test'))!.status, 'ready', 'the record does not say that anything began');
  } finally { delete process.env.BCL_ACCESS_UNTIL; }
  assert.equal(limits.length, 3);
});

test('a trigger of a repository that was connected by hand stays where it is when the project gets a connection', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-hand-')));
  const g = google();
  await apply(dir, env, real, g.exec);
  await createCicdJob(dir, env, { repo: REPO, ...real }, g.exec);
  g.state.connected = true;
  const again = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([again.status, again.job!.triggerRegion, g.linked.size], ['updated', undefined, 0]);
});

test('code nobody has approved is built apart: its own account, its own image store, no secret, and only what is pushed to the repository itself', async () => {
  const { g, dir } = await ready();
  const [branches, main] = ['branch', 'deploy'].map((x) => g.triggers.get('bcl-notes-test-' + x)!);
  // A push needs write access. No trigger acts on a pull request, so one from a fork is not built and waits for nobody.
  assert.deepEqual(branches.github, { owner: 'example-org', name: 'notes', push: { branch: '^main$', invertRegex: true } });
  assert.deepEqual(main.github, { owner: 'example-org', name: 'notes', push: { branch: '^main$' } });
  assert.equal(branches.serviceAccount, 'projects/my-project-1/serviceAccounts/bcl-notes-test-pr@my-project-1.iam.gserviceaccount.com');
  assert.deepEqual([branches.build, main.build.images], [parse(gcpPullBuild(env)), undefined]);
  const grants = g.calls.filter((c) => c.includes('add-iam-policy-binding') && c.includes('bcl-notes-test-pr@'));
  assert.deepEqual(grants.map((c) => /--role (\S+)/.exec(c)![1]), ['roles/artifactregistry.writer', 'roles/logging.logWriter']);
  assert.match(grants[0]!, /artifacts repositories add-iam-policy-binding bcl-notes-test-pr /);
  assert.ok(g.calls.some((c) => /set-cleanup-policies bcl-notes-test-pr .*--no-dry-run/.test(c)));
  const spec = parse(gcpPullBuild(env));
  assert.deepEqual([spec.steps.length, spec.images], [1, undefined]);
  assert.match(spec.steps[0].args[1], new RegExp(`docker push ${PULLS}:\\$COMMIT_SHA `));
  assert.doesNotMatch(gcpPullBuild(env), /secret(Env|Manager)|fleet-state|gcloud|THANOS|tool\.tgz/);
  // An account of its own needs its logging said, in both jobs.
  for (const s of [spec, parse(gcpCloudBuild(env))]) assert.deepEqual(s.options, { logging: 'CLOUD_LOGGING_ONLY' });
  assert.deepEqual([(await readCicdJob(dir, 'notes'))!.buildJob, (await readCicdJob(dir, 'notes'))!.buildIdentity], ['bcl-notes-test-branch', 'bcl-notes-test-pr@my-project-1.iam.gserviceaccount.com']);
});

test('the trigger for pull requests of an earlier version is replaced, and goes only when the new one is there', async () => {
  const { g, dir } = await ready();
  const [OLD, NEW] = ['bcl-notes-test-pr', 'bcl-notes-test-branch'];
  const file = join(dir, 'cicd/notes/job.json');
  // As the earlier version left it.
  g.triggers.delete(NEW); g.triggers.set(OLD, {});
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), buildJob: OLD }));
  const status = await cicdStatus(dir, env, g.exec);
  assert.deepEqual([status.status, /waits for a comment by a person; run thanos cicd --create/.test(status.detail)], ['outdated', true]);

  g.state.failImport = NEW;
  const failed = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([failed.status, failed.job!.buildJob, g.triggers.has(OLD)], ['failed', OLD, true]);
  g.state.failImport = ''; g.state.failTriggerDelete = true;
  const both = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([both.status, both.job!.buildJob, g.triggers.has(OLD), g.triggers.has(NEW)], ['failed', NEW, true, true]);
  assert.match(both.job!.notes!.join(' '), /bcl-notes-test-pr not updated: it could not be removed: PERMISSION_DENIED/);
  g.state.failTriggerDelete = false;
  const done = await createCicdJob(dir, env, { ...real }, g.exec);
  assert.deepEqual([done.status, done.job!.buildJob, g.triggers.has(OLD), g.triggers.has(NEW)], ['updated', NEW, false, true]);
  assert.equal((await cicdStatus(dir, env, g.exec)).status, 'exists');
});

test('only Cloud Build\'s own record of this trigger and commit is believed', async () => {
  const { dir, g } = await ready();
  const wrong: object[] = [
    { buildTriggerId: 'another' }, { status: 'FAILURE' }, { substitutions: { COMMIT_SHA: B } }, { substitutions: {} },
    { results: { buildStepOutputs: [said(`us-central1-docker.pkg.dev/other/x/app@${digestOf(A)}`)] } }, { results: { buildStepOutputs: [said(`${PULLS}@latest`)] } },
    { results: { images: [{ name: 'us-central1-docker.pkg.dev/other/x/app:' + A, digest: digestOf(A) }] } }, { results: { images: [{ name: `${PULLS}:${A}`, digest: 'latest' }] } }, { results: {} },
  ];
  for (const over of wrong) {
    g.builds.length = 0;
    g.built(7, A, over);
    await assert.rejects(previewUp({ stateDir: dir, env, pr: 7, sha: A, ...real }, g.exec), /no finished build/, JSON.stringify(over));
  }
  assert.deepEqual(await listPreviews(dir, env, g.exec), [], 'and no place was taken');
});

test('a pull request without a Dockerfile gets no preview, which is said and is no failure', async () => {
  const { dir, g } = await ready();
  g.built(7, A, { results: { buildStepOutputs: [said('no-dockerfile\n')] } });
  g.built(8, B, { results: { buildStepOutputs: [said(`${PULLS}@${digestOf(B)}\n`)] } });
  const r = await sync(dir, g, [{ pr: 7, sha: A }, { pr: 8, sha: B }]);
  assert.deepEqual([r.failed, r.waiting, r.created.map((d) => [d.pr, d.status])], [[], [{ pr: 7, reason: 'pull request #7 has nothing to preview: aaaaaaaaaaaa has no Dockerfile' }], [[8, 'deployed']]]);
  assert.equal(g.running.get('bcl-notes-pr-8')!.image, `${PULLS}@${digestOf(B)}`);
  await assert.rejects(previewUp({ stateDir: dir, env, pr: 7, sha: A, ...real }, g.exec), NoImage);
});

test('one preview that fails halfway keeps its place and does not stop the others; it is removed when its pull request closes', async () => {
  const { dir, g } = await ready();
  g.built(7, A); g.built(8, B);
  g.state.failApply = 'bcl-notes-pr-7';
  const r = await sync(dir, g, [{ pr: 7, sha: A }, { pr: 8, sha: B }]);
  assert.deepEqual([r.failed.map((f) => f.pr), r.created.map((d) => d.pr)], [[7], [8]]);
  assert.deepEqual((await listPreviews(dir, env, g.exec)).map((p) => p.pr), [7, 8]);
  g.state.failApply = '';
  assert.deepEqual((await sync(dir, g, [{ pr: 8, sha: B }])).removed, [7]);
  assert.ok(!g.made.has('bcl-notes-pr-7-tfstate'));
  await answering(g, () => previewDown({ stateDir: dir, env, pr: 8, ...real }, g.exec));
  assert.ok(!g.made.has('bcl-notes-pr-8-tfstate'));
});

test('when GitHub does not give the whole list, no preview is taken for closed', async () => {
  const { dir, g } = await ready();
  g.built(7, A);
  await sync(dir, g, [{ pr: 7, sha: A }]);
  let page2 = 500;
  let broken = false;
  const srv = createServer((q, r) => {
    const page = new URL(q.url!, 'http://x').searchParams.get('page');
    r.writeHead(page === '2' ? page2 : 200, { 'content-type': 'application/json' });
    r.end(JSON.stringify(page === '1' ? Array.from({ length: 100 }, (_, i) => ({ number: i + 100, head: { sha: B } })) : page2 === 200 ? broken ? [{ number: 7 }] : [{ number: 7, head: { sha: A } }] : {}));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const at = { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + (srv.address() as { port: number }).port, THANOS_GITHUB_TOKEN: 'tok' };
  try {
    await assert.rejects(previewSync({ stateDir: dir, env, repo: REPO, pulls: (repo) => openPulls(repo, at), ...real }, g.exec), /could not be listed \(HTTP 500\)/);
    assert.ok(g.running.has('bcl-notes-pr-7'));
    page2 = 200;
    assert.equal((await openPulls(REPO, at)).length, 101);
    broken = true;
    await assert.rejects(openPulls(REPO, at), /one has no number or head commit/);
    await assert.rejects(openPulls(REPO, {}), /could not be listed: Thanos's GitHub App credentials/);
  } finally { srv.close(); }
});

test('one missing from the list is kept unless GitHub says that it is closed, and another repository is refused', async () => {
  const { dir, g } = await ready();
  g.built(7, A);
  await sync(dir, g, [{ pr: 7, sha: A }]);
  const r = await sync(dir, g, [], { closed: async () => false });
  assert.deepEqual([r.removed, r.kept], [[], [7]]);
  await assert.rejects(sync(dir, g, [], { repo: 'example-org/other' }), /builds example-org\/notes, not example-org\/other; nothing was changed/);
  assert.ok(g.running.has('bcl-notes-pr-7'));
  const elsewhere = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gcp-elsewhere-')));
  await assert.rejects(sync(elsewhere, g, []), /no CI\/CD job is recorded here for notes/);
  assert.ok(g.running.has('bcl-notes-pr-7'));
});

test('a preview that was only half removed is made whole when its pull request is opened again at the same commit', async () => {
  const { dir, g } = await ready();
  g.built(7, A);
  await sync(dir, g, [{ pr: 7, sha: A }]);
  g.state.failDestroy = 'bcl-notes-pr-7';
  assert.deepEqual((await sync(dir, g, [])).failed.map((f) => f.pr), [7]);
  assert.ok(!g.running.has('bcl-notes-pr-7'));
  g.state.failDestroy = '';
  assert.deepEqual((await sync(dir, g, [{ pr: 7, sha: A }])).created.map((d) => [d.pr, d.status]), [[7, 'deployed']]);
  assert.equal(g.running.get('bcl-notes-pr-7')!.sha, A);
});

test('a pull request that closes or moves on while previews are being made gets nothing', async () => {
  const { dir, g } = await ready();
  g.built(7, A);
  const r = await sync(dir, g, [{ pr: 7, sha: A }], { movedOn: async () => 'pull request #7 is closed' });
  assert.deepEqual([r.created, r.failed, r.waiting], [[], [], [{ pr: 7, reason: 'pull request #7 is closed' }]]);
  assert.ok(!g.made.has('bcl-notes-pr-7-tfstate'));
  assert.deepEqual(await listPreviews(dir, env, g.exec), []);
});

test('the main environment is made as before; a preview names the main connector and gives its database a name of its own', () => {
  const main = gcpTerraform(env);
  assert.match(main, /google_vpc_access_connector" "connector"/);
  assert.match(main, /name\s+= "bcl-notes-test-db"/);
  assert.doesNotMatch(main, /random_id|condition \{/);
  // PostgreSQL 16 gets Enterprise Plus unless it is said, and that has no shared-core machine.
  assert.match(main, /edition = "ENTERPRISE"\s+tier\s+= "db-f1-micro"/);
  const p = gcpTerraform(previewEnv(env, 7));
  assert.match(p, /connector = "projects\/my-project-1\/locations\/us-central1\/connectors\/bcl-notes-test"/);
  assert.match(p, /name\s+= "bcl-notes-pr-7-db-\$\{random_id\.db\.hex\}"/);
  // The user and the database go with their server, and the account reaches no other database of the project.
  assert.equal(p.match(/deletion_policy = "ABANDON"/g)!.length, 2);
  assert.match(p, /roles\/cloudsql\.client[\s\S]{0,400}expression = "resource\.type == 'sqladmin\.googleapis\.com\/Instance' && resource\.name == 'projects\/my-project-1\/instances\/\$\{google_sql_database_instance\.db\.name\}'"/);
  assert.doesNotMatch(p, /google_vpc_access_connector\.|google_service_networking_connection|global_address/);
});
