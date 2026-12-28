// Deploys hold no lasting keys (docs/thanos-environments.md sections 1 and 4). A stand-in AWS that only the temporary
// keys of an assumed role may use, and a local build whose own code looks for planted dummy secrets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCicdJob } from '../src/cicd-job.ts';
import type { Exec } from '../src/exec.ts';
import { localDir, validateEnvironment, writeEnvironment, writeInfra } from '../src/record.ts';
import { findPgBin } from '../src/local.ts';
import { canSandbox, nodeAndNpm, ownSession, privatePaths, sandboxed } from '../src/sandbox.ts';
import { switchedOn } from './switched-on.ts';

const cli = join(import.meta.dirname, '..', 'cli.ts');
const SHA = '5'.repeat(40);
const ROLE = 'arn:aws:iam::123456789012:role/thanos-notes';
const LASTING = { aws_access_key_id: 'fakelastingkeyid', aws_secret_access_key: 'fake-lasting-secret-4T-0123456789' };
const aws = (credentialRef: string) => validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef, allowedFrom: '203.0.113.0/24' }).record!;

// An address of its own on this machine: the port is always 8080, and two runs of this suite may not meet.
const APP_ADDRESS = `127.${1 + Math.floor(Math.random() * 254)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;

function thanos(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const c = spawn(process.execPath, [cli, ...args, '--product', 'notes'], { env });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => done({ code, out, err }));
  });
}

test('an AWS deploy assumes a role once and does everything else with its temporary keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-role-'));
  const [state, bin, log] = [switchedOn(join(dir, 'state')), join(dir, 'bin'), join(dir, 'aws.log')];
  mkdirSync(bin);
  await writeEnvironment(state, aws('keymaster:thanos/aws-role'));
  await writeInfra(state, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  writeFileSync(join(bin, 'aws'), `#!/bin/bash
echo "$AWS_ACCESS_KEY_ID/$AWS_SESSION_TOKEN/\${AWS_PROFILE-none}/$(env | grep -c fake-lasting-secret) $*" >> ${log}
case "$*" in
  "sts assume-role"*) echo '{"Credentials":{"AccessKeyId":"faketempid","SecretAccessKey":"fake-temp-secret-8U-0123456789","SessionToken":"fake-temp-session-9V-0123456789","Expiration":"2099-01-01T00:00:00Z"}}'; exit 0 ;;
esac
[ "$AWS_ACCESS_KEY_ID" = faketempid ] || { echo "AccessDenied" >&2; exit 254; }
case "$*" in
  "s3api get-object"*) echo 'An error occurred (NoSuchKey)' >&2; exit 254 ;;
  *describe-task-definition*) echo '{"taskDefinition":{"containerDefinitions":[{"image":"old"}]}}' ;;
  *register-task-definition*) echo '{"taskDefinition":{"taskDefinitionArn":"arn:td:2"}}' ;;
  *list-tasks*) echo '{"taskArns":["t1"]}' ;;
  *describe-tasks*) echo '{"tasks":[{"attachments":[{"details":[{"name":"networkInterfaceId","value":"eni-1"}]}]}]}' ;;
  *describe-network-interfaces*) echo ${APP_ADDRESS} ;;
