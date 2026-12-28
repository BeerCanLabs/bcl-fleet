// Only a signed-in member of the product's current team reads its grooming
// (docs/guided-setup.md, "Only the product's current team reads a product's grooming").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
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
const prd = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: pantry-list\nrepo: acme/pantry\n');
const team0 = [
  { id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }, { id: 'dee.sign', role: 'designer' },
  { id: 'dev.dan', role: 'developer' }, { id: 'quinn.qa', role: 'qa' },
];
const team1 = [
  { id: 'pat.po', role: 'product_owner' }, { id: 'dee.sign', role: 'designer' }, { id: 'dev.dan', role: 'developer' },
  { id: 'new.ned', role: 'tech_lead' },
];

async function setup(base: string) {
  const po = await signIn(base, 'pat.po');
  const reg = await call(base, 'POST', '/api/products', po, { name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po', team: team0 });
  assert.equal(reg.status, 201, reg.text);
  assert.equal((await call(base, 'POST', P + '/grooming/propose', po, { prd })).status, 201);
  return po;
}

test("after a team change, only the product's current team reads its grooming", async () => {
  const portal = await startPortal();
  try {
    const po = await setup(portal.base);
    for (const who of ['pat.po', 'tl.lee', 'dee.sign', 'dev.dan', 'quinn.qa']) {
      const r = await call(portal.base, 'GET', P + '/grooming', await signIn(portal.base, who));
      assert.equal(r.status, 200, who + ': ' + r.text);
    }
    for (const who of ['other.po', 'new.ned']) {
      const r = await call(portal.base, 'GET', P + '/grooming', await signIn(portal.base, who));
      assert.equal(r.status, 404, who + ': ' + r.text);
      assert.equal(r.json.error, 'grooming_not_found');
    }
    const changed = await call(portal.base, 'PUT', P + '/team', po, { team: team1 });
    assert.equal(changed.status, 200, changed.text);
    for (const who of ['tl.lee', 'quinn.qa', 'other.po']) {
      const r = await call(portal.base, 'GET', P + '/grooming', await signIn(portal.base, who));
      assert.equal(r.status, 404, who + ' removed or never on the team: ' + r.text);
      assert.equal(r.json.error, 'grooming_not_found');
    }
    for (const who of ['pat.po', 'dee.sign', 'dev.dan', 'new.ned']) {
      const r = await call(portal.base, 'GET', P + '/grooming', await signIn(portal.base, who));
      assert.equal(r.status, 200, who + ' current team: ' + r.text);
      assert.deepEqual(r.json.epics.map((e: any) => e.number), [1]);
    }
    const unsigned = await call(portal.base, 'GET', P + '/grooming', none);
    assert.equal(unsigned.status, 401);
  } finally {
    await stopPortal(portal.child);
  }
});

test('a team member still gets grooming_not_found before a proposal, and an unknown product answers the same as one the person is not on', async () => {
  const portal = await startPortal();
  try {
    const po = await signIn(portal.base, 'pat.po');
    const reg = await call(portal.base, 'POST', '/api/products', po, { name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po', team: team0 });
    assert.equal(reg.status, 201, reg.text);
    const before = await call(portal.base, 'GET', P + '/grooming', po);
    assert.equal(before.status, 404, before.text);
    assert.equal(before.json.error, 'grooming_not_found');
    const unknown = await call(portal.base, 'GET', '/api/products/no-such-product/grooming', po);
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.error, 'grooming_not_found');
    const unsignedUnknown = await call(portal.base, 'GET', P + '/grooming', none);
    assert.equal(unsignedUnknown.status, 401);
  } finally {
    await stopPortal(portal.child);
  }
});
