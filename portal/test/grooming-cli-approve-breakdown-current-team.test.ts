// The grooming command-line tool's approve and breakdown use the product's current team and approval rule
// (docs/guided-setup.md, "The grooming command-line tool's approve and breakdown use the product's current team and approval rule").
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
const INSTR = 'I approve this epic and its map';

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

function run(args: string[]) {
  const r = spawnSync(process.execPath, [cliTs, ...args], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const approve = (dir: string, product: string, actor: string, role: string) =>
  run(['approve', '--product', product, '--epic', '1', '--actor', actor, '--role', role, '--instruction', INSTR, '--data', dir]);
const breakdown = (dir: string, product: string) => run(['breakdown', '--product', product, '--epic', '1', '--data', dir]);

const prdFor = (id: string) => readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + id + '\nrepo: acme/' + id + '\n');
type Member = { id: string; role: string };

interface Setup { id: string; team: Member[]; owner: string; change?: (base: string, as: (p: string) => Promise<Record<string, string>>, P: string) => Promise<void>; preApprove?: { who: string; role: string } }

/** Registers the product through the portal, proposes its grooming, optionally approves and changes the team or rule. */
async function portalData(s: Setup): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-cli-approve-'));
  const portal = await startPortal(dataDir);
  const P = '/api/products/' + s.id;
  const cache = new Map<string, Record<string, string>>();
  const as = async (p: string) => { if (!cache.has(p)) cache.set(p, await signIn(portal.base, p)); return cache.get(p)!; };
  try {
    const reg = await call(portal.base, 'POST', '/api/products', await as(s.owner), { name: s.id, repos: ['acme/' + s.id], techLead: s.team[1]?.id ?? s.team[0]!.id, pm: s.team[0]!.id, team: s.team });
    assert.equal(reg.status, 201, reg.text);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', await as(s.owner), { prd: prdFor(s.id) })).status, 201);
    if (s.preApprove) assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', await as(s.preApprove.who), { role: s.preApprove.role })).status, 201);
    if (s.change) await s.change(portal.base, as, P);
  } finally {
    await stopPortal(portal.child);
  }
  return dataDir;
}

function assertCounted(r: { code: number | null; out: string; err: string }) {
  assert.equal(r.code, 0, r.out + r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.epic_counts, true);
  assert.equal(j.map_counts, true);
  assert.equal(j.approved, true);
}
function assertNotCounted(r: { code: number | null; out: string }, reason: RegExp) {
  assert.equal(r.code, 1, r.out);
  const j = JSON.parse(r.out);
  assert.equal(j.epic_counts, false);
  assert.match(j.epic_reason, reason);
}
function assertBrokenDown(r: { code: number | null; out: string; err: string }) {
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /status: broken_down/);
}
function assertUnapproved(r: { code: number | null; err: string }) {
  assert.equal(r.code, 1);
  assert.match(r.err, /^epic_unapproved/);
}

const shelf = [{ id: 'olive.owner', role: 'product_owner' }, { id: 'pat.po', role: 'tech_lead' }];
const pantry = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

test('after a team change, the command-line approve by the new product owner counts and the breakdown goes through', async () => {
  const dir = await portalData({ id: 'shelf-notes', team: shelf, owner: 'olive.owner', change: async (base, as, P) => {
    assert.equal((await call(base, 'PUT', P + '/team', await as('olive.owner'), { team: [{ id: 'pat.po', role: 'product_owner' }] })).status, 200);
  } });
  const products = readFileSync(join(dir, 'products.json'), 'utf8');
  assertCounted(approve(dir, 'shelf-notes', 'pat.po', 'product_owner'));
  assertBrokenDown(breakdown(dir, 'shelf-notes'));
  assert.equal(readFileSync(join(dir, 'products.json'), 'utf8'), products, 'products.json unchanged');
});

test('after a role change, the command-line approve by the person made product owner counts', async () => {
  const dir = await portalData({ id: 'role-swap', team: pantry, owner: 'pat.po', change: async (base, as, P) => {
    assert.equal((await call(base, 'PUT', P + '/team', await as('pat.po'), { team: [{ id: 'pat.po', role: 'tech_lead' }, { id: 'tl.lee', role: 'product_owner' }] })).status, 200);
  } });
  assertCounted(approve(dir, 'role-swap', 'tl.lee', 'product_owner'));
  assertNotCounted(approve(dir, 'role-swap', 'pat.po', 'product_owner'), /holds tech_lead, not product_owner/);
  assertBrokenDown(breakdown(dir, 'role-swap'));
});

test('after the approver is removed from the team, the command-line breakdown is refused', async () => {
  const dir = await portalData({ id: 'pantry-list', team: pantry, owner: 'pat.po', preApprove: { who: 'pat.po', role: 'product_owner' }, change: async (base, as, P) => {
    assert.equal((await call(base, 'PUT', P + '/team', await as('pat.po'), { team: [{ id: 'tl.lee', role: 'product_owner' }] })).status, 200);
  } });
  assertUnapproved(breakdown(dir, 'pantry-list'));
});

test('after an approval rule change, the command-line approve and breakdown use the current rule', async () => {
  const dir = await portalData({ id: 'rule-notes', team: shelf, owner: 'olive.owner', change: async (base, as, P) => {
    assert.equal((await call(base, 'PUT', P + '/config', await as('olive.owner'), { approval_rule: { roles: ['tech_lead'] } })).status, 200);
  } });
  assertCounted(approve(dir, 'rule-notes', 'pat.po', 'tech_lead'));
  assertBrokenDown(breakdown(dir, 'rule-notes'));
});

