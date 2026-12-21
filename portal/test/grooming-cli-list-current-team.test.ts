// The grooming command-line tool's list uses the product's current team
// (docs/guided-setup.md, "The grooming command-line tool's list uses the product's current team").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const cliTs = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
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
  if (child.exitCode !== null) return;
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

function list(dataDir: string, actor: string, product = 'pantry-list') {
  const r = spawnSync(process.execPath, [cliTs, 'list', '--product', product, '--actor', actor, '--data', dataDir], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const P = '/api/products/pantry-list';
const prd = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: pantry-list\nrepo: acme/pantry\n');
const team0 = [
  { id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }, { id: 'dee.sign', role: 'designer' },
  { id: 'dev.dan', role: 'developer' }, { id: 'quinn.qa', role: 'qa' },
];
const team1 = [
  { id: 'pat.po', role: 'product_owner' }, { id: 'dee.sign', role: 'designer' }, { id: 'dev.dan', role: 'developer' },
  { id: 'new.ned', role: 'tech_lead' },
];

/** Registers Pantry List through the portal and proposes its grooming; returns the data folder. */
async function portalData(changeTeam: boolean): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-cli-list-'));
  const portal = await startPortal(dataDir);
  try {
    const po = await signIn(portal.base, 'pat.po');
    const reg = await call(portal.base, 'POST', '/api/products', po, { name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po', team: team0 });
    assert.equal(reg.status, 201, reg.text);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', po, { prd })).status, 201);
    if (changeTeam) assert.equal((await call(portal.base, 'PUT', P + '/team', po, { team: team1 })).status, 200);
  } finally {
    await stopPortal(portal.child);
  }
  return dataDir;
}

function assertListed(r: { code: number | null; out: string }, who: string) {
  assert.equal(r.code, 0, who + ' lists: ' + r.out);
  assert.deepEqual(JSON.parse(r.out).epics, [1], who);
}

function assertRefused(r: { code: number | null; out: string; err: string }, who: string) {
  assert.equal(r.code, 1, who + ' refused');
  assert.equal(r.out, '', who + ' sees nothing');
  assert.match(r.err, /^grooming_forbidden/, who + ': ' + r.err);
}

test("after a team change, the grooming command-line tool's list shows grooming only to the product's current team", async () => {
  const dataDir = await portalData(true);
  const before = readFileSync(join(dataDir, 'products.json'), 'utf8');
  for (const who of ['tl.lee', 'quinn.qa', 'other.po']) assertRefused(list(dataDir, who), who);
  for (const who of ['new.ned', 'pat.po', 'dee.sign', 'dev.dan']) assertListed(list(dataDir, who), who);
  const env = { ...process.env, PORTAL_DATA_DIR: dataDir };
  const viaEnv = spawnSync(process.execPath, [cliTs, 'list', '--product', 'pantry-list', '--actor', 'tl.lee'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(viaEnv.status, 1, 'removed member through PORTAL_DATA_DIR');
  assert.equal(readFileSync(join(dataDir, 'products.json'), 'utf8'), before, 'list changes nothing');
  const unknown = list(dataDir, 'pat.po', 'no-such');
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /^grooming_not_found/);
});

test('with no team change, the list answers as before', async () => {
  const dataDir = await portalData(false);
  for (const who of ['pat.po', 'tl.lee', 'dee.sign', 'dev.dan', 'quinn.qa']) assertListed(list(dataDir, who), who);
  for (const who of ['new.ned', 'other.po', '']) assertRefused(list(dataDir, who), who || 'no actor');
});

test('with no products.json, or a product not listed in it, the list keeps using the team kept in the grooming record', async () => {
  // A data folder made only by the command-line tool.
  const cliDir = mkdtempSync(join(tmpdir(), 'cli-only-list-'));
  const prdFile = join(cliDir, 'prd.md');
  writeFileSync(prdFile, prd);
  const teamFile = join(cliDir, 'team.yaml');
  writeFileSync(teamFile, team0.map((m) => `- id: ${m.id}\n  role: ${m.role}\n`).join(''));
  const proposed = spawnSync(process.execPath, [cliTs, 'propose', prdFile, '--product', 'pantry-list', '--team', teamFile, '--data', cliDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(proposed.status, 0, proposed.stderr);
  assert.ok(!existsSync(join(cliDir, 'products.json')));

  const portalDir = await portalData(true);
  const noRegistry = mkdtempSync(join(tmpdir(), 'no-registry-list-'));
  cpSync(portalDir, noRegistry, { recursive: true });
  rmSync(join(noRegistry, 'products.json'));
  const notListed = mkdtempSync(join(tmpdir(), 'not-listed-list-'));
  cpSync(portalDir, notListed, { recursive: true });
  const pj = JSON.parse(readFileSync(join(notListed, 'products.json'), 'utf8'));
  pj.products = pj.products.filter((p: any) => p.productId !== 'pantry-list');
  writeFileSync(join(notListed, 'products.json'), JSON.stringify(pj));

  for (const dir of [cliDir, noRegistry, notListed]) {
    for (const who of ['pat.po', 'tl.lee', 'quinn.qa']) assertListed(list(dir, who), who + ' in ' + dir);
    for (const who of ['new.ned', 'other.po']) assertRefused(list(dir, who), who + ' in ' + dir);
  }
});

test('a products.json that cannot be used makes the list fail closed without printing the file path', async () => {
  const portalDir = await portalData(true);
  for (const content of ['{not json', '{"version":1}', '{"version":1,"products":[{"productId":"pantry-list"}]}']) {
    const dir = mkdtempSync(join(tmpdir(), 'bad-registry-list-'));
    cpSync(portalDir, dir, { recursive: true });
    writeFileSync(join(dir, 'products.json'), content);
    for (const who of ['pat.po', 'tl.lee', 'new.ned']) {
      const r = list(dir, who);
      assert.equal(r.code, 1, who + ' ' + content);
      assert.equal(r.out, '', who + ' sees nothing');
      assert.match(r.err, /^registry_file_unreadable: products\.json/, r.err);
      assert.ok(!r.err.includes(dir), 'no file path: ' + r.err);
    }
  }
});
