// Pull requests take turns in the one test environment (docs/thanos-environments.md section 5a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileStore, sharedStore, type SharedStore } from '../src/shared-store.ts';
import { deployInTurn, releasedPath, turnStore } from '../src/deploy-in-turn.ts';
import { endTurn, isActive, releaseTurn, startTesting, takeTurn, type Turn } from '../src/turns.ts';
import { pullMovedOn } from '../src/pr-post.ts';
import { readDeployment, validateEnvironment, writeInfra, writeJson } from '../src/record.ts';
import type { Exec, ExecResult } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const cli = join(import.meta.dirname, '..', 'cli.ts');
const sample = join(import.meta.dirname, '..', 'sample-product');
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-turn-')));
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function thanos(dir: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; json: any; err: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of ['CODEBUILD_BUILD_ID', 'BCL_CI_REPO', 'BCL_CI_PR_NUMBER']) delete env[k];
  return new Promise((done) => {
    const c = spawn(process.execPath, [cli, ...args, '--product', 'notes', '--state-dir', dir], { env });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => done({ code, json: out.trim() ? JSON.parse(out) : undefined, err }));
  });
}
const deployArgs = (pr: number, sha: string, wait = '0') => ['deploy', '--sha', sha, '--build-dir', sample, '--pr', String(pr), '--take-turn', '--wait-minutes', wait];

test('a second pull request does not replace a version under test; it deploys after the first is released', async () => {
  const dir = tmp();
  await thanos(dir, ['env', 'set', '--cloud', 'local', '--environment', 'test']);
  await thanos(dir, ['apply']);
  try {
    const first = await thanos(dir, deployArgs(7, A));
    assert.equal(first.json.status, 'deployed', first.err);
    const second = await thanos(dir, deployArgs(8, B));
    assert.equal(second.code, 1);
    assert.match(second.json.reason, /pull request #7/);
    const running = async () => ((await (await fetch(new URL('/health', first.json.url))).json()) as { sha: string }).sha;
    assert.equal(await running(), A, 'the version under test is still running');
    assert.equal((await thanos(dir, ['deployment'])).json.sha, A, 'and still recorded');
    // A deploy by hand does not go around it either, unless told to.
    assert.match((await thanos(dir, ['deploy', '--sha', B, '--build-dir', sample])).err, /pull request #7/);
    // QA of another version cannot end this turn.
    assert.equal((await thanos(dir, ['turn', 'release', '--pr', '7', '--sha', B])).json.released, false);
    const waiting = thanos(dir, deployArgs(8, B, '1'), { BCL_TURN_POLL_SECONDS: '1' });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await running(), A);
    assert.equal((await thanos(dir, ['turn', 'release', '--pr', '7', '--sha', A])).json.released, true);
    const done = await waiting;
    assert.equal(done.json.status, 'deployed', done.err);
    assert.equal(done.json.sha, B);
    assert.ok(Date.parse(done.json.turn.expiresAt) > Date.now());
    assert.equal((await thanos(dir, ['turn', 'show'])).json.holder.pr, 8);
  } finally { await thanos(dir, ['destroy']); }
});

const now = { waitMinutes: 0 };
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', missing: false });
const no = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr, missing: false });

/** Stand-in object storage that keeps the conditional-write rules of S3 and Cloud Storage, with their real messages. */
function objectStorage() {
  const objects = new Map<string, { body: string; gen: number }>();
  let gen = 100;
  const calls: string[] = [];
  const set = (k: string, file: string, wanted: string) => {
    const cur = objects.get(k);
    if (wanted !== String(cur?.gen ?? 0)) return false;
    objects.set(k, { body: readFileSync(file, 'utf8'), gen: ++gen });
    return true;
  };
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    await new Promise((r) => setTimeout(r, Math.random() * 5));
    const opt = (n: string) => args[args.indexOf(n) + 1]!;
    if (cmd === 'aws') {
      const k = opt('--bucket') + '/' + opt('--key');
      const o = objects.get(k);
      if (args[1] === 'get-object') { if (!o) return no('An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist.'); writeFileSync(args[6]!, o.body); return ok(JSON.stringify({ ETag: `"${o.gen}"` })); }
      return set(k, opt('--body'), args.includes('--if-none-match') ? '0' : opt('--if-match').replaceAll('"', '')) ? ok('{}') : no('An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold');
    }
    if (args[1] === 'objects') { const o = objects.get(args[3]!); return o ? ok(o.gen + '\n') : no(`ERROR: (gcloud.storage.objects.describe) ${args[3]} not found: 404.`); }
    if (args[1] === 'cat') { const [k, g] = args[2]!.split('#'); const o = objects.get(k!); return o && String(o.gen) === g ? ok(o.body) : no('ERROR: matched no objects'); }
    return set(args[3]!, args[2]!, args.find((a) => a.startsWith('--if-generation-match='))!.split('=')[1]!) ? ok() : no('ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.');
  };
  return { exec, calls, objects };
}
const awsEnv = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: '203.0.113.0/24' }).record!;
const gcpEnv = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }).record!;

