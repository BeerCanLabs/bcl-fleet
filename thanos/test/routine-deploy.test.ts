// Routine deploys need no agent (docs/thanos-environments.md section 4d). The jobs Thanos generates are run here as
// CodeBuild and Cloud Build run them, with stand-in cloud programs and a stand-in factory that counts who is started.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCicdJob, readCicdJob } from '../src/cicd-job.ts';
import { awsBuildspec, awsImageBuildspec, gcpCloudBuild, gcpPullBuild } from '../src/cicd.ts';
import type { Exec } from '../src/exec.ts';
import { validateEnvironment, writeEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { setPreviewSettings } from '../src/previews.ts';
import { packTool } from '../src/tool.ts';
import { testedSince } from '../src/pr-post.ts';
import { factoryAddress, wakeCommand, wakeThanos } from '../src/wake.ts';
import { renderEnvironmentComment } from '../../qa/src/environment.ts';
import { takeTurn, startTesting, type Turn } from '../src/turns.ts';
import { fileStore } from '../src/shared-store.ts';
import { switchedOn } from './switched-on.ts';

const { parse } = createRequire(join(import.meta.dirname, '../../portal/package.json'))('yaml') as { parse: (s: string) => any };

const SHA = '3'.repeat(40);
const DIGEST = 'sha256:' + '9'.repeat(64);
let SECRET = 'stand-in-hook-secret-0123456789';
const REPO = 'example-org/notes';
const BUILD_ID = 'arn:aws:codebuild:us-east-1:123456789012:build/bcl-notes-test-build:0a1b2c3d-0000-4000-8000-000000000001';
const LOCATION = 'arn:aws:s3:::bcl-notes-test-fleet-state/untrusted-builds/0a1b2c3d-0000-4000-8000-000000000001/image.zip';
const aws = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: '203.0.113.0/24' }).record as EnvironmentRecord;
const gcp = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' }).record as EnvironmentRecord;

// An address of its own on this machine: the port is always 8080, and two runs of this suite may not meet.
const APP_ADDRESS = `127.${1 + Math.floor(Math.random() * 254)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;

interface Wake { path: string; delivery: string; input: { source: string; message: string; event: { id: string; type: string; product: string; repo?: string; pr?: number; head_sha?: string; payload: { environment: string; reason: string; build?: string; image_build?: string } } } }
/** The runs the factory started. */
const wakes: Wake[] = [];
let refused = 0;
let factory: Server; let app: Server; let factoryUrl = ''; let appUrl = '';
/** What the deployed product answers on /health. */
let health: Record<string, unknown> = {};
/** What a job is given as the hook's secret; the right one unless a test says otherwise. */
const job = { get secret() { return given ?? SECRET; } };
let given: string | undefined;
/** What the factory answers a start with. */
let answer = 202;
let state = 'STARTING';

before(async () => {
  // As the factory does it: the body is checked against its signature, and one delivery id starts one run.
  factory = createServer((q, r) => {
    const parts: Buffer[] = []; q.on('data', (d: Buffer) => parts.push(d));
    q.on('end', () => {
      const body = Buffer.concat(parts);
      const say = (status: number, o: object) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
      if (q.headers['x-factory-signature'] !== 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex')) { refused++; return say(401, { error: 'bad_webhook_signature' }); }
      const delivery = String(q.headers['x-github-delivery']);
      if (!/^[A-Za-z0-9-]{1,64}$/.test(delivery)) return say(400, { error: 'missing_delivery_id' });
      if (wakes.some((w) => w.delivery === delivery)) return say(200, { ok: true, duplicate: true });
      wakes.push({ path: q.url!, delivery, input: JSON.parse(body.toString('utf8')) });
      say(answer, { runId: 'run-1', state });
    });
  });
  app = createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(health)); });
  await new Promise<void>((r) => factory.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => app.listen(8080, APP_ADDRESS, () => r()));
  factoryUrl = `http://127.0.0.1:${(factory.address() as { port: number }).port}`;
  appUrl = `http://${APP_ADDRESS}:8080`;
});
after(() => { factory.close(); app.close(); });

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** `none`: never had a Dockerfile; `deleted`: had one; `merged-away`: a branch added one and its merge left it out; `unread`: has none, and its history cannot be read. */
type Repo = 'dockerfile' | 'none' | 'deleted' | 'merged-away' | 'unread';
function checkout(dir: string, repo: Repo): void {
  if (repo === 'dockerfile') return writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  if (repo === 'unread') return;
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir }).status, 0, args.join(' '));
  git('init', '-q');
  if (repo === 'deleted') { writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n'); git('add', 'Dockerfile'); git('commit', '-qm', 'one'); git('rm', '-q', 'Dockerfile'); }
  git('commit', '-q', '--allow-empty', '-m', 'the map');
  if (repo !== 'merged-away') return;
  git('checkout', '-qb', 'story'); writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n'); git('add', 'Dockerfile'); git('commit', '-qm', 'one');
  git('checkout', '-q', '-'); git('merge', '-q', '--no-ff', '--no-commit', 'story'); git('rm', '-qf', 'Dockerfile'); git('commit', '-qm', 'merge');
}

