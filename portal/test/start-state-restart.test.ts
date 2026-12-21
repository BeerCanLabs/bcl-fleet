// Deploy freezes, small-work requests and review rounds survive a portal restart
// (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, readdirSync } from 'node:fs';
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

async function startPortal(dataDir: string): Promise<{ base: string; child: ChildProcess }> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_DEV_TYPED_LOGIN: '1' };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    if (child.exitCode !== null) break;
    try { await fetch(base + '/api/fleet'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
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
const sized = { scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one button label' };

async function register(base: string, h: Record<string, string>) {
  const reg = await call(base, 'POST', '/api/products', h, {
    name: 'Pantry List', repos: ['acme/pantry'], techLead: 'tl.lee', pm: 'pat.po',
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'engineering' }],
  });
  assert.equal(reg.status, 201, reg.text);
}

test('a deploy freeze, small-work requests and review rounds are still there after the portal restarts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-start-state-restart-'));
  let portal = await startPortal(dataDir);
  let ids: string[] = [];
  let before: { small: string; first: string; rounds: string };
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    const a = await call(portal.base, 'POST', '/api/small-work', h, { repo: 'acme/pantry', title: 'Fix the checkout button' });
    const b = await call(portal.base, 'POST', '/api/small-work', h, { repo: 'acme/pantry', title: 'Fix a typo' });
    assert.equal(a.status, 201, a.text);
    assert.equal(b.status, 201, b.text);
    ids = [a.json.id, b.json.id];
    assert.equal((await call(portal.base, 'POST', '/api/small-work/' + ids[0] + '/size-check', h, sized)).status, 200);
    assert.equal((await call(portal.base, 'PUT', '/api/start-state/pantry-list', h, { deployFreeze: true })).status, 200);
    const st = await call(portal.base, 'POST', '/api/small-work/' + ids[0] + '/start', h);
    assert.equal(st.json.status, 'waiting', st.text);
    assert.equal((await call(portal.base, 'POST', P + '/review-rounds', h, { bytes: 4000 })).json.round, 1);
    assert.equal((await call(portal.base, 'POST', P + '/review-rounds', h, { bytes: 9000 })).json.round, 2);
    before = {
      small: (await call(portal.base, 'GET', '/api/small-work', h)).text,
      first: (await call(portal.base, 'GET', '/api/small-work/' + ids[0], h)).text,
      rounds: (await call(portal.base, 'GET', P + '/review-rounds', h)).text,
    };
  } finally {
    await stopPortal(portal.child);
  }
  for (const f of ['deploy-freezes.json', 'small-work.json', 'review-rounds.json']) {
    assert.ok(existsSync(join(dataDir, f)), f + ' kept in the data folder: ' + readdirSync(dataDir).join(', '));
  }

  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    const freeze = await call(portal.base, 'GET', '/api/start-state/pantry-list', h);
    assert.deepEqual(freeze.json, { productId: 'pantry-list', deployFreeze: true });
    assert.equal((await call(portal.base, 'GET', '/api/small-work', h)).text, before!.small);
    assert.equal((await call(portal.base, 'GET', '/api/small-work/' + ids[0], h)).text, before!.first);
    assert.equal((await call(portal.base, 'GET', '/api/small-work/' + ids[1], h)).status, 200);
    assert.equal((await call(portal.base, 'GET', P + '/review-rounds', h)).text, before!.rounds);
    // The freeze still holds small work after the restart.
    const held = await call(portal.base, 'POST', '/api/small-work/' + ids[1] + '/start', h);
    assert.equal(held.json.status, 'refused', 'not sized yet, so refused: ' + held.text);
    assert.equal((await call(portal.base, 'POST', '/api/small-work/' + ids[1] + '/size-check', h, sized)).status, 200);
    const wait = await call(portal.base, 'POST', '/api/small-work/' + ids[1] + '/start', h);
    assert.equal(wait.json.status, 'waiting', wait.text);
    assert.match(wait.json.startCheck.reason, /deploy freeze/);
    // The next review round continues the count.
    const next = await call(portal.base, 'POST', P + '/review-rounds', h, {});
    assert.equal(next.json.round, 3, next.text);
    // Clearing the freeze after the restart is kept too.
    assert.equal((await call(portal.base, 'PUT', '/api/start-state/pantry-list', h, { deployFreeze: false })).status, 200);
  } finally {
    await stopPortal(portal.child);
  }
  portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    assert.deepEqual((await call(portal.base, 'GET', '/api/start-state/pantry-list', h)).json, { productId: 'pantry-list', deployFreeze: false });
    const started = await call(portal.base, 'POST', '/api/small-work/' + ids[1] + '/start', h);
    assert.equal(started.json.status, 'started', started.text);
    assert.equal((await call(portal.base, 'GET', P + '/review-rounds', h)).json.length, 3);
    const waiting = await call(portal.base, 'GET', '/api/small-work/' + ids[1], h);
    assert.equal(waiting.json.status, 'started');
  } finally {
    await stopPortal(portal.child);
  }
});

