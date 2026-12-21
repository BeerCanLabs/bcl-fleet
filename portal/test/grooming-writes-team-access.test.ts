// Only a signed-in member of a product's team proposes, approves an epic or breaks down an epic for it
// (docs/guided-setup.md, "Only the product team proposes, approves and breaks down a product's grooming").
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

async function setup(base: string) {
  const po = await signIn(base, 'pat.po');
  const reg = await call(base, 'POST', '/api/products', po, {
    name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po',
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  });
  assert.equal(reg.status, 201, reg.text);
  assert.equal((await call(base, 'POST', P + '/grooming/propose', po, { prd })).status, 201);
  return po;
}

async function snapshot(base: string, po: Record<string, string>) {
  const g = await call(base, 'GET', P + '/grooming', po);
  const a = await call(base, 'GET', P + '/items/epic-1/approvals', po);
  return JSON.stringify([g.status, g.json, a.status, a.json?.approvals?.map((x: any) => [x.memberId, x.decision.class])]);
}

test("a signed-in person not on the product team cannot propose, approve an epic or break down an epic for it", async () => {
  const portal = await startPortal();
  try {
    const po = await setup(portal.base);
    const before = await snapshot(portal.base, po);
    const other = await signIn(portal.base, 'other.po');
    for (const [path, body] of [
      [P + '/grooming/propose', { prd, start_number: 50 }],
      [P + '/grooming/epics/1/approve', { role: 'product_owner' }],
      [P + '/grooming/epics/1/breakdown', {}],
    ] as const) {
      const r = await call(portal.base, 'POST', path, other, body);
      assert.equal(r.status, 404, path + ': ' + r.text);
      assert.equal(r.json.error, 'product_not_found', path + ': ' + r.text);
    }
    // A body that is not JSON is refused the same way, before it is read.
    const bad = await fetch(portal.base + P + '/grooming/propose', { method: 'POST', headers: other, body: '{not json' });
    assert.equal(bad.status, 404);
    assert.equal(await snapshot(portal.base, po), before, 'nothing changed');
    const g = await call(portal.base, 'GET', P + '/grooming', po);
    assert.deepEqual(g.json.epics.map((e: any) => e.number), [1]);
  } finally {
    await stopPortal(portal.child);
  }
});

test('team members still propose, approve and break down, and no sign-in still gets 401', async () => {
  const portal = await startPortal();
  try {
    const po = await setup(portal.base);
    const tl = await signIn(portal.base, 'tl.lee');
    const early = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {});
    assert.equal(early.status, 409, early.text);
    assert.equal(early.json.error, 'epic_unapproved');
    const lead = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, {});
    assert.equal(lead.status, 201, lead.text);
    assert.equal(lead.json.epic.decision.counts, false, 'the tech lead role is not required, as before');
    const approved = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' });
    assert.equal(approved.status, 201, approved.text);
    assert.equal(approved.json.epic.decision.counts, true);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {})).status, 200);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', tl, { prd })).status, 201);
    for (const path of [P + '/grooming/propose', P + '/grooming/epics/1/approve', P + '/grooming/epics/1/breakdown']) {
      const r = await call(portal.base, 'POST', path, none, { prd });
      assert.equal(r.status, 401, path + ': ' + r.text);
    }
    const unknown = await call(portal.base, 'POST', '/api/products/no-such-product/grooming/propose', po, { prd });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, 'product_not_found');
  } finally {
    await stopPortal(portal.child);
  }
});
