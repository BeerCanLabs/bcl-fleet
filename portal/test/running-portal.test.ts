// How the running portal behaves around its requests: locks left behind, a factory that does not answer, logs, stopping,
// readiness, compressed files, and page views that change nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { FactoryAdminCheck } from '../src/admin/fleet-admin.ts';
import { ApprovalsLockTimeout, FileApprovalStore } from '../src/approval/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { removeLeftoverTemporaryFiles } from '../src/data-folder-write.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { FileProductRegistry, InMemoryProductRegistry, type FlowRunRecord } from '../src/registry/product.ts';
import type { LogEntry } from '../src/request-log.ts';
import { MemorySessionStore } from '../src/session.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const inFolder = async (run: (dir: string) => unknown) => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-running-'));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

// ---- The approvals lock.

test('a lock left by a stopped process is taken away; one that may be held is not', () => inFolder((dir) => {
  const lock = join(dir, 'approvals.json.lock');
  const host = hostname();
  const s = new FileApprovalStore(dir, { lockWaitMs: 60 });
  let version = 0;
  const change = () => s.putItem('p', 'epic-1', ++version);
  const age = (seconds: number) => { const at = Date.now() / 1000 - seconds; utimesSync(lock, at, at); };

  // The same process id on this host, from before a restart: a container's portal is always process 1.
  writeFileSync(lock, `${process.pid} ${host} an-earlier-process\n`);
  change();
  assert.ok(!existsSync(lock), 'the lock is gone after the change');
  // The same process id in another container on the folder, which may be alive.
  for (const text of [`${process.pid} another-container its-mark\n`, `1 another-container its-mark\n`, `${process.ppid} ${host} its-mark\n`, `${process.pid}\n`]) {
    writeFileSync(lock, text);
    assert.throws(change, ApprovalsLockTimeout, text);
    assert.equal(readFileSync(lock, 'utf8'), text, 'left to whoever holds it');
  }
  // From another host only age tells; a process alive on this host keeps its lock whatever its age.
  writeFileSync(lock, `1 another-container its-mark\n`); age(31);
  change();
  writeFileSync(lock, `${process.ppid} ${host} its-mark\n`); age(300);
  assert.throws(change, ApprovalsLockTimeout);
  rmSync(lock);
  change();
  assert.deepEqual(readdirSync(dir), ['approvals.json']);
}));

test('an approval waits for the lock while other requests are answered', () => inFolder(async (dir) => {
  const approvals = new FileApprovalStore(dir, { lockWaitMs: 200 });
  const p = await start({ approvals });
  try {
    await p.registry.register({ name: 'Widget Shop', repos: ['o/r'], techLead: 'pat.po', pm: 'pat.po' });
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    writeFileSync(join(dir, 'approvals.json.lock'), `${process.ppid} ${hostname()} its-mark\n`);
    const approval = fetch(p.base + '/api/products/widget-shop/items', { method: 'POST', headers: { cookie }, body: JSON.stringify({ id: 'epic-1', version: 1 }) });
    let worst = 0;
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      await (await fetch(p.base + '/healthz')).arrayBuffer();
      worst = Math.max(worst, performance.now() - t);
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(worst < 150, `the health check took ${Math.round(worst)} ms`);
    rmSync(join(dir, 'approvals.json.lock'));
    assert.equal((await approval).status, 201);
  } finally { p.close(); }
}));

// ---- A factory that does not answer.

const grant = { accessToken: 'a', clientId: 'c', tokenEndpoint: 'http://f.test/token', resource: 'http://f.test/api' };

