// Grooming epic approvals and breakdowns use the product's current team and approval rule
// (docs/guided-setup.md, "Grooming epic approvals and breakdowns use the product's current team and approval rule").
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


const prdFor = (id: string) => readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + id + '\nrepo: acme/' + id + '\n');

async function register(base: string, who: Record<string, string>, id: string, team: Array<{ id: string; role: string }>) {
  const reg = await call(base, 'POST', '/api/products', who, { name: id, repos: ['acme/' + id], techLead: team[1]?.id ?? team[0]!.id, pm: team[0]!.id, team });
  assert.equal(reg.status, 201, reg.text);
  const p = await call(base, 'POST', '/api/products/' + id + '/grooming/propose', who, { prd: prdFor(id) });
  assert.equal(p.status, 201, p.text);
}

test("after a team change, a grooming epic approval by the new product owner counts and the breakdown goes through", async () => {
  const portal = await startPortal();
  try {
    const S = '/api/products/shelf-notes';
    const olive = await signIn(portal.base, 'olive.owner');
    await register(portal.base, olive, 'shelf-notes', [{ id: 'olive.owner', role: 'product_owner' }, { id: 'pat.po', role: 'tech_lead' }]);
    assert.equal((await call(portal.base, 'PUT', S + '/team', olive, { team: [{ id: 'pat.po', role: 'product_owner' }] })).status, 200);
    const pat = await signIn(portal.base, 'pat.po');
    const ap = await call(portal.base, 'POST', S + '/grooming/epics/1/approve', pat, { role: 'product_owner' });
    assert.equal(ap.status, 201, ap.text);
    assert.equal(ap.json.epic.decision.counts, true, ap.text);
    assert.equal(ap.json.map.decision.counts, true, ap.text);
    assert.equal(ap.json.move_on.approved, true, ap.text);
    const listed = await call(portal.base, 'GET', S + '/items/epic-1/approvals', pat);
    assert.equal(listed.json.counting.length, 1, listed.text);
    const bd = await call(portal.base, 'POST', S + '/grooming/epics/1/breakdown', pat, {});
    assert.equal(bd.status, 200, bd.text);
    assert.equal(bd.json.status, 'broken_down');
    // Someone removed from the team, and someone never on it, are still refused.
    const off = await call(portal.base, 'POST', S + '/grooming/epics/1/breakdown', olive, {});
    assert.equal(off.status, 404, off.text);
    assert.equal(off.json.error, 'product_not_found');
  } finally {
    await stopPortal(portal.child);
  }
});

test('after the approving product owner is removed from the team, their earlier approval no longer lets the breakdown through', async () => {
  const portal = await startPortal();
  try {
    const P = '/api/products/pantry-list';
    const pat = await signIn(portal.base, 'pat.po');
    await register(portal.base, pat, 'pantry-list', [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }]);
    const ap = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', pat, { role: 'product_owner' });
    assert.equal(ap.status, 201, ap.text);
    assert.equal(ap.json.epic.decision.counts, true, ap.text);
    assert.equal((await call(portal.base, 'PUT', P + '/team', pat, { team: [{ id: 'tl.lee', role: 'product_owner' }] })).status, 200);
    const tl = await signIn(portal.base, 'tl.lee');
    const listed = await call(portal.base, 'GET', P + '/items/epic-1/approvals', tl);
    assert.equal(listed.json.counting.length, 0, listed.text);
    const bd = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {});
    assert.equal(bd.status, 409, bd.text);
    assert.equal(bd.json.error, 'epic_unapproved');
    const ap2 = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, { role: 'product_owner' });
    assert.equal(ap2.json.epic.decision.counts, true, ap2.text);
    const bd2 = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {});
    assert.equal(bd2.status, 200, bd2.text);
  } finally {
    await stopPortal(portal.child);
  }
});

test('after the approval rule changes, grooming epic approvals and the breakdown use the current rule', async () => {
  const portal = await startPortal();
  try {
    const S = '/api/products/shelf-notes';
    const olive = await signIn(portal.base, 'olive.owner');
    await register(portal.base, olive, 'shelf-notes', [{ id: 'olive.owner', role: 'product_owner' }, { id: 'pat.po', role: 'tech_lead' }]);
    assert.equal((await call(portal.base, 'PUT', S + '/config', olive, { approval_rule: { roles: ['tech_lead'] } })).status, 200);
    const pat = await signIn(portal.base, 'pat.po');
    const ap = await call(portal.base, 'POST', S + '/grooming/epics/1/approve', pat, { role: 'tech_lead' });
    assert.equal(ap.status, 201, ap.text);
    assert.equal(ap.json.epic.decision.counts, true, ap.text);
    const bd = await call(portal.base, 'POST', S + '/grooming/epics/1/breakdown', pat, {});
    assert.equal(bd.status, 200, bd.text);
  } finally {
    await stopPortal(portal.child);
  }
});

test('with no team change, the product owner approval counts, a tech lead approval for product_owner does not, and the breakdown needs the product owner', async () => {
  const portal = await startPortal();
  try {
    const P = '/api/products/control-box';
    const pat = await signIn(portal.base, 'pat.po');
    await register(portal.base, pat, 'control-box', [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }]);
    const tl = await signIn(portal.base, 'tl.lee');
    const bad = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, { role: 'product_owner' });
    assert.equal(bad.status, 201, bad.text);
    assert.equal(bad.json.epic.decision.counts, false, bad.text);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {})).status, 409);
    const ap = await call(portal.base, 'POST', P + '/grooming/epics/1/approve', pat, { role: 'product_owner' });
    assert.equal(ap.json.epic.decision.counts, true, ap.text);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', tl, {})).status, 200);
    const other = await signIn(portal.base, 'other.po');
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', other, { role: 'product_owner' })).status, 404);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', { 'content-type': 'application/json' }, {})).status, 401);
  } finally {
    await stopPortal(portal.child);
  }
});