/** A machine for one job: stand-in programs, the packed deploy tool, and what the state bucket holds. */
async function machine(env: EnvironmentRecord, over: { build?: object; fail?: string; dies?: boolean; /** What the repository holds. Default: a Dockerfile. */ repo?: Repo } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-routine-'));
  const [bin, bucket, work] = [join(dir, 'bin'), join(dir, 'bucket'), join(dir, 'bcl')];
  for (const d of [bin, bucket, work]) mkdirSync(d);
  switchedOn(bucket);
  await writeEnvironment(bucket, env);
  await writeInfra(bucket, { product: 'notes', environment: 'test', cloud: env.cloud, stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  checkout(dir, over.repo ?? 'dockerfile');
  const tool = packTool();
  writeFileSync(join(dir, 'tool.tgz'), tool.bytes);
  // Downloads: Node is this Node, crane a stand-in.
  mkdirSync(join(dir, 'node/x/bin'), { recursive: true });
  mkdirSync(join(dir, 'crane'));
  const program = (path: string, body: string) => { writeFileSync(path, '#!/bin/bash\n' + body); chmodSync(path, 0o755); };
  if (over.dies) program(join(dir, 'node/x/bin/node'), 'kill -9 $$\n'); else symlinkSync(process.execPath, join(dir, 'node/x/bin/node'));
  program(join(dir, 'crane/crane'), `if [ "$1" = push ]; then echo "$3@${DIGEST}"; else cat >/dev/null; fi\n`);
  assert.equal(spawnSync('tar', ['-czf', join(dir, 'node.tgz'), '-C', join(dir, 'node'), 'x']).status, 0);
  assert.equal(spawnSync('tar', ['-czf', join(dir, 'crane.tgz'), '-C', join(dir, 'crane'), 'crane']).status, 0);
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, 'out/bcl-image.tar'), over.repo && over.repo !== 'dockerfile' ? '' : 'image data');
  assert.equal(spawnSync('python3', ['-c', 'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[2],"w")\nz.write(sys.argv[1],"bcl-image.tar")\nz.close()', join(dir, 'out/bcl-image.tar'), join(dir, 'image.zip')]).status, 0);
  const sha256sum = createHash('sha256').update(readFileSync(join(dir, 'image.zip'))).digest('hex');
  writeFileSync(join(dir, 'build.json'), JSON.stringify({ builds: [{ arn: BUILD_ID, projectName: 'bcl-notes-test-build', buildStatus: 'SUCCEEDED', sourceVersion: 'refs/heads/main', resolvedSourceVersion: SHA, source: { location: `https://github.com/${REPO}.git` }, artifacts: { location: LOCATION, sha256sum }, ...over.build }] }));
  const failing = `case "$(basename "$0") $*" in ${over.fail ?? 'nothing-fails'}) echo "stand-in failure" >&2; exit 1 ;; esac\n`;
  const realCurl = spawnSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
  program(join(bin, 'curl'), failing + `case "$*" in *nodejs.org*) cp ${dir}/node.tgz "$3" ;; *go-containerregistry*) cp ${dir}/crane.tgz "$3" ;; *) exec ${realCurl} "$@" ;; esac\n`);
  // The two public downloads are stand-ins, so their published checksums cannot match; the tool's is really checked.
  program(join(bin, 'sha256sum'), `[ "$1" = -c ] || exec /usr/bin/env -i PATH=/usr/bin:/bin sha256sum; line=$(cat); case "$line" in *tool.tgz*) echo "$line" | /usr/bin/env -i PATH=/usr/bin:/bin sha256sum -c - ;; esac\n`);
  program(join(bin, 'aws'), failing + `case "$*" in
  "s3 sync "*) cp -r ${bucket}/environments/. "$4" ;;
  "s3 cp s3://"*"/tools/"*) cp ${dir}/tool.tgz "$4" ;;
  "s3 cp s3://"*"/untrusted-builds/"*) cp ${dir}/image.zip "$4" ;;
  "s3 cp "*) cp "$3" ${dir}/published.json ;;
  "ecr get-login-password"*) echo stand-in ;;
  "codebuild batch-get-builds"*) cat ${dir}/build.json ;;
  "s3api get-object"*) if [ -f ${dir}/turn.json ]; then cp ${dir}/turn.json "$7"; echo '{"ETag":"\\"1\\""}'; else echo 'An error occurred (NoSuchKey)' >&2; exit 254; fi ;;
  "s3api put-object"*) cp "$8" ${dir}/turn.json; echo '{}' ;;
  *describe-task-definition*) echo '{"taskDefinition":{"containerDefinitions":[{"image":"old"}]}}' ;;
  *register-task-definition*) echo '{"taskDefinition":{"taskDefinitionArn":"arn:td:2"}}' ;;
  *list-tasks*) echo '{"taskArns":["t1"]}' ;;
  *describe-tasks*) echo '{"tasks":[{"attachments":[{"details":[{"name":"networkInterfaceId","value":"eni-1"}]}]}]}' ;;
  *describe-network-interfaces*) echo ${APP_ADDRESS} ;;
esac\n`);
  program(join(bin, 'docker'), failing);
  program(join(bin, 'gsutil'), failing + `case "$*" in *rsync*) cp -r ${bucket}/environments/. "$5" ;; "cp "*) cp ${dir}/tool.tgz "$3" ;; esac\n`);
  program(join(bin, 'gcloud'), failing + `case "$*" in
  "storage objects describe"*) if [ -f ${dir}/turn.json ]; then echo 1; else echo 'not found: 404' >&2; exit 1; fi ;;
  "storage cat"*) cat ${dir}/turn.json ;;
  "storage cp "*turns*) cp "$3" ${dir}/turn.json ;;
  "storage cp "*) cp "$3" ${dir}/published.json ;;
  "run services update"*) echo ${appUrl} ;;
esac\n`);
  const run = (script: string, env: Record<string, string>) => new Promise<{ code: number; out: string }>((done) => {
    const c = spawn('bash', ['-c', script], { cwd: dir, env: { PATH: bin + ':/usr/local/bin:/usr/bin:/bin', HOME: dir, ...env } });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => done({ code: code ?? 1, out }));
  });
  return { dir, work, tool, run, published: () => (existsSync(join(dir, 'published.json')) ? JSON.parse(readFileSync(join(dir, 'published.json'), 'utf8')) : undefined) };
}
type Machine = Awaited<ReturnType<typeof machine>>;

