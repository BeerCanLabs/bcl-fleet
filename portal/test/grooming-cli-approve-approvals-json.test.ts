// The grooming command-line tool's approve keeps its approval in approvals.json
// (docs/guided-setup.md, "The grooming command-line tool's approve keeps its approval in approvals.json").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const cliTs = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
const INSTR = 'I approve this epic and its map';
const id = 'pantry-list';
const P = '/api/products/' + id;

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
const cliApprove = (dir: string) =>
  run(['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--role', 'product_owner', '--instruction', INSTR, '--data', dir]);
const cliBreakdown = (dir: string) => run(['breakdown', '--product', id, '--epic', '1', '--data', dir]);

const prd = () => readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: pantry-list\nrepo: acme/pantry-list\n');
const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

/** Registers Pantry List through the portal and proposes its grooming, then stops the portal. */
async function portalFolder(portalApprove = false): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-cli-approvals-json-'));
  const portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd: prd() })).status, 201);
    if (portalApprove) assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', h, { role: 'product_owner' })).status, 201);
  } finally {
    await stopPortal(portal.child);
  }
  return dataDir;
}

function cliOnlyFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cli-only-approvals-json-'));
  writeFileSync(join(dir, 'team.yaml'), '- id: pat.po\n  role: product_owner\n- id: tl.lee\n  role: tech_lead\n');
  writeFileSync(join(dir, 'PRD.md'), prd());
  assert.equal(run(['propose', join(dir, 'PRD.md'), '--product', id, '--team', join(dir, 'team.yaml'), '--data', dir]).code, 0);
  return dir;
}

type Approvals = { products: Record<string, { items: Array<{ id: string }>; approvals: Record<string, Array<{ memberId: string }>> }> };
const approvalsFile = (dir: string): Approvals => JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8')) as Approvals;
const groomingHasApproval = (dir: string): boolean => readFileSync(join(dir, 'grooming', id + '.json'), 'utf8').includes('recordedAt');

async function listedApprovals(dir: string, item: string): Promise<string[]> {
  const portal = await startPortal(dir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const r = await call(portal.base, 'GET', P + '/items/' + item + '/approvals', h);
    assert.equal(r.status, 200, r.text);
    return (JSON.parse(r.text) as { approvals: Array<{ memberId: string }> }).approvals.map((a) => a.memberId);
  } finally {
    await stopPortal(portal.child);
  }
}

test('an approval recorded by the command-line approve on a portal data folder is listed by GET items approvals after a portal restart', async () => {
  const dir = await portalFolder();
  assert.deepEqual(approvalsFile(dir).products[id]!.approvals, {});
  const a = cliApprove(dir);
  assert.equal(a.code, 0, a.out + a.err);
  const kept = approvalsFile(dir).products[id]!.approvals;
  assert.deepEqual((kept['epic-1'] ?? []).map((x) => x.memberId), ['pat.po']);
  assert.deepEqual((kept['map-1'] ?? []).map((x) => x.memberId), ['pat.po']);
  assert.ok(groomingHasApproval(dir));
  assert.deepEqual(await listedApprovals(dir, 'epic-1'), ['pat.po']);
  assert.deepEqual(await listedApprovals(dir, 'map-1'), ['pat.po']);
  const portal = await startPortal(dir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', h, {})).status, 200);
  } finally {
    await stopPortal(portal.child);
  }
  assert.deepEqual(await listedApprovals(dir, 'epic-1'), ['pat.po']);
});

test('a portal approval followed by the command-line breakdown is still listed after a restart', async () => {
  const dir = await portalFolder(true);
  const b = cliBreakdown(dir);
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /status: broken_down/);
  assert.deepEqual(await listedApprovals(dir, 'epic-1'), ['pat.po']);
});

test('a data folder made only by the command-line tool keeps the approval in the grooming record and gets no approvals.json', () => {
  const dir = cliOnlyFolder();
  assert.equal(cliApprove(dir).code, 0);
  assert.ok(groomingHasApproval(dir));
  assert.ok(!existsSync(join(dir, 'approvals.json')));
  assert.equal(cliBreakdown(dir).code, 0);
  assert.ok(!existsSync(join(dir, 'approvals.json')));
});

test('the command-line approve keeps approvals of other products in approvals.json', () => {
  const dir = cliOnlyFolder();
  const snap = (JSON.parse(readFileSync(join(dir, 'grooming', id + '.json'), 'utf8')) as { approvals: unknown }).approvals;
  const other = { items: [{ productId: 'other-product', id: 'epic-1', version: 1 }], approvals: { 'epic-1': [{ memberId: 'amy.po', role: 'product_owner', version: 1, recordedAt: '2026-12-20T00:00:00.000Z', decision: { class: 'counts', counts: true, reason: 'x' } }] } };
  writeFileSync(join(dir, 'approvals.json'), JSON.stringify({ products: { [id]: snap, 'other-product': other } }, null, 2));
  assert.equal(cliApprove(dir).code, 0);
  const after = approvalsFile(dir).products;
  assert.deepEqual(after['other-product'], other);
  assert.deepEqual((after[id]!.approvals['epic-1'] ?? []).map((x) => x.memberId), ['pat.po']);
});

test('an approvals.json that cannot be used makes the command-line approve and breakdown fail closed without the file path', async () => {
  for (const content of ['{ not json', '{"x":1}', '{"products":[]}', '{"products":{"pantry-list":{"items":"x"}}}']) {
    const dir = await portalFolder();
    writeFileSync(join(dir, 'approvals.json'), content);
    const groomingBefore = readFileSync(join(dir, 'grooming', id + '.json'), 'utf8');
    for (const [r, what] of [[cliApprove(dir), 'approved'], [cliBreakdown(dir), 'broken down']] as const) {
      assert.equal(r.code, 1, content);
      assert.equal(r.err, 'approvals_file_unreadable: approvals.json in the data folder cannot be used, so recorded approvals cannot be read from it. Nothing was ' + what + '.');
      assert.ok(!r.err.includes(dir) && !/^\s+at /m.test(r.err), 'no file path and no stack trace');
    }
    assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), content);
    assert.equal(readFileSync(join(dir, 'grooming', id + '.json'), 'utf8'), groomingBefore);
  }
});

test('an approvals.json that cannot be written makes the command-line approve fail closed, records nothing and loses nothing', async (t) => {
  if (process.getuid?.() === 0) { t.skip('running as root, which ignores folder permissions'); return; }
  const dir = await portalFolder();
  const before = readFileSync(join(dir, 'approvals.json'), 'utf8');
  chmodSync(dir, 0o555);
  let a;
  try { a = cliApprove(dir); } finally { chmodSync(dir, 0o755); }
  assert.equal(a.code, 1);
  assert.equal(a.err, 'approvals_file_unwritable: approvals.json in the data folder could not be written, so the recorded approvals were not kept. Nothing was approved.');
  assert.ok(!a.err.includes(dir));
  assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), before);
  assert.ok(!groomingHasApproval(dir));

  const dir2 = await portalFolder();
  const before2 = readFileSync(join(dir2, 'approvals.json'), 'utf8');
  mkdirSync(join(dir2, 'approvals.json.tmp'));
  const a2 = cliApprove(dir2);
  assert.equal(a2.code, 1);
  assert.match(a2.err, /^approvals_file_unwritable: approvals\.json in the data folder could not be written/);
  assert.ok(!a2.err.includes(dir2));
  assert.equal(readFileSync(join(dir2, 'approvals.json'), 'utf8'), before2);
  assert.ok(!groomingHasApproval(dir2));
});
