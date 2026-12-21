// A portal error when the data folder cannot be written or read leaves out the file path
// (docs/guided-setup.md, "A portal error when the data folder cannot be written or read leaves out the file path").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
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

const prdFor = (p: string) => readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + p + '\nrepo: acme/' + p + '\n');
const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

async function setup(warm: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-data-folder-errors-'));
  let portal = await startPortal(dir);
  const h = await signIn(portal.base, 'pat.po');
  assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
  assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd: prdFor(id) })).status, 201);
  if (!warm) { await stopPortal(portal.child); portal = await startPortal(dir); }
  else await call(portal.base, 'GET', P + '/grooming', h);
  return { dir, portal };
}

function readOnly(dir: string, on: boolean) {
  const g = join(dir, 'grooming');
  for (const f of readdirSync(g)) chmodSync(join(g, f), on ? 0o444 : 0o644);
  chmodSync(g, on ? 0o555 : 0o755);
  for (const f of readdirSync(dir)) if (f.endsWith('.json')) chmodSync(join(dir, f), on ? 0o444 : 0o644);
  chmodSync(dir, on ? 0o555 : 0o755);
  for (const sub of ['map-comments', 'map-revisions', 'map-locks']) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) chmodSync(join(d, f), on ? 0o444 : 0o644);
    chmodSync(d, on ? 0o555 : 0o755);
  }
}

const snapshot = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f + '=' + readFileSync(join(dir, f), 'utf8')).join('\n')
  + readdirSync(join(dir, 'grooming')).filter((f) => f.endsWith('.json')).map((f) => f + '=' + readFileSync(join(dir, 'grooming', f), 'utf8')).join('\n');

function assertPlain(r: { status: number; text: string }, error: string, dir: string) {
  assert.equal(r.status, 500, r.text);
  const body = JSON.parse(r.text) as { error: string; errors: string[] };
  assert.equal(body.error, error, r.text);
  assert.ok(!r.text.includes(dir) && !r.text.includes('/tmp/') && !/EACCES|EISDIR|EPERM|EROFS/.test(r.text) && !/\n\s+at /.test(r.text), 'no path, file system code or stack: ' + r.text);
}

// Permission checks do not stop root, so the cases that make a folder or file read-only are skipped as root.
const notRoot = { skip: process.getuid?.() === 0 };

for (const warm of [false, true]) {
  const tag = warm ? 'while running' : 'before start';
  test(`(${tag}) a read-only data folder: failed writes answer 500 data_folder_unwritable without the file path, and nothing changes`, notRoot, async () => {
    const { dir, portal } = await setup(warm);
    try {
      const before = snapshot(dir);
      readOnly(dir, true);
      const po = await signIn(portal.base, 'pat.po');
      const results = [
        await call(portal.base, 'POST', '/api/products', po, { name: 'second', repos: ['acme/second'], techLead: 'tl.lee', pm: 'pat.po', team }),
        await call(portal.base, 'POST', P + '/grooming/propose', po, { prd: prdFor(id) }),
        await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }),
        await call(portal.base, 'POST', P + '/items/epic-1/approvals', po, { role: 'product_owner', version: 1 }),
        await call(portal.base, 'PUT', P + '/items/epic-1', po, { version: 2 }),
      ];
      if (!warm) {
        results.push(await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {}));
        results.push(await call(portal.base, 'GET', P + '/grooming', po));
      }
      for (const r of results) assertPlain(r, 'data_folder_unwritable', dir);
      if (warm) {
        assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {})).status, 409);
        assert.equal((await call(portal.base, 'GET', P + '/grooming', po)).status, 200);
      }
      assert.equal((await call(portal.base, 'GET', P + '/items/epic-1/approvals', po)).status, 200);
      readOnly(dir, false);
      assert.equal(snapshot(dir), before, 'files unchanged');
      // Writable again: the same writes succeed.
      assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' })).status, 201);
      assert.equal(portal.child.exitCode, null, 'portal kept running');
    } finally {
      readOnly(dir, false);
      await stopPortal(portal.child);
    }
  });
}

test('another failed write (approvals.json.tmp is a directory): the epic approve answers 500 data_folder_unwritable without the file path', async () => {
  const { dir, portal } = await setup(true);
  try {
    mkdirSync(join(dir, 'approvals.json.tmp'));
    const po = await signIn(portal.base, 'pat.po');
    assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }), 'data_folder_unwritable', dir);
    const g = await call(portal.base, 'GET', P + '/grooming', po);
    assert.ok(g.status === 200 && !g.text.includes(dir), 'GET grooming answers 200 without the path: ' + g.status);
    assert.equal((await call(portal.base, 'POST', '/api/products', po, { name: 'second', repos: ['acme/second'], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
  } finally {
    await stopPortal(portal.child);
  }
});

test('a grooming folder that cannot be written: proposing and the epic approve answer 500 data_folder_unwritable without the file path', notRoot, async () => {
  const { dir, portal } = await setup(true);
  const g = join(dir, 'grooming');
  try {
    chmodSync(g, 0o555);
    const po = await signIn(portal.base, 'pat.po');
    assertPlain(await call(portal.base, 'POST', P + '/grooming/propose', po, { prd: prdFor(id) }), 'data_folder_unwritable', dir);
    assertPlain(await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }), 'data_folder_unwritable', dir);
    chmodSync(g, 0o755);
    assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' })).status, 201);
  } finally {
    chmodSync(g, 0o755);
    await stopPortal(portal.child);
  }
});