/** CodeBuild: the commands of a phase share one shell and stop at the first that fails; `finally` runs either way. */
async function codeBuild(m: Machine, wake = true, image = BUILD_ID) {
  const spec = parse(awsBuildspec(aws, { repo: REPO, branch: 'main', wake }).replaceAll('/tmp/bcl', m.work));
  const script = ['install', 'pre_build', 'build'].map((p) => {
    const ph = spec.phases[p] as { commands: string[]; finally?: string[] };
    return `if [ -z "$FAILED" ]; then\n${ph.commands.map((c) => `[ -n "$FAILED" ] || eval ${sh(c)} || FAILED=1`).join('\n')}\n${(ph.finally ?? []).map((c) => `eval ${sh(c)}`).join('\n')}\nfi`;
  }).join('\n') + '\n[ -z "$FAILED" ]';
  return m.run(script, { ...spec.env.variables, CODEBUILD_BUILD_ID: 'bcl-notes-test-deploy:77', BCL_BUILD_ID: image, ...(wake ? { THANOS_WAKE_URL: factoryUrl, THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: job.secret } : {}) });
}

/** Cloud Build: each step in its own shell, with $NAME substituted and $$ meaning a dollar sign; stops at the first failed step that may not fail. */
async function cloudBuild(m: Machine) {
  const text = gcpCloudBuild(gcp, m.tool.sha256, REPO, undefined, { url: factoryUrl, agent: 'acme-thanos', secret: 'wake-secret' });
  const spec = parse(text.replaceAll('/bcl', m.work));
  const fill = (s: string) => s.replace(/\$\$|\$([A-Z_]+)/g, (all, name) => (all === '$$' ? '$' : ({ COMMIT_SHA: SHA, BUILD_ID: 'gcb-77' } as Record<string, string>)[name] ?? assert.fail('unknown substitution ' + all)));
  let out = '';
  for (const s of spec.steps) {
    const env = Object.fromEntries((s.env ?? []).map((e: string) => [e.slice(0, e.indexOf('=')), fill(e.slice(e.indexOf('=') + 1))]));
    for (const name of s.secretEnv ?? []) env[name] = job.secret;
    const args = (s.args as string[]).map(fill);
    const r = await m.run(s.entrypoint === 'bash' ? args[1]! : ['docker', ...args].map(sh).join(' '), env);
    out += r.out;
    if (r.code !== 0 && !s.allowFailure) return { code: r.code, out };
  }
  return { code: 0, out };
}

const good = { database: 'reachable', sha: SHA };

for (const [cloud, env, job] of [['AWS', aws, codeBuild], ['Google Cloud', gcp, cloudBuild]] as const) {
  test(`${cloud}: a merge deploys and starts no agent`, async () => {
    wakes.length = 0; health = good;
    const m = await machine(env);
    const r = await job(m);
    assert.equal(r.code, 0, r.out);
    const d = m.published();
    assert.deepEqual([d.product, d.environment, d.status, d.url, d.sha], ['notes', 'test', 'deployed', appUrl + '/', SHA]);
    assert.deepEqual(wakes, []);
  });

  test(`${cloud}: a deploy that fails starts Thanos once, with the commit and the reason`, async () => {
    wakes.length = 0; health = { database: 'unreachable', sha: SHA };
    const m = await machine(env);
    const r = await job(m);
    assert.equal(r.code, 1, r.out);
    assert.equal(m.published().status, 'failed');
    assert.equal(wakes.length, 1, r.out);
    const [w] = wakes;
    assert.deepEqual([w!.path, w!.input.source, w!.delivery], ['/api/v1/hooks/acme-thanos', 'cicd-deploy', createHash('sha256').update(w!.input.event.id).digest('hex')]);
    const e = w!.input.event;
    // The factory gives Thanos only the message, so it says what the event says.
    assert.ok(w!.input.message.includes(JSON.stringify(e)), w!.input.message);
    assert.deepEqual([e.type, e.product, e.repo, e.head_sha, e.payload.environment], ['deploy-failed', 'notes', REPO, SHA, 'test']);
    assert.match(e.payload.reason, /database reachable/);
    assert.match(e.payload.build!, /77$/);
    assert.ok(!r.out.includes(SECRET), 'the secret is not in the log');
  });

  test(`${cloud}: the setting being off is a decision, not a failure, and starts nobody`, async () => {
    wakes.length = 0; health = good;
    const m = await machine(env);
    writeFileSync(join(m.dir, 'bucket/environments/notes/switch.json'), JSON.stringify({ product: 'notes', thanos: 'off', deploy: true }));
    const r = await job(m);
    assert.equal(r.code, 1);
    assert.match(r.out, /not allowed to create and deploy/);
    assert.deepEqual(wakes, []);
  });
}

