// The grooming command-line tool leaves out the file path when a grooming record cannot be read because of a file
// system error (docs/guided-setup.md, "The grooming command-line tool leaves out the file path when a grooming record
// cannot be read because of a file system error").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const cliTs = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
const id = 'pantry-list';
const P = '/api/products/' + id;
const PLAIN = 'the grooming record for this product in the data folder could not be read, so nothing was changed. The record is left as it is. Check that the data folder can be read, then try again.';
const BAD_CONTENT = 'the grooming record for this product in the data folder cannot be read as a grooming record, so nothing was changed. The record is left as it is.';

// Permission checks do not stop root, so the case that makes the record unreadable with mode 000 is skipped as root.
// A directory at the record's path fails to read as root too, so that case runs everywhere, including CI as root.
const notRoot = { skip: process.getuid?.() === 0 };

function cli(args: string[]) {
  const r = spawnSync(process.execPath, [cliTs, ...args], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const prd = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + id + '\nrepo: acme/' + id + '\n');

/** A data folder made by the grooming command-line tool's propose --product, with no portal involved. */
function setupCli() {
  const dir = mkdtempSync(join(tmpdir(), 'grooming-cli-record-fs-unreadable-'));
  const teamYaml = join(dir, 'team.yaml');
  writeFileSync(teamYaml, '- id: pat.po\n  role: product_owner\n');
  const prdFile = join(dir, 'prd.md');
  writeFileSync(prdFile, prd);
  const c = cli(['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir]);
  assert.equal(c.code, 0, c.err);
  const rec = join(dir, 'grooming', id + '.json');
  assert.ok(existsSync(rec));
  return { dir, rec, teamYaml, prdFile };
}

function commands(dir: string, teamYaml: string, prdFile: string): Record<string, string[]> {
  return {
    list: ['list', '--product', id, '--actor', 'pat.po', '--data', dir],
    approve: ['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--instruction', 'record approval', '--data', dir],
    breakdown: ['breakdown', '--product', id, '--epic', '1', '--data', dir],
    'propose --product': ['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir],
  };
}

function assertCliFsPlain(r: { code: number | null; out: string; err: string }, dir: string, label: string) {
  assert.equal(r.code, 1, label + ': exit 1; stderr: ' + r.err);
  assert.equal(r.err, 'data_folder_unreadable: ' + PLAIN, label);
  assert.equal(r.out, '', label + ': nothing on stdout');
  assert.ok(!r.err.includes(dir) && !/EACCES|EISDIR|EPERM|permission denied|illegal operation|\n\s+at /.test(r.err), label + ': no path, file system code or stack: ' + r.err);
}

function runAll(s: { dir: string; teamYaml: string; prdFile: string }, label: string) {
  for (const [name, args] of Object.entries(commands(s.dir, s.teamYaml, s.prdFile))) {
    assertCliFsPlain(cli(args), s.dir, label + ' ' + name);
  }
  assert.ok(!readdirSync(join(s.dir, 'grooming')).some((f) => f.endsWith('.tmp')), label + ': no temporary file left');
}

test('a directory at the grooming record\'s path: list, approve, breakdown and propose --product exit 1 with data_folder_unreadable and a plain message, and leave the directory', () => {
  const s = setupCli();
  try {
    rmSync(s.rec);
    mkdirSync(s.rec);
    writeFileSync(join(s.rec, 'inside.txt'), 'kept');
    runAll(s, 'directory:');
    assert.ok(statSync(s.rec).isDirectory(), 'the directory is still there');
    assert.deepEqual(readdirSync(s.rec), ['inside.txt'], 'the directory is unchanged');
    assert.deepEqual(readdirSync(join(s.dir, 'grooming')), [id + '.json']);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a grooming record that cannot be read because of file permissions (mode 000): list, approve, breakdown and propose --product exit 1 with data_folder_unreadable and a plain message, and leave the record byte for byte', notRoot, () => {
  const s = setupCli();
  try {
    const before = readFileSync(s.rec, 'utf8');
    chmodSync(s.rec, 0o000);
    try {
      runAll(s, 'mode 000:');
    } finally {
      chmodSync(s.rec, 0o644);
    }
    assert.equal(readFileSync(s.rec, 'utf8'), before, 'the record is byte for byte as it was');
    assert.deepEqual(readdirSync(join(s.dir, 'grooming')), [id + '.json']);
    // Readable again: the commands work as before.
    assert.equal(cli(['list', '--product', id, '--actor', 'pat.po', '--data', s.dir]).code, 0);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('unchanged: a grooming record that is not a grooming record still exits 1 with grooming_file_unreadable, no record exits 1 with grooming_not_found, and a valid record is listed, approved, broken down and proposed again', () => {
  const s = setupCli();
  try {
    const good = readFileSync(s.rec, 'utf8');
    writeFileSync(s.rec, '{ not json');
    for (const [name, args] of Object.entries(commands(s.dir, s.teamYaml, s.prdFile))) {
      const r = cli(args);
      assert.equal(r.code, 1, name);
      assert.equal(r.err, 'grooming_file_unreadable: ' + BAD_CONTENT, name);
    }
    assert.equal(readFileSync(s.rec, 'utf8'), '{ not json');
    writeFileSync(s.rec, good);
    assert.equal(cli(['list', '--product', id, '--actor', 'pat.po', '--data', s.dir]).code, 0);
    assert.equal(cli(['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--instruction', 'record approval', '--data', s.dir]).code, 0);
    assert.equal(cli(['propose', s.prdFile, '--product', id, '--team', s.teamYaml, '--data', s.dir]).code, 0);
    rmSync(s.rec);
    const none = cli(['list', '--product', id, '--actor', 'pat.po', '--data', s.dir]);
    assert.equal(none.code, 1);
    assert.match(none.err, /^grooming_not_found: /);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startPortal(dataDir: string): Promise<{ base: string; child: ChildProcess }> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_DEV_TYPED_LOGIN: '1' };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    if (child.exitCode !== null) break;
    try { await fetch(base + '/auth/login'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(up, 'portal started');
  return { base, child };
}

async function stopPortal(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((r) => child.on('exit', () => r()));
}

async function signIn(base: string, principal: string): Promise<Record<string, string>> {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal }), redirect: 'manual' });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  assert.ok(cookie, 'signed in as ' + principal);
  return { cookie, 'content-type': 'application/json' };
}

async function call(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}

test('the portal still answers 500 data_folder_unreadable without the file path for a grooming record that is a directory, and the command-line tool answers the same case plainly in a portal data folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grooming-cli-record-fs-unreadable-portal-'));
  const portal = await startPortal(dir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];
    assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd })).status, 201);
    const rec = join(dir, 'grooming', id + '.json');
    rmSync(rec);
    mkdirSync(rec);
    for (const [method, path, body] of [['GET', P + '/grooming', undefined], ['POST', P + '/grooming/propose', { prd }], ['POST', P + '/grooming/epics/1/approve', { role: 'product_owner' }], ['POST', P + '/grooming/epics/1/breakdown', {}]] as const) {
      const r = await call(portal.base, method, path, h, body);
      assert.equal(r.status, 500, method + ' ' + path + ': ' + r.text);
      assert.equal((JSON.parse(r.text) as { error: string }).error, 'data_folder_unreadable', r.text);
      assert.deepEqual((JSON.parse(r.text) as { errors: string[] }).errors, ['a file in the data folder could not be read. Check that the data folder can be read, then try again.'], 'portal message unchanged: ' + r.text);
      assert.ok(!r.text.includes(dir) && !/EISDIR/.test(r.text), 'no path or file system code: ' + r.text);
    }
    assert.ok(statSync(rec).isDirectory(), 'the directory is still there');
    const teamYaml = join(dir, 'team.yaml');
    writeFileSync(teamYaml, '- id: pat.po\n  role: product_owner\n');
    const prdFile = join(dir, 'prd.md');
    writeFileSync(prdFile, prd);
    // products.json lists the product, so list uses the current team from it.
    runAll({ dir, teamYaml, prdFile }, 'portal data folder, directory:');
    assert.ok(statSync(rec).isDirectory(), 'the directory is still there');
  } finally {
    await stopPortal(portal.child);
    rmSync(dir, { recursive: true, force: true });
  }
});
