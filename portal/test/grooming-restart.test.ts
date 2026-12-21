// A product's grooming records and recorded approvals survive a portal restart
// (docs/guided-setup.md, "Grooming records and recorded approvals survive a portal restart").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const prd = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: pantry-list\nrepo: acme/pantry\n');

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
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const P = '/api/products/pantry-list';

async function register(base: string, h: Record<string, string>) {
  const reg = await call(base, 'POST', '/api/products', h, {
    name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po',
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'engineering' }],
  });
  assert.equal(reg.status, 201, reg.text);
}

test('grooming records, items and recorded approvals are still there after the portal restarts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-restart-'));
  let portal = await startPortal(dataDir);
  let before: { grooming: string; approvals: string; item: string };
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd })).status, 201);
    assert.equal((await call(portal.base, 'POST', P + '/items', h, { id: 'epic-1', version: 1 })).status, 201);
    const ap = await call(portal.base, 'POST', P + '/items/epic-1/approvals', h, { role: 'product_owner', version: 1 });
    assert.equal(ap.status, 201, ap.text);
    assert.equal(ap.json.decision.counts, true);
    const g = await call(portal.base, 'GET', P + '/grooming', h);
    const a = await call(portal.base, 'GET', P + '/items/epic-1/approvals', h);
    const i = await call(portal.base, 'GET', P + '/items/epic-1', h);
    assert.equal(g.status, 200);
    assert.equal(a.status, 200);
    before = { grooming: g.text, approvals: a.text, item: i.text };
  } finally {
    await stopPortal(portal.child);
  }
  assert.ok(existsSync(join(dataDir, 'grooming', 'pantry-list.json')), 'grooming record kept in the data folder');
  assert.ok(existsSync(join(dataDir, 'approvals.json')), 'items and approvals kept in the data folder');

  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const g = await call(portal.base, 'GET', P + '/grooming', h);
    const a = await call(portal.base, 'GET', P + '/items/epic-1/approvals', h);
    const i = await call(portal.base, 'GET', P + '/items/epic-1', h);
    assert.equal(g.status, 200, g.text);
    assert.equal(a.status, 200, a.text);
    assert.equal(i.status, 200, i.text);
    assert.equal(g.text, before!.grooming);
    assert.equal(a.text, before!.approvals);
    assert.equal(i.text, before!.item);
    assert.equal(a.json.counting.length, 1);

    // Changing an item's version after the restart keeps the item and its earlier approvals.
    assert.equal((await call(portal.base, 'PUT', P + '/items/epic-1', h, { version: 2 })).status, 200);
    // Another product's team does not see this product's grooming after the restart.
    const other = await signIn(portal.base, 'other.po');
    const o = await call(portal.base, 'GET', P + '/grooming', other);
    assert.equal(o.status, 404, o.text);
    // Not signed in: refused, as before.
    assert.equal((await call(portal.base, 'GET', P + '/grooming', {})).status, 401);
  } finally {
    await stopPortal(portal.child);
  }

  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const i = await call(portal.base, 'GET', P + '/items/epic-1', h);
    assert.equal(i.json.version, 2);
    const a = await call(portal.base, 'GET', P + '/items/epic-1/approvals', h);
    assert.equal(a.json.approvals.length, 1);
  } finally {
    await stopPortal(portal.child);
  }
});

test('epic approvals and breakdowns made in grooming are still there after the portal restarts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-epic-restart-'));
  let portal = await startPortal(dataDir);
  let breakdownBefore = '';
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd })).status, 201);
    const ap = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', h, { role: 'product_owner' });
    assert.equal(ap.status, 201, ap.text);
    const b = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', h, {});
    assert.equal(b.status, 200, b.text);
    breakdownBefore = b.text;
  } finally {
    await stopPortal(portal.child);
  }
  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const g = await call(portal.base, 'GET', P + '/grooming', h);
    assert.equal(g.status, 200, g.text);
    assert.ok(g.json.breakdowns && g.json.breakdowns['1'], 'breakdown kept: ' + g.text.slice(0, 300));
    const b = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', h, {});
    assert.equal(b.status, 200, 'approved epic still moves on after the restart: ' + b.text);
    assert.equal(b.text, breakdownBefore);
    const a = await call(portal.base, 'GET', P + '/items/epic-1/approvals', h);
    assert.equal(a.status, 200, a.text);
    assert.equal(a.json.counting.length, 1);
  } finally {
    await stopPortal(portal.child);
  }
});

test('a portal started without a data folder keeps grooming and approvals in memory, as before', async () => {
  const { createPortal } = await import('../src/server.ts');
  const { InMemoryProductRegistry } = await import('../src/registry/product.ts');
  const { InMemoryConfigStore } = await import('../src/config/store.ts');
  const { unconfiguredInspector } = await import('../src/server.ts');
  const server = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', devTypedLogin: true });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    const h = await signIn(base, 'pat.po');
    await register(base, h);
    assert.equal((await call(base, 'POST', P + '/items', h, { id: 'epic-1', version: 1 })).status, 201);
    assert.equal((await call(base, 'GET', P + '/items/epic-1', h)).status, 200);
  } finally {
    server.close();
  }
});