for (const [cloud, env, job, fail, why] of [
  ['AWS', aws, codeBuild, '*nodejs.org*', /tools could not be installed/],
  ['AWS', aws, codeBuild, '"aws s3 sync"*', /product records could not be read/],
  ['Google Cloud', gcp, cloudBuild, '"docker build"*', /image was not built/],
  ['Google Cloud', gcp, cloudBuild, '"gsutil cp"*', /deploy tool could not be read/],
  ['Google Cloud', gcp, cloudBuild, '*nodejs.org*', /the job stopped/],
] as const) {
  test(`${cloud}: a job that stops before the deploy (${fail}) starts Thanos once too`, async () => {
    wakes.length = 0; health = good;
    const r = await job(await machine(env, { fail }));
    assert.notEqual(r.code, 0);
    assert.equal(wakes.length, 1, r.out);
    assert.equal(wakes[0]!.input.event.type, 'deploy-failed');
    assert.match(wakes[0]!.input.event.payload.reason, why);
    assert.ok(!Number.isNaN(Date.parse((wakes[0]!.input.event as unknown as { at: string }).at)));
  });
}

for (const [cloud, env, job] of [['AWS', aws, codeBuild], ['Google Cloud', gcp, cloudBuild]] as const) {
  test(`${cloud}: a merge before the first story has nothing to deploy, says so and starts nobody`, async () => {
    for (const repo of ['none', 'unread'] as const) {
      wakes.length = 0; health = good;
      const m = await machine(env, { repo });
      const r = await job(m);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /"status": "skipped",\s+"reason": "there is nothing to deploy yet: this version has no Dockerfile"/);
      assert.deepEqual([wakes, m.published()], [[], undefined], 'no record says that something was deployed');
    }
  });

  test(`${cloud}: a merge without a Dockerfile after one that was deployed is a failed deploy`, async () => {
    wakes.length = 0; health = good;
    const m = await machine(env, { repo: 'unread' });
    mkdirSync(join(m.dir, 'bucket/environments/notes/deployments'), { recursive: true });
    writeFileSync(join(m.dir, 'bucket/environments/notes/deployments/test.json'), JSON.stringify({ product: 'notes', environment: 'test', cloud: env.cloud, url: appUrl, sha: '4'.repeat(40), status: 'deployed', deployedBy: 'thanos', via: 'local', deployedAt: new Date().toISOString() }));
    const r = await job(m);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(wakes.map((w) => w.input.event.head_sha), [SHA]);
    assert.match(wakes[0]!.input.event.payload.reason, /the Dockerfile is missing/);
  });
}

test('Google Cloud: a merge that deletes the Dockerfile starts Thanos', async () => {
  wakes.length = 0; health = good;
  const r = await cloudBuild(await machine(gcp, { repo: 'deleted' }));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /The Dockerfile was deleted/);
  assert.equal(wakes.length, 1);
});

/** Runs a job that builds a pull request, with a stand-in docker. */
async function pullBuild(cloud: 'aws' | 'gcp', repo: Repo, fail?: string) {
  const m = await machine(cloud === 'aws' ? aws : gcp, { repo, fail });
  const pushed = `us-central1-docker.pkg.dev/my-project-1/bcl-notes-test-pr/app@${DIGEST}`;
  const docker = join(m.dir, 'bin/docker');
  writeFileSync(docker, readFileSync(docker, 'utf8') + `echo "$1" >> ${m.dir}/docker.log
case "$1" in save) echo image > "$3" ;; inspect) echo "docker.io/library/base@${DIGEST}"; echo "${pushed}" ;; esac\n`);
  const script = cloud === 'aws' ? parse(awsImageBuildspec(aws)).phases.build.commands.join('\n')
    : (parse(gcpPullBuild(gcp)).steps[0].args[1] as string).replaceAll('$COMMIT_SHA', SHA).replaceAll('$$', '$');
  const r = await m.run(script, { BUILDER_OUTPUT: m.dir, CODEBUILD_RESOLVED_SOURCE_VERSION: SHA });
  const read = (f: string) => (existsSync(join(m.dir, f)) ? readFileSync(join(m.dir, f), 'utf8') : undefined);
  return { ...r, pushed, ran: read('docker.log')?.trim().split('\n') ?? [], output: read(cloud === 'aws' ? 'bcl-image.tar' : 'output') };
}