test('with no team or rule change, the command-line approve and breakdown answer as before', async () => {
  const dir = await portalData({ id: 'plain-list', team: pantry, owner: 'pat.po' });
  assertNotCounted(approve(dir, 'plain-list', 'tl.lee', 'product_owner'), /holds tech_lead, not product_owner/);
  assertUnapproved(breakdown(dir, 'plain-list'));
  assertCounted(approve(dir, 'plain-list', 'pat.po', 'product_owner'));
  assertBrokenDown(breakdown(dir, 'plain-list'));
  const unknown = approve(dir, 'no-such', 'pat.po', 'product_owner');
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /^grooming_not_found/);
});

test('with no products.json, or a product not listed in it, the command-line approve and breakdown keep the team and rule kept in the grooming record', async () => {
  const cliDir = mkdtempSync(join(tmpdir(), 'cli-only-approve-'));
  writeFileSync(join(cliDir, 'prd.md'), prdFor('pantry-list'));
  writeFileSync(join(cliDir, 'team.yaml'), pantry.map((m) => `- id: ${m.id}\n  role: ${m.role}\n`).join(''));
  assert.equal(run(['propose', join(cliDir, 'prd.md'), '--product', 'pantry-list', '--team', join(cliDir, 'team.yaml'), '--data', cliDir]).code, 0);
  assert.ok(!existsSync(join(cliDir, 'products.json')));
  assertCounted(approve(cliDir, 'pantry-list', 'pat.po', 'product_owner'));
  assertBrokenDown(breakdown(cliDir, 'pantry-list'));

  const portalDir = await portalData({ id: 'shelf-notes', team: shelf, owner: 'olive.owner', change: async (base, as, P) => {
    assert.equal((await call(base, 'PUT', P + '/team', await as('olive.owner'), { team: [{ id: 'pat.po', role: 'product_owner' }] })).status, 200);
  } });
  const noRegistry = mkdtempSync(join(tmpdir(), 'no-registry-approve-'));
  cpSync(portalDir, noRegistry, { recursive: true });
  rmSync(join(noRegistry, 'products.json'));
  const notListed = mkdtempSync(join(tmpdir(), 'not-listed-approve-'));
  cpSync(portalDir, notListed, { recursive: true });
  const pj = JSON.parse(readFileSync(join(notListed, 'products.json'), 'utf8'));
  pj.products = pj.products.filter((p: any) => p.productId !== 'shelf-notes');
  writeFileSync(join(notListed, 'products.json'), JSON.stringify(pj));
  for (const dir of [noRegistry, notListed]) {
    assertNotCounted(approve(dir, 'shelf-notes', 'pat.po', 'product_owner'), /holds tech_lead, not product_owner/);
    assertUnapproved(breakdown(dir, 'shelf-notes'));
    assertCounted(approve(dir, 'shelf-notes', 'olive.owner', 'product_owner'));
    assertBrokenDown(breakdown(dir, 'shelf-notes'));
  }
});

test('a products.json or product config that cannot be used makes the command-line approve and breakdown fail closed without the file path', async () => {
  const portalDir = await portalData({ id: 'plain-list', team: pantry, owner: 'pat.po' });
  for (const content of ['{not json', '{"version":1}', '{"version":1,"products":[{"productId":"plain-list"}]}']) {
    const dir = mkdtempSync(join(tmpdir(), 'bad-registry-approve-'));
    cpSync(portalDir, dir, { recursive: true });
    writeFileSync(join(dir, 'products.json'), content);
    const a = approve(dir, 'plain-list', 'pat.po', 'product_owner');
    assert.equal(a.code, 1, content);
    assert.equal(a.out, '');
    assert.match(a.err, /^registry_file_unreadable: products\.json.*Nothing was approved\.$/, a.err);
    assert.ok(!a.err.includes(dir), 'no file path: ' + a.err);
    const b = breakdown(dir, 'plain-list');
    assert.equal(b.code, 1, content);
    assert.match(b.err, /^registry_file_unreadable: products\.json.*Nothing was broken down\.$/, b.err);
    assert.ok(!b.err.includes(dir), 'no file path: ' + b.err);
  }
  const dir = mkdtempSync(join(tmpdir(), 'bad-config-approve-'));
  cpSync(portalDir, dir, { recursive: true });
  writeFileSync(join(dir, 'plain-list.config.json'), '{not json');
  const a = approve(dir, 'plain-list', 'pat.po', 'product_owner');
  assert.equal(a.code, 1);
  assert.match(a.err, /^config_file_unreadable: plain-list\.config\.json.*Nothing was approved\.$/, a.err);
  assert.ok(!a.err.includes(dir), 'no file path: ' + a.err);
  const b = breakdown(dir, 'plain-list');
  assert.equal(b.code, 1);
  assert.match(b.err, /^config_file_unreadable: plain-list\.config\.json.*Nothing was broken down\.$/, b.err);
  assert.ok(!b.err.includes(dir), 'no file path: ' + b.err);
  const rec = JSON.parse(readFileSync(join(dir, 'grooming', 'plain-list.json'), 'utf8'));
  assert.deepEqual(rec.approvals.approvals, {}, 'nothing recorded');
});