test('when the data folder cannot be written, the change is refused and nothing changes in memory', { skip: process.getuid?.() === 0 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-ro-'));
  const portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    chmodSync(dataDir, 0o500);
    try {
      const item = await call(portal.base, 'POST', P + '/items', h, { id: 'epic-9', version: 1 });
      assert.ok(item.status >= 500, 'item write refused: ' + item.status + ' ' + item.text);
      const g = await call(portal.base, 'POST', P + '/grooming/propose', h, { prd });
      assert.ok(g.status >= 500, 'grooming write refused: ' + g.status + ' ' + g.text);
    } finally {
      chmodSync(dataDir, 0o700);
    }
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-9', h)).status, 404);
    assert.equal((await call(portal.base, 'GET', P + '/grooming', h)).status, 404);
    assert.equal((await call(portal.base, 'POST', P + '/items', h, { id: 'epic-9', version: 1 })).status, 201);
  } finally {
    chmodSync(dataDir, 0o700);
    await stopPortal(portal.child);
  }
});

test('an approvals.json the portal cannot read stops the start with a plain message and is left unchanged', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-bad-'));
  writeFileSync(join(dataDir, 'approvals.json'), '{not json');
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (d) => { err += d; });
  const code = await new Promise<number | null>((r) => { child.on('exit', (c) => r(c)); setTimeout(() => { child.kill(); r(null); }, 15000); });
  assert.equal(code, 1, 'exit code; stderr: ' + err);
  assert.match(err, /approvals\.json/);
  assert.equal(readFileSync(join(dataDir, 'approvals.json'), 'utf8'), '{not json');
});

test('the grooming command-line tool still keeps and reads a product with --data', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'grooming-cli-'));
  const prdFile = join(dataDir, 'prd.md');
  writeFileSync(prdFile, readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8'));
  const teamFile = join(dataDir, 'team.yaml');
  writeFileSync(teamFile, '- id: pat.po\n  role: product\n');
  const cli = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
  const { spawnSync } = await import('node:child_process');
  const run = spawnSync(process.execPath, [cli, 'propose', prdFile, '--product', 'widget-shop', '--team', teamFile, '--data', dataDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(dataDir, 'grooming', 'widget-shop.json')));
  assert.ok(!existsSync(join(dataDir, 'approvals.json')), 'the command-line tool does not write approvals.json');
});

test('when only the grooming record cannot be written, a failed grooming approval, propose or breakdown changes nothing', { skip: process.getuid?.() === 0 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-record-ro-'));
  let portal = await startPortal(dataDir);
  const gdir = join(dataDir, 'grooming');
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd })).status, 201);
    const approvalsBefore = readFileSync(join(dataDir, 'approvals.json'), 'utf8');
    chmodSync(gdir, 0o500);
    try {
      const ap = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', h, { role: 'product_owner' });
      assert.ok(ap.status >= 500, 'epic approval refused: ' + ap.status + ' ' + ap.text);
      const again = await call(portal.base, 'POST', P + '/grooming/propose', h, { prd, start_number: 10 });
      assert.ok(again.status >= 500, 'propose refused: ' + again.status + ' ' + again.text);
    } finally {
      chmodSync(gdir, 0o700);
    }
    for (const item of ['epic-1', 'map-1']) {
      const a = await call(portal.base, 'GET', P + '/items/' + item + '/approvals', h);
      assert.equal(a.json.approvals.length, 0, item + ' has no approval from the failed request: ' + a.text);
    }
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-10', h)).status, 404, 'no item from the failed propose');
    assert.equal(readFileSync(join(dataDir, 'approvals.json'), 'utf8'), approvalsBefore, 'approvals.json unchanged');

    // A breakdown whose record cannot be written is not shown afterwards.
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', h, { role: 'product_owner' })).status, 201);
    chmodSync(gdir, 0o500);
    try {
      const b = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', h, {});
      assert.ok(b.status >= 500, 'breakdown refused: ' + b.status + ' ' + b.text);
    } finally {
      chmodSync(gdir, 0o700);
    }
    const g = await call(portal.base, 'GET', P + '/grooming', h);
    assert.deepEqual(Object.keys(g.json.breakdowns ?? {}), [], 'no breakdown kept in memory: ' + g.text.slice(0, 200));
  } finally {
    chmodSync(gdir, 0o700);
    await stopPortal(portal.child);
  }
  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const g = await call(portal.base, 'GET', P + '/grooming', h);
    assert.deepEqual(Object.keys(g.json.breakdowns ?? {}), []);
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-10', h)).status, 404);
  } finally {
    await stopPortal(portal.child);
  }
});

test('an approvals.json the portal cannot read stops the start with one plain message, without a stack trace', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-grooming-bad-plain-'));
  writeFileSync(join(dataDir, 'approvals.json'), '{not json');
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (d) => { err += d; });
  const code = await new Promise<number | null>((r) => { child.on('exit', (c) => r(c)); setTimeout(() => { child.kill(); r(null); }, 15000); });
  assert.equal(code, 1, 'exit code; stderr: ' + err);
  assert.match(err, /approvals\.json cannot be read as JSON/);
  assert.doesNotMatch(err, /\n\s+at /, 'no stack trace: ' + err);
  assert.equal(readFileSync(join(dataDir, 'approvals.json'), 'utf8'), '{not json');
});