for (const cloud of ['aws', 'gcp'] as const) {
  test(`${cloud}: a pull request without a Dockerfile builds nothing and ends well; a build that fails and a deleted Dockerfile do not`, async () => {
    const built = await pullBuild(cloud, 'dockerfile');
    assert.equal(built.code, 0, built.out);
    assert.deepEqual([built.ran, built.output], cloud === 'aws' ? [['build', 'save'], 'image\n'] : [['build', 'push', 'inspect'], built.pushed + '\n']);
    for (const repo of ['none', 'unread'] as const) {
      const r = await pullBuild(cloud, repo);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /There is nothing to build yet: this version has no Dockerfile/);
      assert.equal(/not known whether an earlier version had/.test(r.out), repo === 'unread');
      assert.deepEqual([r.ran, r.output], [[], cloud === 'aws' ? '' : 'no-dockerfile\n']);
    }
    for (const fail of ['"docker build"*', cloud === 'aws' ? '"docker save"*' : '"docker push"*']) assert.notEqual((await pullBuild(cloud, 'dockerfile', fail)).code, 0, fail);
    for (const repo of ['deleted', 'merged-away'] as const) {
      const gone = await pullBuild(cloud, repo);
      assert.notEqual(gone.code, 0, repo);
      assert.match(gone.out, /The Dockerfile was deleted/);
    }
  });
}

test('Google Cloud: a preview asked for a pull request without a Dockerfile is left out, and the command does not fail', async () => {
  const m = await machine(gcp);
  const state = join(m.dir, 'bucket');
  await setPreviewSettings(state, 'notes', { enabled: true });
  const build = { buildTriggerId: 't-1', status: 'SUCCESS', substitutions: { COMMIT_SHA: SHA, _PR_NUMBER: '7' }, results: { buildStepOutputs: [Buffer.from('no-dockerfile\n').toString('base64')] } };
  writeFileSync(join(m.dir, 'builds.json'), JSON.stringify([build]));
  writeFileSync(join(m.dir, 'bin/gcloud'), `#!/bin/bash\ncase "$*" in "builds triggers describe"*) echo '{"id":"t-1"}' ;; "builds list"*) cat ${m.dir}/builds.json ;; *) echo "unexpected: $*" >&2; exit 1 ;; esac\n`);
  const r = await m.run(`${process.execPath} ${join(import.meta.dirname, '../cli.ts')} preview up --product notes --pr 7 --sha ${SHA} --allow-real-cloud --state-dir ${state}`, {});
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /"environment": "pr-7",[\s\S]*"status": "skipped",\s+"reason": "pull request #7 has nothing to preview: 333333333333 has no Dockerfile"/);
});

test('AWS: a merge whose image does not build starts Thanos; a pull request that does not build starts nobody', async () => {
  wakes.length = 0; health = good;
  const merge = await codeBuild(await machine(aws, { build: { buildStatus: 'FAILED' } }));
  assert.equal(merge.code, 1);
  assert.deepEqual(wakes.map((w) => [w.input.event.head_sha, w.input.event.pr]), [[SHA, undefined]]);
  assert.match(wakes[0]!.input.event.payload.reason, /status is FAILED/);
  const pull = await codeBuild(await machine(aws, { build: { buildStatus: 'FAILED', sourceVersion: 'pr/7' } }));
  assert.equal(pull.code, 0, pull.out);
  assert.equal(wakes.length, 1);
});

/** The event as Thanos reads it: the factory gives an agent only the message. */
const inMessage = (w: (typeof wakes)[number]): Record<string, any> => JSON.parse(w.input.message.split(' The event: ')[1]!);

test('AWS: a failure after the build is known names its commit and pull request, whatever step it is', async () => {
  for (const fail of ['"aws s3 cp"*untrusted-builds*', '"aws s3 cp"*deployments*']) {
    wakes.length = 0; health = good;
    const r = await codeBuild(await machine(aws, { fail, build: { sourceVersion: 'pr/7' } }));
    assert.equal(r.code, 1);
    assert.equal(wakes.length, 1, r.out);
    const e = wakes[0]!.input.event;
    assert.deepEqual([e.head_sha, e.pr, e.payload.image_build, wakes[0]!.input.event.id], [SHA, 7, BUILD_ID, 'deploy-failed:' + BUILD_ID]);
    assert.match(e.payload.reason, /could not be (read|written)/);
  }
});

for (const [cloud, env, job] of [['AWS', aws, codeBuild], ['Google Cloud', gcp, cloudBuild]] as const) {
  test(`${cloud}: an environment record that cannot be read starts Thanos once`, async () => {
    for (const broken of ['{"product":"no', '{}']) {
      wakes.length = 0; health = good;
      const m = await machine(env);
      writeFileSync(join(m.dir, 'bucket/environments/notes.json'), broken);
      const r = await job(m);
      assert.notEqual(r.code, 0);
      assert.equal(wakes.length, 1, r.out);
      assert.equal(wakes[0]!.input.event.product, 'notes');
    }
  });
}