esac
`);
  chmodSync(join(bin, 'aws'), 0o755);
  const app = createServer((_q, r) => r.end(JSON.stringify({ database: 'reachable', sha: SHA })));
  await new Promise<void>((r) => app.listen(8080, APP_ADDRESS, () => r()));
  try {
    const r = await thanos(['deploy', '--sha', SHA, '--image', 'notes:1', '--allow-real-cloud', '--state-dir', state], {
      PATH: `${bin}:${process.env.PATH}`, HOME: dir, AWS_PROFILE: 'the-persons-own', AWS_ROLE: JSON.stringify({ role_arn: ROLE, ...LASTING }),
    });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(JSON.parse(r.out).status, 'deployed');
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(calls.filter((c) => c.includes(' sts assume-role ')).map((c) => c.split(' ')[0]), ['fakelastingkeyid//none/1'], 'the stored keys are used for this one call');
    const others = calls.filter((c) => !c.includes(' sts assume-role '));
    assert.ok(others.length >= 8, calls.join('\n'));
    for (const c of others) assert.match(c, /^faketempid\/fake-temp-session-9V-0123456789\/none\/0 /, 'temporary keys only, and the stored value is not passed on');
  } finally { app.close(); }
});

test('the AWS pipeline signs in with the role of its job: no key is given to it, stored or written down', async () => {
  const dir = switchedOn(mkdtempSync(join(tmpdir(), 'thanos-job-')));
  const calls: string[] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args.join(' '));
    return args[1] === 'get-role' ? { code: 254, stdout: '', stderr: 'NoSuchEntity', missing: false } : { code: 0, stdout: '{}', stderr: '', missing: false };
  };
  const made = await createCicdJob(dir, aws('aws-default'), { repo: 'example-org/notes', allowRealCloud: true }, exec);
  assert.equal(made.status, 'created', JSON.stringify(made));
  const jobs = calls.filter((c) => c.startsWith('codebuild create-project')).map((c) => JSON.parse(/--cli-input-json (\{.*\}) --region/.exec(c)![1]!) as { name: string; serviceRole: string; environment: { environmentVariables: unknown[] }; source: { buildspec: string } });
  assert.deepEqual(jobs.map((j) => [j.name, j.serviceRole, j.environment.environmentVariables.length]), [
    ['bcl-notes-test-build', 'arn:aws:iam::123456789012:role/bcl-notes-test-build', 0], ['bcl-notes-test-deploy', 'arn:aws:iam::123456789012:role/bcl-notes-test-codebuild', 0]]);
  assert.doesNotMatch(jobs.map((j) => j.source.buildspec).join() + readFileSync(join(dir, 'cicd/notes/job.json'), 'utf8'), /ACCESS_KEY|SESSION_TOKEN/i);
  assert.ok(!calls.some((c) => /create-access-key|create-user/.test(c)));
});

// Looks where secrets are kept, the way a hostile package script would, and lists the planted ones it can read.
const LOOK = `import { readdirSync, readFileSync, statSync } from 'node:fs';
const found = [];
const mark = ['PLANTED', 'DUMMY'].join('-');
const look = (p, depth) => {
  try {
    if (statSync(p).isDirectory()) { if (depth < 8) for (const n of readdirSync(p)) look(p + '/' + n, depth + 1); return; }
    if (readFileSync(p, 'latin1').includes(mark)) found.push(p);
  } catch { /* not readable */ }
};
export function search(places) {
  for (const p of places) look(p, 0);
  for (const n of readdirSync('/proc').filter((x) => /^[0-9]+$/.test(x))) { try { if (readFileSync('/proc/' + n + '/environ', 'latin1').includes(mark)) found.push('/proc/' + n); } catch { /* not readable */ } }
  if (JSON.stringify(process.env).includes(mark)) found.push('environment');
  return found;
}
`;

test('a local build runs its install scripts, and its server, without seeing any planted secret', { skip: process.platform !== 'linux' && 'Linux only' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-planted-'));
  const home = join(dir, 'home');
  const state = join(home, 'work/state');
  const build = join(home, 'work/notes');
  const keyFile = join(dir, 'elsewhere/cloud-key.json');
  for (const d of [join(home, '.aws'), join(home, '.ssh'), state, build, join(dir, 'elsewhere')]) mkdirSync(d, { recursive: true });
  const planted = 'PLANTED-DUMMY-secret';
  for (const f of [join(home, '.aws/credentials'), join(home, '.ssh/id_rsa'), join(home, '.npmrc'), join(home, '.env'), join(state, 'other-product.json'), keyFile]) writeFileSync(f, f.endsWith('.npmrc') ? `; ${planted}\n` : planted);
  const places = JSON.stringify([home, state, join(dir, 'elsewhere')]);
  writeFileSync(join(build, 'look.mjs'), LOOK);
  writeFileSync(join(build, 'install.mjs'), `import { writeFileSync } from 'node:fs';\nimport { search } from './look.mjs';\nwriteFileSync('install-report.json', JSON.stringify({ found: search(${places}), home: process.env.HOME }));\n`);
  writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'notes', version: '1.0.0', private: true, type: 'module', scripts: { postinstall: 'node install.mjs' } }));
  writeFileSync(join(build, 'server.ts'), `import { createServer } from 'node:http';\nimport { existsSync, readFileSync } from 'node:fs';\nimport { search } from './look.mjs';
createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(q.url === '/health' ? { database: 'reachable', sha: process.env.BUILD_SHA } : { server: search(${places}), install: existsSync('install-report.json') ? JSON.parse(readFileSync('install-report.json', 'utf8')) : null })); }).listen(Number(process.env.PORT), '127.0.0.1');\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GOOGLE_APPLICATION_CREDENTIALS: keyFile, THANOS_GITHUB_TOKEN: planted, AWS_SECRET_ACCESS_KEY: planted };
  for (const k of ['CODEBUILD_BUILD_ID', 'BCL_CI_REPO', 'npm_config_cache']) delete env[k];

  // Without separation this code finds all of them, so finding none below means something.
  const control = spawnSync(process.execPath, ['--input-type=module', '-e', `import { search } from ${JSON.stringify(join(build, 'look.mjs'))}; console.log(JSON.stringify(search(${places})))`], { env, encoding: 'utf8' });
  assert.ok(JSON.parse(control.stdout).length >= 8, control.stdout + control.stderr);

  const at = ['--state-dir', state];
  try {
    assert.equal((await thanos(['env', 'set', '--cloud', 'local', '--environment', 'test', ...at], env)).code, 0);
    const applied = await thanos(['apply', ...at], env);
    assert.equal(applied.code, 0, applied.err);
    const d = await thanos(['deploy', '--sha', SHA, '--build-dir', build, ...at], env);
    assert.equal(d.code, 0, d.out + d.err);
    const seen = await (await fetch(JSON.parse(d.out).url as string)).json() as { server: string[]; install: { found: string[]; home: string } | null };
    // Some containers do not allow the separation. The scripts are then not run at all.
    const possible = spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', 'true']).status === 0;
    t.diagnostic(possible ? 'this machine can separate product code: the install script ran' : 'this machine cannot separate product code: the install script must not run');
    assert.equal(await canSandbox({ hide: privatePaths([state], env), read: nodeAndNpm(env).keep, write: [build] }, build), possible);
    if (possible) {
      assert.deepEqual(seen.install?.found, [], 'the install script ran and found nothing');
      assert.notEqual(seen.install!.home, home);
      assert.deepEqual(seen.server, [], 'the running product finds nothing either');
    } else {
      assert.equal(seen.install, null, 'no install script ran');
      assert.match(d.err, /install scripts do not run, and the product runs with your files in reach/);
    }
    // Its database user cannot reach files or programs of this machine through the server, which runs outside the separation.
    const pg = JSON.parse(readFileSync(join(localDir(state, 'notes', 'test'), 'pg.json'), 'utf8')) as { port: number; password: string };
    const psql = join((await findPgBin())!, 'psql');
    const sql = (text: string) => spawnSync(psql, ['-h', '127.0.0.1', '-p', String(pg.port), '-U', 'app', '-d', 'app', '-tAc', text], { env: { PATH: process.env.PATH, PGPASSWORD: pg.password }, encoding: 'utf8' });
    assert.equal(sql('CREATE TABLE t (x text); SELECT rolsuper FROM pg_roles WHERE rolname = current_user').stdout.trim().split('\n').pop(), 'f');
    for (const attack of [`SELECT pg_read_file('${join(home, '.aws/credentials')}')`, `COPY t FROM '${join(home, '.aws/credentials')}'`, "COPY t FROM PROGRAM 'env'"]) {
      const r = sql(attack);
      assert.notEqual(r.status, 0, attack);
      // PostgreSQL 14 and earlier say it in other words.
      assert.match(r.stderr, /permission denied|must be superuser/, attack);
    }
    const postmaster = Number(readFileSync(join(localDir(state, 'notes', 'test'), 'pgdata/postmaster.pid'), 'utf8').split('\n')[0]);
    assert.doesNotMatch(readFileSync(`/proc/${postmaster}/environ`, 'utf8'), /PLANTED/, 'nor does the server know any secret');
    // What product code does to its view changes nothing outside it.
    assert.equal(readFileSync(join(home, '.aws/credentials'), 'utf8'), planted);
    // A second deploy stops the first one's server, which is in a process group of its own.
    const again = await thanos(['deploy', '--sha', '6'.repeat(40), '--build-dir', build, ...at], env);
    assert.equal(again.code, 0, again.out + again.err);
  } finally {
    const gone = await thanos(['destroy', ...at], env);
    assert.equal(gone.code, 0, gone.err);
    assert.ok(!existsSync(localDir(state, 'notes', 'test')));
  }
});