test('when the data folder cannot be written, a deploy freeze, small-work request or review round is refused and nothing changes', { skip: process.getuid?.() === 0 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-start-state-ro-'));
  const portal = await startPortal(dataDir);
  try {
    const h = await signIn(portal.base, 'pat.po');
    await register(portal.base, h);
    chmodSync(dataDir, 0o500);
    try {
      const f = await call(portal.base, 'PUT', '/api/start-state/pantry-list', h, { deployFreeze: true });
      assert.ok(f.status >= 500, 'freeze write refused: ' + f.status + ' ' + f.text);
      const s = await call(portal.base, 'POST', '/api/small-work', h, { repo: 'acme/pantry', title: 'Fix a typo' });
      assert.ok(s.status >= 500, 'small-work write refused: ' + s.status + ' ' + s.text);
      const r = await call(portal.base, 'POST', P + '/review-rounds', h, {});
      assert.ok(r.status >= 500, 'review round write refused: ' + r.status + ' ' + r.text);
    } finally {
      chmodSync(dataDir, 0o700);
    }
    assert.deepEqual((await call(portal.base, 'GET', '/api/start-state/pantry-list', h)).json, { productId: 'pantry-list', deployFreeze: false });
    assert.deepEqual((await call(portal.base, 'GET', '/api/small-work', h)).json, []);
    assert.deepEqual((await call(portal.base, 'GET', P + '/review-rounds', h)).json, []);
    assert.equal((await call(portal.base, 'PUT', '/api/start-state/pantry-list', h, { deployFreeze: true })).status, 200);
  } finally {
    chmodSync(dataDir, 0o700);
    await stopPortal(portal.child);
  }
});

for (const [file, content] of [['deploy-freezes.json', '{not json'], ['small-work.json', '{"requests":{}}'], ['review-rounds.json', '[]']] as const) {
  test('a ' + file + ' the portal cannot read stops the start with one plain message and is left unchanged', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'portal-start-state-bad-'));
    writeFileSync(join(dataDir, file), content);
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir };
    delete env.PORTAL_FACTORY_URL;
    const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr!.on('data', (d) => { err += d; });
    const code = await new Promise<number | null>((r) => { child.on('exit', (c) => r(c)); setTimeout(() => { child.kill(); r(null); }, 15000); });
    assert.equal(code, 1, 'exit code; stderr: ' + err);
    assert.ok(err.includes(file), 'names the file: ' + err);
    assert.match(err, /The portal did not start, and the file was left unchanged/);
    assert.doesNotMatch(err, /\n\s+at /, 'no stack trace: ' + err);
    assert.equal(readFileSync(join(dataDir, file), 'utf8'), content);
  });
}

test('a portal started without a data folder keeps deploy freezes, small-work requests and review rounds in memory, as before', async () => {
  const { createPortal, unconfiguredInspector } = await import('../src/server.ts');
  const { InMemoryProductRegistry } = await import('../src/registry/product.ts');
  const { InMemoryConfigStore } = await import('../src/config/store.ts');
  const server = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', devTypedLogin: true });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    const h = await signIn(base, 'pat.po');
    await register(base, h);
    assert.equal((await call(base, 'PUT', '/api/start-state/pantry-list', h, { deployFreeze: true })).status, 200);
    assert.deepEqual((await call(base, 'GET', '/api/start-state/pantry-list', h)).json, { productId: 'pantry-list', deployFreeze: true });
    assert.equal((await call(base, 'POST', '/api/small-work', h, { repo: 'acme/pantry', title: 'Fix a typo' })).status, 201);
    assert.equal((await call(base, 'GET', '/api/small-work', h)).json.length, 1);
    assert.equal((await call(base, 'POST', P + '/review-rounds', h, {})).status, 201);
    assert.equal((await call(base, 'GET', P + '/review-rounds', h)).json.length, 1);
  } finally {
    server.close();
  }
});