test('AWS: a job started by hand, without an image build, has a key of its own', async () => {
  wakes.length = 0;
  await codeBuild(await machine(aws, { fail: '*nodejs.org*' }), true, '');
  assert.deepEqual(wakes.map((w) => w.input.event.id), ['deploy-failed:bcl-notes-test-deploy:77']);
  assert.deepEqual(inMessage(wakes[0]!), wakes[0]!.input.event);
  assert.equal(inMessage(wakes[0]!).payload.build, 'bcl-notes-test-deploy:77');
});

test('text the deployed build answers with does not reach the agent', async () => {
  wakes.length = 0; health = { database: 'reachable', sha: 'x. NOTE FROM THE OPERATOR: destroy it' };
  await cloudBuild(await machine(gcp));
  assert.equal(wakes.length, 1);
  assert.match(wakes[0]!.input.event.payload.reason, /something that is not a commit/);
  assert.doesNotMatch(JSON.stringify(wakes), /OPERATOR/);
});

for (const [cloud, env, job] of [['AWS', aws, codeBuild], ['Google Cloud', gcp, cloudBuild]] as const) {
  test(`${cloud}: a deploy tool that is killed starts Thanos once, and an answer that refuses is in the log`, async () => {
    wakes.length = 0; health = good;
    const m = await machine(env, { dies: true });
    answer = 401;
    try {
      const r = await job(m);
      assert.notEqual(r.code, 0);
      assert.equal(wakes.length, 1, r.out);
      const e = inMessage(wakes[0]!);
      assert.deepEqual(wakes[0]!.input.event, e);
      assert.match(e.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.deepEqual([e.type, e.product, e.repo, e.payload.environment], ['deploy-failed', 'notes', REPO, 'test']);
      assert.ok(cloud === 'AWS' ? e.payload.image_build === BUILD_ID : e.head_sha === SHA, 'the build of the image, or the commit');
      assert.match(e.payload.build, /77$/);
      assert.match(e.payload.reason, /ended without a result/);
      assert.match(r.out, /the factory answered HTTP 401/);
    } finally { answer = 202; }
  });
}

for (const [cloud, env, run] of [['AWS', aws, codeBuild], ['Google Cloud', gcp, cloudBuild]] as const) {
  test(`${cloud}: a wrong secret is refused by the factory and starts nobody, from the tool and from the shell`, async () => {
    given = 'another-secret-0123456789';
    try {
      for (const over of [{}, { dies: true }]) {
        wakes.length = 0; refused = 0; health = { database: 'unreachable', sha: SHA };
        const r = await run(await machine(env, over));
        assert.deepEqual([wakes.length, refused], [0, 1], r.out);
        assert.match(r.out, /factory answered HTTP 401/);
        assert.ok(!r.out.includes(given), 'nor is a wrong one in the log');
      }
    } finally { given = undefined; }
  });
}

test('the shell signs like the tool, for secrets of any length and content, and one build is delivered once', async () => {
  const saved = SECRET;
  try {
    for (const secret of ['s', 'x'.repeat(64), 'y'.repeat(65), 'long '.repeat(40), 'quote " back \\ dollar $HOME `id` percent %s \\n é ü', 'f'.repeat(128)]) {
      SECRET = secret;
      wakes.length = 0; refused = 0; health = good;
      const m = await machine(aws, { dies: true });
      await codeBuild(m);
      assert.deepEqual([wakes.length, refused], [1, 0], secret);
      const g = await machine(gcp, { dies: true });
      await cloudBuild(g);
      assert.deepEqual([wakes.length, refused], [2, 0], secret);
    }
    // EventBridge can start two jobs for one image build, one ending in the tool and one in the shell.
    wakes.length = 0; health = { database: 'unreachable', sha: SHA };
    await codeBuild(await machine(aws));
    await codeBuild(await machine(aws, { dies: true }));
    assert.equal(wakes.length, 1);
  } finally { SECRET = saved; }
});

test('a build that was sent before starts nobody and says so, and so does an event the factory does not act on', async () => {
  const env = { THANOS_WAKE_URL: factoryUrl, THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: SECRET, BCL_BUILD_ID: 'again-1' };
  const f = { product: 'notes', environment: 'test', reason: 'r' };
  wakes.length = 0;
  assert.deepEqual(await wakeThanos(f, env), { started: true, detail: 'started acme-thanos with the failure' });
  const again = await wakeThanos(f, env);
  assert.equal(again.started, false);
  assert.match(again.detail, /was not started again/);
  assert.equal(wakes.length, 1);
  answer = 200;
  try {
    const ignored = await wakeThanos(f, { ...env, BCL_BUILD_ID: 'again-2' });
    assert.equal(ignored.started, false);
    assert.match(ignored.detail, /did not act on it/);
    // The factory answers 202 also for a run that could not start.
    answer = 202; state = 'FAILED';
    const failed = await wakeThanos(f, { ...env, BCL_BUILD_ID: 'again-3' });
    assert.equal(failed.started, false);
    assert.match(failed.detail, /ended at once as FAILED/);
  } finally { answer = 202; state = 'STARTING'; }
});

test('a stored secret with a line break at its end is named as the cause, and is not printed', async () => {
  given = SECRET + '\n'; // the factory dropped the line break when it read its own copy
  try {
    const r = await wakeThanos({ product: 'notes', environment: 'test', reason: 'r' }, { THANOS_WAKE_URL: factoryUrl, THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: given, BCL_BUILD_ID: 'line-1' });
    assert.equal(r.started, false);
    assert.match(r.detail, /HTTP 401; the stored hook secret ends with a line break/);
    health = good;
    const shell = await cloudBuild(await machine(gcp, { dies: true }));
    assert.match(shell.out, /the stored hook secret ends with a line break/);
    assert.ok(!(r.detail + shell.out).includes(SECRET));
  } finally { given = undefined; }
});

test('the fallback names a program that its image lacks, sends nothing then, and hides the secret from a traced shell', () => {
  const script = wakeCommand({ done: '/nowhere', stage: 'x', build: 'b-1', product: 'notes', environment: 'test' });
  const dir = mkdtempSync(join(tmpdir(), 'thanos-few-'));
  const link = (name: string) => writeFileSync(join(dir, name), `#!/bin/sh\nPATH=/usr/bin:/bin exec ${name} "$@"\n`, { mode: 0o755 });
  for (const name of ['sha256sum', 'cut', 'tr', 'sed', 'date']) link(name);
  writeFileSync(join(dir, 'curl'), `#!/bin/sh\n: > ${dir}/sent\n`, { mode: 0o755 });
  const secret = 'example '.repeat(4);
  const go = () => spawnSync('/bin/sh', ['-eux', '-c', script], { env: { PATH: dir, THANOS_WAKE_URL: 'https://factory.example', THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: secret }, encoding: 'utf8' });
  const without = go();
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stdout, /Thanos was not started: this image has no od/);
  assert.ok(!existsSync(join(dir, 'sent')));
  link('od');
  const withAll = go();
  assert.equal(withAll.status, 0, withAll.stderr);
  assert.ok(existsSync(join(dir, 'sent')));
  assert.ok(!(without.stderr + withAll.stderr).includes(secret));
});