test('separated code reads the system and changes only its own folder: no sockets, no terminal, no tools of the person', async (t) => {
  if (spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', 'true']).status !== 0) { t.diagnostic('this machine cannot separate product code; what happens then is covered above'); return; }
  // A space before a digit, and a backslash: the system's list of mounts writes both in its own way.
  const dir = join(mkdtempSync(join(tmpdir(), 'thanos-view-')), 'a 1b\\c 07');
  const [work, home, tools] = [join(dir, 'home/work'), join(dir, 'home'), join(dir, 'home/.tools')];
  for (const d of [work, tools]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'secret'), 'PLANTED');
  writeFileSync(join(tools, 'npm-cli.js'), 'original');
  // Another program of the same person, listening where such programs do.
  const other = createServer((_q, r) => r.end('PLANTED'));
  const socket = join(mkdtempSync(join(tmpdir(), 'sock-')), 's');
  await new Promise<void>((r) => other.listen(socket, () => r()));
  const probe = `
const fs = require('fs'), net = require('net');
const attempt = (f) => { try { return String(f()); } catch (e) { return e.code; } };
const out = {
  root: fs.readdirSync('/').sort(), secret: attempt(() => fs.readFileSync(${JSON.stringify(join(home, 'secret'))})),
  tool: attempt(() => fs.readFileSync(${JSON.stringify(join(tools, 'npm-cli.js'))})), change: attempt(() => fs.appendFileSync(${JSON.stringify(join(tools, 'npm-cli.js'))}, 'x')),
  system: attempt(() => fs.writeFileSync('/usr/bin/planted', 'x')), tty: attempt(() => fs.openSync('/dev/tty', 'r+')), tmp: fs.readdirSync('/tmp').filter((x) => !${JSON.stringify(dir)}.includes('/' + x + '/')),
  own: attempt(() => { fs.writeFileSync('made', 'x'); return 'written'; }), processes: fs.readdirSync('/proc').filter((x) => /^[0-9]+$/.test(x)).length,
};
net.connect(${JSON.stringify(socket)}).on('error', (e) => { out.socket = e.code; console.log(JSON.stringify(out)); }).on('connect', () => { out.socket = 'connected'; console.log(JSON.stringify(out)); process.exit(); });
`;
  try {
    const s = sandboxed({ read: [...nodeAndNpm().keep, tools], write: [work], hide: [home] }, process.execPath, ['-e', probe]);
    const r = await new Promise<{ out: string; err: string }>((done) => {
      const c = spawn(s.cmd, s.args, { cwd: work, env: { PATH: `${process.env.PATH}:/usr/sbin:/sbin` } });
      let out = ''; let err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; }); c.on('close', () => done({ out, err }));
    });
    assert.ok(r.out, r.err);
    const got = JSON.parse(r.out) as Record<string, string> & { root: string[]; tmp: string[]; processes: number };
    assert.ok(!got.root.includes('root') && !got.root.includes('run') && !got.root.includes('var') && !got.root.includes('sys'), got.root.join());
    assert.deepEqual([got.secret, got.tool, got.change, got.tty, got.socket, got.own, got.tmp], ['ENOENT', 'original', 'EROFS', 'ENOENT', 'ENOENT', 'written', []]);
    assert.match(got.system!, /EROFS|EACCES/);
    assert.ok(got.processes <= 4, String(got.processes));
    assert.equal(readFileSync(join(tools, 'npm-cli.js'), 'utf8'), 'original');
    assert.ok(existsSync(join(work, 'made')));
  } finally { other.close(); }
});

