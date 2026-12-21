// A grooming record that cannot be read is answered plainly and is not overwritten
// (docs/guided-setup.md, "A grooming record that cannot be read is answered plainly and is not overwritten").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const cliTs = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
const id = 'pantry-list';
const P = '/api/products/' + id;
const PLAIN = 'the grooming record for this product in the data folder cannot be read as a grooming record, so nothing was changed. The record is left as it is.';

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

function cli(args: string[]) {
  const r = spawnSync(process.execPath, [cliTs, ...args], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const prd = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + id + '\nrepo: acme/' + id + '\n');
const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

async function setup(warm: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'grooming-record-unreadable-'));
  let portal = await startPortal(dir);
  const h = await signIn(portal.base, 'pat.po');
  assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
  assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd })).status, 201);
  if (warm) await call(portal.base, 'GET', P + '/grooming', h);
  return { dir, portal, restart: !warm };
}

const badRecords: Record<string, string> = {
  'not valid JSON': '{ not json',
  'cut-off JSON': '{\n  "grooming": {\n    "productId": "pantry-list",',
  'empty file': '',
  'JSON null': 'null',
  'JSON array': '[]',
  'JSON object without grooming': '{"productId":"pantry-list"}',
  'grooming without a proposal': '{"grooming":{"productId":"pantry-list"}}',
  'proposal whose epics are not a list': '{"grooming":{"productId":"pantry-list","team":[],"approval_rule":{"roles":[]},"proposal":{"epics":{}},"breakdowns":{}}}',
  'a grooming record for another product': '{"grooming":{"productId":"other-product","team":[],"approval_rule":{"roles":[]},"proposal":{"epics":[],"maps":[]},"breakdowns":{}}}',
};

function assertPlain(r: { status: number; text: string }, dir: string) {
  assert.equal(r.status, 500, r.text);
  const body = JSON.parse(r.text) as { error: string; errors: string[] };
  assert.equal(body.error, 'grooming_file_unreadable', r.text);
  assert.deepEqual(body.errors, [PLAIN], r.text);
  assert.ok(!r.text.includes(dir) && !/JSON at position|Cannot read properties|Unexpected end|\n\s+at /.test(r.text), 'no path, parser text or stack: ' + r.text);
}

function assertCliPlain(r: { code: number | null; err: string }, dir: string) {
  assert.equal(r.code, 1, r.err);
  assert.equal(r.err, 'grooming_file_unreadable: ' + PLAIN);
  assert.ok(!r.err.includes(dir));
}

for (const warm of [false, true]) {
  const tag = warm ? 'while running' : 'after a restart';
  test(`(${tag}) a grooming record that cannot be used answers 500 grooming_file_unreadable plainly on read, propose, epic approve and breakdown, and is not overwritten`, async () => {
    const { dir, portal: first } = await setup(warm);
    let portal = first;
    try {
      const rec = join(dir, 'grooming', id + '.json');
      const teamYaml = join(dir, 'team.yaml');
      writeFileSync(teamYaml, '- id: pat.po\n  role: product_owner\n');
      const prdFile = join(dir, 'prd.md');
      writeFileSync(prdFile, prd);
      for (const [label, content] of Object.entries(badRecords)) {
        if (!warm) await stopPortal(portal.child);
        writeFileSync(rec, content);
        if (!warm) portal = await startPortal(dir);
        const po = await signIn(portal.base, 'pat.po');
        const approvalsBefore = readFileSync(join(dir, 'approvals.json'), 'utf8');
        assertPlain(await call(portal.base, 'GET', P + '/grooming', po), dir);
        assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }), dir);
        assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {}), dir);
        assertCliPlain(cli(['list', '--product', id, '--actor', 'pat.po', '--data', dir]), dir);
        assertCliPlain(cli(['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--instruction', 'record approval', '--data', dir]), dir);
        assertCliPlain(cli(['breakdown', '--product', id, '--epic', '1', '--data', dir]), dir);
        assertCliPlain(cli(['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir]), dir);
        assert.equal(readFileSync(rec, 'utf8'), content, label + ': cli propose left the record');
        assertPlain(await call(portal.base, 'POST', P + '/grooming/propose', po, { prd }), dir);
        assert.equal(readFileSync(rec, 'utf8'), content, label + ': portal propose left the record');
        assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), approvalsBefore, label + ': approvals.json unchanged');
        assert.ok(!readdirSync(join(dir, 'grooming')).some((f) => f.endsWith('.tmp')), 'no temporary file left');
        // Access checks still come first.
        assert.equal((await call(portal.base, 'GET', P + '/grooming', { 'content-type': 'application/json' })).status, 401, label);
        const other = await signIn(portal.base, 'other.po');
        assert.equal((await call(portal.base, 'GET', P + '/grooming', other)).status, 404, label);
        assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', other, { prd })).status, 404, label);
      }
    } finally {
      await stopPortal(portal.child);
    }
  });
}