for (const [name, make] of [
  ['AWS', () => sharedStore('', awsEnv, 'turns', objectStorage().exec)],
  ['GCP', () => sharedStore('', gcpEnv, 'turns', objectStorage().exec)],
  ['local', async () => fileStore(join(tmp(), 'turns'))],
] as const) {
  test(`${name}: of many versions that want the environment at once, exactly one gets it, every round`, async () => {
    const store: SharedStore = await make();
    for (let round = 0; round < 5; round++) {
      const got = await Promise.all(Array.from({ length: 12 }, (_, i) => takeTurn(store, { pr: i + 1, sha: A }, now)));
      const taken = got.filter((g) => 'taken' in g);
      assert.equal(taken.length, 1);
      const turn = (taken[0] as { taken: Turn }).taken;
      for (const g of got) if ('busy' in g) assert.equal(g.busy.id, turn.id);
      assert.ok(await endTurn(store, turn));
    }
  });
}

test('separate processes on one machine cannot take one turn twice', async () => {
  const dir = join(tmp(), 'turns');
  const script = `import { fileStore } from ${JSON.stringify(join(import.meta.dirname, '../src/shared-store.ts'))};\nimport { takeTurn } from ${JSON.stringify(join(import.meta.dirname, '../src/turns.ts'))};\nconst r = await takeTurn(fileStore(${JSON.stringify(dir)}), { pr: Number(process.env.PR), sha: 'a' }, { waitMinutes: 0 });\nconsole.log('taken' in r ? 'taken' : 'busy');`;
  const outs = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<string>((done) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, PR: String(i + 1) } });
    let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => done(o.trim()));
  })));
  assert.deepEqual(outs.sort(), ['busy', 'busy', 'busy', 'busy', 'busy', 'taken']);
});

test('a turn ends at its expiry; its old holder then cannot change or end the next one', async () => {
  const store = fileStore(join(tmp(), 'turns'));
  const first = (await takeTurn(store, { pr: 7, sha: A }, now) as { taken: Turn }).taken;
  assert.ok(Date.parse(first.expiresAt) > Date.now() + 30 * 60_000, 'a running deploy is not cut short');
  const v = await store.read<Turn>();
  await store.write({ ...first, expiresAt: new Date(Date.now() - 1).toISOString() }, v!.version);
  const second = (await takeTurn(store, { pr: 8, sha: B }, now) as { taken: Turn }).taken;
  assert.equal(await startTesting(store, first, 60), undefined);
  assert.equal(await endTurn(store, first), undefined);
  assert.equal((await store.read<Turn>())!.value.id, second.id);
  assert.ok(isActive({ ...second, expiresAt: 'unreadable' }), 'an unreadable expiry counts as in use');
});

test('without a portal, what Tessa told it comes with the job and frees the environment for the next version', async () => {
  const dir = tmp();
  const env = validateEnvironment({ product: 'notes', cloud: 'local', environment: 'test' }).record!;
  const store = await turnStore({ stateDir: dir, env });
  const first = (await takeTurn(store, { pr: 7, sha: A }, now) as { taken: Turn }).taken;
  await startTesting(store, first, 60);
  const say = (sha: string, at: number) => writeJson(releasedPath(dir, 'notes', 'test'), { pr: 7, sha, at: new Date(at).toISOString() });
  for (const [sha, at] of [[B, Date.now() + 1_000], [A, Date.parse(first.takenAt) - 1]] as const) {
    await say(sha, at);
    assert.ok('busy' in await takeTurn(store, { pr: 8, sha: B }, now), 'another version, or an earlier turn of this one');
  }
  await say(A, Date.now() + 1_000);
  assert.ok('taken' in await takeTurn(store, { pr: 8, sha: B }, now));
});

