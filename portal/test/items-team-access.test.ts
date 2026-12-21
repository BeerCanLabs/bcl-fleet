// Only a signed-in member of a product's team reads or changes its grooming items and the approvals recorded on them
// (docs/guided-setup.md, "Only the product team reads and changes a product's grooming items and recorded approvals").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));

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

async function startPortal(): Promise<{ base: string; child: ChildProcess }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-items-team-'));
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
const none = { 'content-type': 'application/json' };

async function setup(base: string) {
  const po = await signIn(base, 'pat.po');
  const reg = await call(base, 'POST', '/api/products', po, {
    name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po',
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  });
  assert.equal(reg.status, 201, reg.text);
  assert.equal((await call(base, 'POST', P + '/items', po, { id: 'epic-1', version: 1 })).status, 201);
  const approved = await call(base, 'POST', P + '/items/epic-1/approvals', po, { version: 1 });
  assert.equal(approved.status, 201, approved.text);
  assert.equal(approved.json.decision.counts, true);
  return po;
}

test("a signed-in person not on the product team cannot read or change the product's grooming items or recorded approvals", async () => {
  const portal = await startPortal();
  try {
    const po = await setup(portal.base);
    const other = await signIn(portal.base, 'other.po');
    for (const [method, path, body] of [
      ['GET', P + '/items/epic-1', undefined],
      ['GET', P + '/items/epic-1/approvals', undefined],
      ['POST', P + '/items', { id: 'epic-2', version: 1 }],
      ['PUT', P + '/items/epic-1', { version: 5 }],
      ['POST', P + '/items/epic-1/approvals', { version: 1 }],
      ['GET', P + '/items/no-such-item', undefined],
    ] as const) {
      const r = await call(portal.base, method, path, other, body);
      assert.equal(r.status, 404, method + ' ' + path + ': ' + r.text);
      assert.equal(r.json.error, 'product_not_found', method + ' ' + path + ': ' + r.text);
    }
    // Nothing changed: the item is still version 1 and the product owner's approval still counts.
    const item = await call(portal.base, 'GET', P + '/items/epic-1', po);
    assert.equal(item.status, 200);
    assert.equal(item.json.version, 1);
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-2', po)).status, 404, 'epic-2 was not added');
    const list = await call(portal.base, 'GET', P + '/items/epic-1/approvals', po);
    assert.equal(list.status, 200);
    assert.equal(list.json.approvals.length, 1);
    assert.equal(list.json.counting.length, 1);
  } finally {
    await stopPortal(portal.child);
  }
});

test('team members still read and change the items and approvals, and no sign-in still gets 401', async () => {
  const portal = await startPortal();
  try {
    const po = await setup(portal.base);
    const tl = await signIn(portal.base, 'tl.lee');
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-1', tl)).status, 200);
    assert.equal((await call(portal.base, 'GET', P + '/items/epic-1/approvals', tl)).status, 200);
    assert.equal((await call(portal.base, 'POST', P + '/items', tl, { id: 'epic-2', version: 1 })).status, 201);
    const lead = await call(portal.base, 'POST', P + '/items/epic-2/approvals', tl, { version: 1 });
    assert.equal(lead.status, 201);
    assert.equal(lead.json.decision.counts, false, 'the tech lead role is not required, as before');
    assert.equal((await call(portal.base, 'PUT', P + '/items/epic-2', po, { version: 2 })).status, 200);
    const missing = await call(portal.base, 'GET', P + '/items/no-such-item', po);
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'item_not_found');
    for (const [method, path] of [['GET', P + '/items/epic-1'], ['GET', P + '/items/epic-1/approvals'], ['POST', P + '/items'], ['PUT', P + '/items/epic-1']] as const) {
      const r = await call(portal.base, method, path, none, method === 'GET' ? undefined : { id: 'epic-3', version: 1 });
      assert.equal(r.status, 401, method + ' ' + path + ': ' + r.text);
    }
    const unknown = await call(portal.base, 'GET', '/api/products/no-such-product/items/epic-1', po);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, 'product_not_found');
  } finally {
    await stopPortal(portal.child);
  }
});