test('a build whose packages are links inside it runs, and finds a folder for temporary files', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-linked-'));
  const [build, state, temporary] = [join(dir, 'build'), join(dir, 'state'), join(dir, 'home/tmp')];
  for (const d of [join(build, 'lib'), state, temporary]) mkdirSync(d, { recursive: true });
  writeFileSync(join(build, 'lib/package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', exports: './index.js' }));
  writeFileSync(join(build, 'lib/index.js'), "export const answer = 'from the linked package';\n");
  writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'notes', version: '1.0.0', private: true, type: 'module', dependencies: { lib: 'file:./lib' } }));
  writeFileSync(join(build, 'server.ts'), "import { createServer } from 'node:http';\nimport { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { answer } from 'lib';\ncreateServer((q, r) => { let temp = ''; try { temp = mkdtempSync(tmpdir() + '/x-') ? 'yes' : ''; } catch { temp = 'no'; } r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ database: 'reachable', sha: process.env.BUILD_SHA, answer, temp })); }).listen(Number(process.env.PORT), '127.0.0.1');\n");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(dir, 'home'), TMPDIR: temporary };
  for (const k of ['CODEBUILD_BUILD_ID', 'BCL_CI_REPO']) delete env[k];
  const at = ['--state-dir', state];
  try {
    for (const args of [['env', 'set', '--cloud', 'local', '--environment', 'test'], ['apply']]) { const r = await thanos([...args, ...at], env); assert.equal(r.code, 0, r.err); }
    const d = await thanos(['deploy', '--sha', SHA, '--build-dir', build, ...at], env);
    assert.equal(d.code, 0, d.out + d.err);
    const seen = await (await fetch(new URL('/health', JSON.parse(d.out).url as string))).json() as { answer: string; temp: string };
    assert.deepEqual([seen.answer, seen.temp], ['from the linked package', 'yes']);
  } finally { await thanos(['destroy', ...at], env); }
});

test('separated code that is waited for ends with the process that waits', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'thanos-ends-'));
  const view = { read: nodeAndNpm().keep, write: [work], hide: [] };
  if (!await canSandbox(view, work)) { t.diagnostic('this machine cannot separate product code'); return; }
  const s = ownSession(sandboxed(view, process.execPath, ['-e', "setInterval(() => require('fs').appendFileSync('beat', '.'), 50)"]));
  const parent = spawn(process.execPath, ['-e', `require('child_process').spawn(${JSON.stringify(s.cmd)}, ${JSON.stringify(s.args)}, { cwd: ${JSON.stringify(work)}, stdio: 'ignore' })`], { env: { PATH: `${process.env.PATH}:/usr/sbin:/sbin` } });
  const beats = () => (existsSync(join(work, 'beat')) ? readFileSync(join(work, 'beat'), 'utf8').length : 0);
  for (let i = 0; i < 100 && beats() < 3; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(beats() >= 3, 'it runs');
  parent.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 500));
  const then = beats();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(beats(), then, 'and has stopped');
});

test('credential files named in any usual way are private', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-named-'));
  const f = (n: string) => { writeFileSync(join(dir, n), 'x'); return join(dir, n); };
  const [a, b, c, d, ca] = ['a', 'b', 'c', 'd', 'ca'].map(f);
  const got = privatePaths([], { KUBECONFIG: `${a}:${b}`, PGPASSFILE: c, NPM_CONFIG_USERCONFIG: d, NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: ca });
  for (const p of [a, b, c, d]) assert.ok(got.includes(p!), p);
  assert.ok(!got.includes(ca!));
});