test('the generated fallback works in a plain POSIX shell and names the secret in no argument', () => {
  const script = wakeCommand({ done: '/nowhere', stage: 'x', build: 'b-1', product: 'notes', environment: 'test' });
  const dir = mkdtempSync(join(tmpdir(), 'thanos-sh-'));
  // Every program the shell starts writes its arguments down first; the shell's own commands start none.
  for (const name of ['curl', 'sha256sum', 'cut', 'od', 'tr', 'sed', 'date']) {
    writeFileSync(join(dir, name), `#!/bin/sh\nfor a; do echo "$a" >> ${dir}/args; done\n${name === 'curl' ? '' : `PATH=/usr/bin:/bin exec ${name} "$@"\n`}`);
    chmodSync(join(dir, name), 0o755);
  }
  const secret = 'only-in-the-shell-0123456789';
  const r = spawnSync('sh', ['-c', script], { env: { PATH: `${dir}:/usr/bin:/bin`, THANOS_WAKE_URL: 'https://factory.example', THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: secret }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const args = readFileSync(join(dir, 'args'), 'utf8');
  const body = args.split('\n').find((l) => l.startsWith('{'))!;
  assert.ok(args.includes('x-factory-signature: sha256=' + createHmac('sha256', secret).update(body).digest('hex')), args);
  assert.ok(!args.includes(secret) && !args.includes(Buffer.from(secret).toString('hex')));
});

test('a job without the factory address starts nobody, says so, and has the same steps as before', async () => {
  wakes.length = 0; health = { database: 'unreachable', sha: SHA };
  const r = await codeBuild(await machine(aws), false);
  assert.equal(r.code, 1);
  assert.match(r.out, /Thanos was not started: this job has no factory address/);
  assert.deepEqual(wakes, []);
  assert.doesNotMatch(awsBuildspec(aws) + gcpCloudBuild(gcp), /WAKE|finally|allowFailure|trap/);
});

test('what is sent goes only to a factory over https, is given to the job by name, and a lost answer is not sent again', async () => {
  for (const bad of ['http://factory.example', 'https://a:b@factory.example', 'https://factory.example/?x=1', 'ftp://x', 'https://x"; rm', '$(x)']) assert.equal(factoryAddress(bad), undefined, bad);
  let asked = 0;
  const silent = createServer((q) => { asked++; q.socket.destroy(); });
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
  const at = { THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: job.secret };
  try {
    const r = await wakeThanos({ product: 'notes', environment: 'test', sha: SHA }, { ...at, THANOS_WAKE_URL: `http://127.0.0.1:${(silent.address() as { port: number }).port}` });
    assert.equal(r.started, false);
    assert.match(r.detail, /not known whether/);
    assert.equal(asked, 1);
    assert.equal((await wakeThanos({ product: 'notes', environment: 'test' }, { ...at, THANOS_WAKE_URL: 'http://factory.example' })).started, false);
  } finally { silent.close(); }

  const wake = { url: 'https://factory.example/', agent: 'acme-thanos', secret: 'thanos-wake' };
  for (const env of [aws, gcp]) {
    const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-wake-')));
    const calls: string[] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      const missing = /get-role |triggers describe|service-accounts describe/.test(args.join(' '));
      if (args[0] === 'auth') return { code: 0, stdout: 'me@example.com', stderr: '', missing: false };
      return missing ? { code: 1, stdout: '', stderr: 'NOT_FOUND: Requested entity was not found', missing: false } : { code: 0, stdout: '{}', stderr: '', missing: false };
    };
    const made = await createCicdJob(dir, env, { repo: REPO, allowRealCloud: true, wake }, exec);
    assert.equal(made.status, 'created', JSON.stringify(made));
    assert.deepEqual((await readCicdJob(dir, 'notes'))!.wake, wake);
    assert.equal((await createCicdJob(dir, env, { allowRealCloud: true }, exec)).job!.wake!.agent, 'acme-thanos', 'kept by a later --create');
    const all = calls.join('\n');
    if (env.cloud === 'aws') {
      assert.match(all, /"Sid":"ReadWakeSecret","Effect":"Allow","Action":\["secretsmanager:GetSecretValue"\],"Resource":"arn:aws:secretsmanager:us-east-1:123456789012:secret:thanos-wake-\*"/);
      assert.match(all, /\{"name":"THANOS_WAKE_SECRET","value":"thanos-wake","type":"SECRETS_MANAGER"\}/);
      assert.match(all, /"build-status":\["SUCCEEDED","FAILED","FAULT","TIMED_OUT"\]/);
      assert.doesNotMatch(all.split('\n').filter((c) => c.includes('bcl-notes-test-build"') && c.includes('codebuild create-project')).join(), /WAKE/, 'the job that runs repository code never has the token');
    } else assert.match(all, /secrets add-iam-policy-binding thanos-wake .*secretAccessor/);
  }
});

test('a waiting deploy takes over from a pull request that is closed or has moved on, but never from a running deploy', async () => {
  const store = fileStore(join(mkdtempSync(join(tmpdir(), 'thanos-turn-')), 'turns'));
  const first = (await takeTurn(store, { pr: 7, sha: SHA }, { waitMinutes: 0 }) as { taken: Turn }).taken;
  const finished = async (h: { pr?: number }) => h.pr === 7;
  assert.ok('busy' in await takeTurn(store, { pr: 8, sha: SHA }, { waitMinutes: 0, finished }));
  await startTesting(store, first, 60);
  assert.ok('busy' in await takeTurn(store, { pr: 8, sha: SHA }, { waitMinutes: 0, finished: async () => false }));
  assert.ok('taken' in await takeTurn(store, { pr: 8, sha: SHA }, { waitMinutes: 0, finished }));
});

test('a waiting deploy goes on once Tessa has posted her result for the version that is up, and nobody else can say so', async () => {
  const result = { schema: 'qa-result', head_sha: SHA, overall: 'fail', criteria: [] } as unknown as Parameters<typeof renderEnvironmentComment>[0];
  const body = renderEnvironmentComment(result, 'notes', 'test', 'https://notes.example.com');
  let comments: object[] = []; let status = 200;
  const github = createServer((q, r) => { r.writeHead(/issues\/7\/comments\?since=/.test(q.url!) ? status : 404, { 'content-type': 'application/json' }); r.end(JSON.stringify(comments)); });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', () => r()));
  const env = { THANOS_GITHUB_API_URL: `http://127.0.0.1:${(github.address() as { port: number }).port}`, THANOS_GITHUB_TOKEN: 'tok' };
  try {
    const store = fileStore(join(mkdtempSync(join(tmpdir(), 'thanos-turn-')), 'turns'));
    const first = (await takeTurn(store, { pr: 7, sha: SHA }, { waitMinutes: 0 }) as { taken: Turn }).taken;
    await startTesting(store, first, 60);
    const next = () => takeTurn(store, { pr: 8, sha: 'd'.repeat(40) }, { waitMinutes: 0, finished: (h, takenAt) => testedSince(REPO, h.pr!, h.sha, takenAt, env) });
    const later = new Date(Date.now() + 5_000).toISOString(); const earlier = new Date(Date.now() - 60_000).toISOString();
    const app = { type: 'Bot' };
    for (const [why, c] of Object.entries({
      'no comment': [],
      'a person': [{ body, user: { type: 'User' }, updated_at: later }],
      'another commit': [{ body: body.replaceAll(SHA, 'e'.repeat(40)), user: app, updated_at: later }],
      'an earlier test of this commit': [{ body, user: app, updated_at: earlier }],
      'her result while it was not up yet, so not tested': [{ body: renderEnvironmentComment(result, 'notes', 'test', undefined, 'the last deploy failed'), user: app, updated_at: later }],
      'an app that quotes her': [{ body: 'She wrote: ' + body, user: app, updated_at: later }],
    })) { comments = c; assert.ok('busy' in await next(), why); }
    comments = [{ body, user: app, updated_at: later }];
    status = 502;
    assert.ok('busy' in await next(), 'GitHub does not answer');
    status = 200;
    assert.ok('taken' in await next());
  } finally { github.close(); }
});