test('the fleet admin check gives up soon, is shared, is remembered for a moment, and never lets anyone in', async () => {
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat', grant);
  let calls = 0;
  let answer: (r: Response) => void = () => {};
  const check = new FactoryAdminCheck({ factoryUrl: 'http://f.test', sessions, env: {}, waitMs: 60, fetch: (() => { calls += 1; return new Promise<Response>((r) => { answer = r; }); }) as typeof fetch });
  const started = performance.now();
  assert.deepEqual(await Promise.all([check.isAdmin(session), check.isAdmin(session), check.isAdmin(session)]), [false, false, false]);
  assert.equal(await check.isAdmin(session), false);
  assert.ok(performance.now() - started < 1_000);
  assert.equal(calls, 1);
  // The answer that comes after all counts.
  answer(new Response(JSON.stringify({ actor: 'user:pat', roles: ['admin'] }), { status: 200 }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await check.isAdmin(session), true);
});

test('sign-out, static files and a member\'s own product do not wait for the factory', async () => {
  const sessions = new MemorySessionStore();
  let asked = 0;
  const hangs = ((url: string | URL | Request) => { if (String(url).includes('whoami')) asked += 1; return new Promise<Response>(() => {}); }) as typeof fetch;
  const p = await start({ sessions, factoryUrl: 'http://f.test', fetch: hangs });
  try {
    await p.registry.register({ name: 'Widget Shop', repos: ['o/r'], techLead: 'user:pat', pm: 'user:pat' });
    const cookie = `portal_session=${sessions.create('user:pat', grant).id}`;
    const started = performance.now();
    for (const [method, path, status] of [['GET', '/ui/flow-client.js', 200], ['GET', '/api/products/widget-shop', 200], ['GET', '/api/products/widget-shop/items/x', 404], ['POST', '/auth/logout', 303]] as const) {
      const res = await fetch(p.base + path, { method, headers: { cookie }, redirect: 'manual' });
      await res.arrayBuffer();
      assert.equal(res.status, status, path);
    }
    assert.equal(asked, 0);
    assert.ok(performance.now() - started < 1_500);
  } finally { p.close(); }
});

// ---- Logs.

test('requests and server errors are logged without anything a person sent', async () => {
  const log: LogEntry[] = [];
  const registry = new InMemoryProductRegistry();
  const p = await start({ registry, log: (e) => log.push(e) });
  try {
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    registry.list = async () => { throw new TypeError('could not read /data/private for word-in-message'); };
    const res = await fetch(p.base + '/api/products?q=word-in-query', { headers: { cookie } });
    assert.equal(res.status, 500);
    await res.arrayBuffer();
    await (await fetch(p.base + '/api/products/word-in-id', { headers: { cookie, authorization: 'Bearer word-in-token' } })).arrayBuffer();
    await (await fetch(p.base + '/healthz')).arrayBuffer();
    await new Promise((r) => setTimeout(r, 30));
    const error = log.find((e) => e.event === 'error')!;
    assert.deepEqual([error.error, error.method, error.route, error.id], ['TypeError', 'GET', '/api/products', res.headers.get('x-request-id')]);
    assert.ok((error.frames as string[]).some((f) => f.includes('server.ts')));
    assert.ok(log.some((e) => e.event === 'request' && e.route === '/api/products/:product' && e.status === 404));
    assert.ok(!log.some((e) => e.route === '/healthz'));
    assert.doesNotMatch(JSON.stringify(log), new RegExp(`word-in|pat\\.po|/data/|${cookie.split('=')[1]}`));
  } finally { p.close(); }
});

// ---- Compressed files.

test('the chat script and large pages are sent compressed, with the base path in them, and the script is not sent twice', async () => {
  const raw = (url: string, headers: Record<string, string>) => new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    httpGet(url, { headers }, (res) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(c) })); }).on('error', reject);
  });
  for (const basePath of ['', '/fleet']) {
    const p = await start({ basePath });
    try {
      const cookie = await sessionCookieFor(p.base + basePath, 'pat.po');
      for (const path of ['/ui/flow-client.js', '/ui/setup/product']) {
        const plain = await raw(p.base + basePath + path, { cookie });
        const small = await raw(p.base + basePath + path, { cookie, 'accept-encoding': 'br, gzip' });
        assert.deepEqual([plain.headers['content-encoding'], small.headers['content-encoding']], [undefined, 'gzip']);
        assert.ok(small.body.length < plain.body.length / 2);
        assert.equal(gunzipSync(small.body).toString(), plain.body.toString(), path);
        if (basePath) assert.match(plain.body.toString(), /["']\/fleet\//);
        assert.equal((await raw(p.base + basePath + path, { cookie, 'accept-encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
      }
      const first = await raw(p.base + basePath + '/ui/flow-client.js', {});
      const again = await raw(p.base + basePath + '/ui/flow-client.js', { 'if-none-match': String(first.headers.etag) });
      assert.deepEqual([again.status, again.body.length], [304, 0]);
    } finally { p.close(); }
  }
});

// ---- Writes that would change nothing.

test('recording the same run again writes nothing', () => inFolder(async (dir) => {
  const run: FlowRunRecord = { runId: 'r1', state: 'running', progress: 'Working.', startedBy: 'pat.po' };
  const registry = new FileProductRegistry(dir);
  await registry.register({ name: 'Widget Shop', repos: ['o/r'], techLead: 'a', pm: 'a' });
  const locks = new MapLockStore({ dataDir: dir });
  locks.lock({ productId: 'widget-shop', mapId: 'm', revision: 1, approvedBy: 'a', role: 'r', lockedAt: '', flow: run });
  await registry.recordFlowRun('widget-shop', run);
  const inodes = () => [join(dir, 'products.json'), join(dir, 'map-locks', 'widget-shop.json')].map((f) => statSync(f).ino);
  const before = inodes();
  assert.deepEqual((await registry.recordFlowRun('widget-shop', { ...run })).flowRun, run);
  assert.deepEqual(locks.setFlow('widget-shop', 'm', { ...run })?.flow, run);
  assert.deepEqual(inodes(), before);
  await registry.recordFlowRun('widget-shop', { ...run, progress: 'Nearly done.' });
  assert.equal((await new FileProductRegistry(dir).get('widget-shop'))?.flowRun?.progress, 'Nearly done.');
}));

test('old temporary files are removed at start, and nothing else is', () => inFolder((dir) => {
  const old = `a.json.12.${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.tmp`;
  for (const f of [old, old.replace('a.json', 'fresh.json'), 'notes.tmp', 'a.json']) writeFileSync(join(dir, f), 'x');
  const at = Date.now() / 1000 - 7_200;
  for (const f of [old, 'notes.tmp', 'a.json']) utimesSync(join(dir, f), at, at);
  removeLeftoverTemporaryFiles(dir);
  assert.deepEqual(readdirSync(dir).sort(), ['a.json', old.replace('a.json', 'fresh.json'), 'notes.tmp'].sort());
}));

// ---- Stopping and readiness.

test('on SIGTERM the portal finishes the request in progress and stops; /readyz says whether it can take work', () => inFolder(async (dir) => {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: join(dir, 'data'), PORTAL_DEV_TYPED_LOGIN: '1' };
  for (const k of ['NODE_TEST_CONTEXT', 'PORTAL_FACTORY_URL', 'PORTAL_PUBLIC_URL']) delete env[k];
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 200; i++) { try { await fetch(base + '/healthz'); break; } catch { await new Promise((r) => setTimeout(r, 50)); } }
    const ready = await fetch(base + '/readyz');
    assert.deepEqual([ready.status, await ready.json()], [200, { ready: true }]);
    const cookie = await sessionCookieFor(base, 'pat.po');
    // A request whose body is still arriving when the portal is told to stop.
    let finish: () => void = () => {};
    const slow = fetch(base + '/api/small-work', {
      method: 'POST', headers: { cookie }, duplex: 'half',
      body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"repo":"o/r",')); finish = () => { c.enqueue(new TextEncoder().encode('"title":"t"}')); c.close(); }; } }),
    } as RequestInit);
    await new Promise((r) => setTimeout(r, 150));
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    finish();
    assert.equal((await slow).status, 201);
    assert.equal(await exited, 0);
    const lines = stderr.trim().split('\n').map((l) => JSON.parse(l) as LogEntry);
    assert.ok(lines.some((l) => l.event === 'stopping'));
    assert.ok(lines.some((l) => l.route === '/api/small-work' && l.status === 201));
  } finally { child.kill('SIGKILL'); }
}));

test('/readyz answers 503 when the portal cannot take work', async () => {
  const p = await start({ ready: () => false });
  try {
    assert.equal((await fetch(p.base + '/readyz')).status, 503);
    assert.equal((await fetch(p.base + '/healthz')).status, 200);
  } finally { p.close(); }
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

async function start(extra: Partial<PortalDeps>) {
  const registry = extra.registry ?? new InMemoryProductRegistry();
  const server = createPortal({ registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', ...extra });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { registry, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