test('a grooming record that cannot be read when the portal first loads it answers 500 data_folder_unreadable without the file path', notRoot, async () => {
  const { dir, portal } = await setup(false);
  const rec = join(dir, 'grooming', id + '.json');
  try {
    await stopPortal(portal.child);
    chmodSync(rec, 0o000);
    const again = await startPortal(dir);
    try {
      const po = await signIn(again.base, 'pat.po');
      assertPlain(await call(again.base, 'GET', P + '/grooming', po), 'data_folder_unreadable', dir);
      assertPlain(await call(again.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' }), 'data_folder_unreadable', dir);
      assert.equal((await call(again.base, 'GET', '/api/products', po)).status, 200);
      chmodSync(rec, 0o644);
      assert.equal((await call(again.base, 'GET', P + '/grooming', po)).status, 200);
    } finally {
      chmodSync(rec, 0o644);
      await stopPortal(again.child);
    }
  } finally {
    chmodSync(rec, 0o644);
  }
});

test('other errors are unchanged: a grooming record that is not valid JSON, a malformed body, and an unknown product', async () => {
  const { dir, portal } = await setup(false);
  try {
    const po = await signIn(portal.base, 'pat.po');
    const bad = await fetch(portal.base + P + '/grooming/epics/1/approve', { method: 'POST', headers: po, body: '{ not json' });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, 'invalid_json');
    assert.equal((await call(portal.base, 'GET', '/api/products/no-such-product/grooming', po)).status >= 400, true);
    writeFileSync(join(dir, 'grooming', id + '.json'), '{ not json');
    const r = await call(portal.base, 'GET', P + '/grooming', po);
    // A grooming record that is not valid JSON now answers 500 grooming_file_unreadable with a plain message
    // (docs/guided-setup.md, "A grooming record that cannot be read is answered plainly and is not overwritten").
    assert.equal(r.status, 500);
    assert.equal((JSON.parse(r.text) as { error: string }).error, 'grooming_file_unreadable');
    assert.ok(!/JSON at position/.test(r.text), r.text);
  } finally {
    await stopPortal(portal.child);
  }
});

// Files written directly with writeFileSync (archie-sessions.json, drafts.json, map-comments/<product>.json) fail on open, as a read does.
for (const nodeArgs of [[], ['--stack-trace-limit=0']]) {
  const how = nodeArgs.length ? ', also with no stack trace' : '';
  test(`a read-only data folder while running: submitting a PRD and commenting on a map answer 500 data_folder_unwritable without the file path${how}`, notRoot, async () => {
    const { dir, portal: first } = await setup(true);
    let portal = first;
    try {
      if (nodeArgs.length) {
        await stopPortal(portal.child);
        const port = await freePort();
        const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_DEV_TYPED_LOGIN: '1' };
        delete env.PORTAL_FACTORY_URL;
        const child = spawn(process.execPath, [...nodeArgs, serverTs], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
        const base = 'http://127.0.0.1:' + port;
        let up = false;
        for (let i = 0; i < 100 && !up; i++) {
          if (child.exitCode !== null) break;
          try { await fetch(base + '/auth/login'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
        }
        assert.ok(up, 'portal started');
        portal = { base, child };
      }
      const po = await signIn(portal.base, 'pat.po');
      assert.equal((await call(portal.base, 'POST', '/portal-api/products/' + id + '/prd', po, { prd: prdFor(id) })).status, 201);
      const comment = { target: { kind: 'demo', id: 'store' }, text: 'hello' };
      const warm = await call(portal.base, 'POST', P + '/maps/epic-1/comments', po, comment);
      assert.ok(warm.status === 201 || warm.status === 200, 'comment while writable: ' + warm.status + ' ' + warm.text);
      const before = snapshot(dir);
      readOnly(dir, true);
      assertPlain(await call(portal.base, 'POST', '/portal-api/products/' + id + '/prd', po, { prd: prdFor(id) }), 'data_folder_unwritable', dir);
      assertPlain(await call(portal.base, 'POST', P + '/maps/epic-1/comments', po, comment), 'data_folder_unwritable', dir);
      assert.equal((await call(portal.base, 'GET', '/portal-api/products/' + id + '/drafts', po)).status, 200);
      assert.equal((await call(portal.base, 'GET', P + '/maps/epic-1/comments', po)).status, 200);
      readOnly(dir, false);
      assert.equal(snapshot(dir), before, 'files unchanged');
      assert.equal((await call(portal.base, 'POST', '/portal-api/products/' + id + '/prd', po, { prd: prdFor(id) })).status, 201);
      assert.equal(portal.child.exitCode, null, 'portal kept running');
    } finally {
      readOnly(dir, false);
      await stopPortal(portal.child);
    }
  });
}

test('a grooming record that cannot be read stays 500 data_folder_unreadable, a failed read is not taken for a write', notRoot, async () => {
  const { dir, portal } = await setup(false);
  const rec = join(dir, 'grooming', id + '.json');
  try {
    await stopPortal(portal.child);
    chmodSync(rec, 0o000);
    const again = await startPortal(dir);
    try {
      const po = await signIn(again.base, 'pat.po');
      assertPlain(await call(again.base, 'GET', P + '/grooming', po), 'data_folder_unreadable', dir);
    } finally {
      chmodSync(rec, 0o644);
      await stopPortal(again.child);
    }
  } finally {
    chmodSync(rec, 0o644);
  }
});