test('unchanged: no grooming record answers 404 grooming_not_found, proposing works, and proposing again replaces a valid record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grooming-record-unreadable-ok-'));
  const portal = await startPortal(dir);
  try {
    const po = await signIn(portal.base, 'pat.po');
    assert.equal((await call(portal.base, 'POST', '/api/products', po, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
    const none = await call(portal.base, 'GET', P + '/grooming', po);
    assert.equal(none.status, 404, none.text);
    assert.equal((JSON.parse(none.text) as { error: string }).error, 'grooming_not_found');
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', po, { prd })).status, 201);
    assert.equal((await call(portal.base, 'GET', P + '/grooming', po)).status, 200);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', po, { prd })).status, 201);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' })).status, 201);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', await signIn(portal.base, 'tl.lee'), { role: 'tech_lead' })).status, 201);
    const bd = await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {});
    assert.equal(bd.status, 200, bd.text);
    await stopPortal(portal.child);
    const again = await startPortal(dir);
    try {
      const po2 = await signIn(again.base, 'pat.po');
      const g = await call(again.base, 'GET', P + '/grooming', po2);
      assert.equal(g.status, 200, g.text);
      assert.deepEqual(Object.keys((JSON.parse(g.text) as { breakdowns: object }).breakdowns), ['1']);
      const teamYaml = join(dir, 'team.yaml');
      writeFileSync(teamYaml, '- id: pat.po\n  role: product_owner\n');
      const prdFile = join(dir, 'prd.md');
      writeFileSync(prdFile, prd);
      const c = cli(['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir]);
      assert.equal(c.code, 0, c.err);
      assert.equal(cli(['list', '--product', id, '--actor', 'pat.po', '--data', dir]).code, 0);
    } finally {
      await stopPortal(again.child);
    }
  } finally {
    await stopPortal(portal.child);
  }
});

// Review fix: a grooming record with no approvals copy is answered as unreadable, and a record whose approvals copy has
// no items is read by the grooming command-line tool as the portal reads it
// (docs/guided-setup.md, "Review of this branch: a grooming record with no approvals, and approvals with no items").
for (const warm of [false, true]) {
  const tag = warm ? 'while running' : 'after a restart';
  test(`(${tag}) review: a grooming record with no approvals copy answers 500 grooming_file_unreadable plainly and is not overwritten; approvals with no items is read by the command-line tool`, async () => {
    const { dir, portal: first } = await setup(warm);
    let portal = first;
    try {
      const rec = join(dir, 'grooming', id + '.json');
      const teamYaml = join(dir, 'team.yaml');
      writeFileSync(teamYaml, '- id: pat.po\n  role: product_owner\n');
      const prdFile = join(dir, 'prd.md');
      writeFileSync(prdFile, prd);
      const snap = JSON.parse(readFileSync(rec, 'utf8')) as Record<string, unknown>;
      const noApprovals = { ...snap };
      delete noApprovals.approvals;
      const cases: Record<string, string> = {
        'no approvals copy': JSON.stringify(noApprovals, null, 2) + '\n',
      };
      for (const [label, content] of Object.entries(cases)) {
        if (!warm) await stopPortal(portal.child);
        writeFileSync(rec, content);
        if (!warm) portal = await startPortal(dir);
        const po = await signIn(portal.base, 'pat.po');
        assertPlain(await call(portal.base, 'GET', P + '/grooming', po), dir);
        assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }), dir);
        assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {}), dir);
        assertCliPlain(cli(['list', '--product', id, '--actor', 'pat.po', '--data', dir]), dir);
        assertCliPlain(cli(['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--instruction', 'record approval', '--data', dir]), dir);
        assertCliPlain(cli(['breakdown', '--product', id, '--epic', '1', '--data', dir]), dir);
        assertCliPlain(cli(['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir]), dir);
        assert.equal(readFileSync(rec, 'utf8'), content, label + ': cli propose left the record');
        assertPlain(await call(portal.base, 'POST', P + '/grooming/propose', po, { prd }), dir);
        assert.equal(readFileSync(rec, 'utf8'), content, label + ': portal propose left the record');
      }
      // approvals copy with no items: the portal and the command-line tool both read it.
      const emptyApprovals = JSON.stringify({ ...snap, approvals: {} }, null, 2) + '\n';
      if (!warm) await stopPortal(portal.child);
      writeFileSync(rec, emptyApprovals);
      if (!warm) portal = await startPortal(dir);
      const po = await signIn(portal.base, 'pat.po');
      assert.equal((await call(portal.base, 'GET', P + '/grooming', po)).status, 200);
      const l = cli(['list', '--product', id, '--actor', 'pat.po', '--data', dir]);
      assert.equal(l.code, 0, l.err);
      const cp = cli(['propose', prdFile, '--product', id, '--team', teamYaml, '--data', dir]);
      assert.equal(cp.code, 0, cp.err);
    } finally {
      await stopPortal(portal.child);
    }
  });
}