test('a pull request replaces its own version once it is up, not while it is being deployed', async () => {
  const store = fileStore(join(tmp(), 'turns'));
  const first = (await takeTurn(store, { pr: 7, sha: A }, now) as { taken: Turn }).taken;
  assert.ok('busy' in await takeTurn(store, { pr: 7, sha: B }, now));
  assert.equal((await releaseTurn(store, { pr: 7, sha: A })).released, false, 'QA cannot end a running deploy');
  await startTesting(store, first, 60);
  assert.ok('taken' in await takeTurn(store, { pr: 7, sha: B }, now));
});

test('a write whose answer was lost still counts; a store that cannot be read is an error, not a free environment', async () => {
  const s = fileStore(join(tmp(), 'turns'));
  let lose = true;
  const lossy: SharedStore = { read: () => s.read(), write: async (v, r) => { const w = await s.write(v, r); if (lose) { lose = false; return false; } return w; } };
  assert.ok('taken' in await takeTurn(lossy, { pr: 7, sha: A }, now));
  for (const env of [awsEnv, gcpEnv]) {
    const store = await sharedStore('', env, 'turns', async () => no('AccessDenied'));
    await assert.rejects(takeTurn(store, { pr: 7, sha: A }, now), /could not be read/);
  }
});

test('a version that is no longer the head gives up waiting', async () => {
  const srv = createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(q.url!.endsWith('/9') ? { state: 'closed', head: { sha: A } } : { state: 'open', head: { sha: B } })); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const env = { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + (srv.address() as { port: number }).port, THANOS_GITHUB_TOKEN: 'tok' };
  try {
    assert.match((await pullMovedOn('o/r', 7, A, env))!, /moved on to bbbb/);
    assert.equal(await pullMovedOn('o/r', 7, B, env), undefined);
    assert.match((await pullMovedOn('o/r', 9, A, env))!, /closed/);
    assert.equal(await pullMovedOn('o/r', 7, A, {}), undefined, 'without GitHub it just waits');
  } finally { srv.close(); }
  const store = fileStore(join(tmp(), 'turns'));
  await takeTurn(store, { pr: 1, sha: B }, now);
  let looks = 0;
  assert.deepEqual(await takeTurn(store, { pr: 7, sha: A }, { waitMinutes: 5, pollMs: 5, superseded: async () => (++looks > 2 ? 'moved' : undefined) }), { superseded: 'moved' });
});

test('a failed deploy gives the environment back at once, and a busy one changes and records nothing', async () => {
  const dir = tmp();
  await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  const s3 = objectStorage();
  const ecs: string[] = [];
  const exec: Exec = async (cmd, args, o) => args[0] === 's3api' ? s3.exec(cmd, args, o) : args[0] === 's3' ? ok() : (ecs.push(args.join(' ')), no('refused'));
  const input = { stateDir: dir, env: awsEnv, sha: A, pr: 7, image: 'x', allowRealCloud: true };
  const r = await deployInTurn(input, { waitMinutes: 0, testMinutes: 60, publish: true }, exec);
  assert.equal('record' in r && r.record.status, 'failed');
  const store = await sharedStore(dir, awsEnv, 'turns', exec);
  assert.equal(isActive((await store.read<Turn>())!.value), false);
  assert.equal(await startTesting(store, (await takeTurn(store, { pr: 1, sha: B }, now) as { taken: Turn }).taken, 60).then((t) => t?.phase), 'testing');
  const [before, calls] = [await readDeployment(dir, 'notes', 'test'), ecs.length];
  const busy = await deployInTurn({ ...input, pr: 8 }, { waitMinutes: 0, testMinutes: 60, publish: true }, exec);
  assert.ok('notDeployed' in busy && /pull request #1/.test(busy.reason));
  assert.equal(ecs.length, calls);
  assert.deepEqual(await readDeployment(dir, 'notes', 'test'), before);
});
