// People stay signed in, and the AIs they let in go on, when the portal starts again on the same data folder
// (docs/portal-sign-in.md, "After a restart or an update"). Nothing in that folder signs anybody in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiAccessDesk } from '../src/ai-access.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, type FactoryGrant } from '../src/session.ts';
import { renewFactoryGrant } from '../src/setup/factory-client.ts';
import { SignInFolder } from '../src/sign-in-folder.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';

const MIN = 60_000, HOUR = 60 * MIN;
const ADA = 'user:ada.admin';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sign-ins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'sign-ins');
}
const files = (dir: string, kind = '') => readdirSync(dir).filter((n) => n.startsWith(kind) && n.endsWith('.json'));

/** A factory, and portals that start one after another on the same folder. */
async function world(t: TestContext) {
  const dir = folder(t), f = await peopleFactory(), registry = new InMemoryProductRegistry();
  t.after(() => f.close());
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  let stop = async () => {};
  const start = async () => {
    await stop();
    const keep = new SignInFolder(dir, f.url);
    const server = createPortal({
      registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false,
      factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url,
      sessions: new MemorySessionStore({ keep }), aiAccess: new AiAccessDesk({ keep }),
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    stop = () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  };
  await start();
  t.after(() => stop());
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const form = body instanceof URLSearchParams;
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { connection: 'close', ...(body === undefined || form ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  const letIn = async (cookie: string) => {
    const asked = (await call({}, 'POST', '/api/ai/sign-in', { name: 'Test AI' })).json as { device_code: string; user_code: string };
    const shown = await call({ cookie }, 'POST', '/ui/ai', new URLSearchParams({ code: asked.user_code }));
    const proof = /name="proof" value="([^"]+)"/.exec(shown.text)![1]!;
    assert.equal((await call({ cookie }, 'POST', '/ui/ai/decide', new URLSearchParams({ code: asked.user_code, proof, decision: 'approve' }))).status, 200);
    return (await call({}, 'POST', '/api/ai/token', { device_code: asked.device_code })).json.access_token as string;
  };
  return { dir, f, start, call, letIn, signIn: async (who: string, roles: string[] = []) => (await f.signIn(base, who, roles)).cookie };
}

test('after a restart the person is signed in and their AI goes on, and the folder holds nothing to sign in with', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ADA, ['admin']);
  const token = await w.letIn(cookie), ai = { 'x-portal-agent-token': token };
  assert.equal((await w.call(ai, 'GET', '/api/setup/status')).status, 200);

  const text = files(w.dir).map((n) => readFileSync(join(w.dir, n), 'utf8')).join('\n') + readdirSync(w.dir).join('\n');
  for (const secret of [cookie.split('=')[1]!, token, token.slice(10), 'factory-token', 'factory-refresh']) assert.ok(!text.includes(secret), 'in clear: ' + secret.slice(0, 8));
  assert.doesNotMatch(text, /"admin"|roles|privilege/, 'no rights');
  for (const n of files(w.dir)) assert.equal(statSync(join(w.dir, n)).mode & 0o777, 0o600);

  await w.start();
  assert.equal((await w.call(ai, 'GET', '/api/setup/status')).status, 200, 'the AI first, before its person is back');
  assert.equal((await w.call({ cookie }, 'GET', '/api/setup/status')).status, 200);
  assert.equal((await w.call({ cookie }, 'GET', '/api/ai/access')).json.acting.length, 1);

  // Rights are asked again, and so is who they are.
  for (const who of w.f.people.values()) who.roles = [];
  await w.start();
  assert.equal((await w.call(ai, 'GET', '/api/setup/status')).status, 403);
  w.f.people.clear();
  await w.start();
  assert.equal((await w.call({ cookie }, 'GET', '/portal-api/products')).status, 401, 'the first request asks the factory');
  assert.equal((await w.call(ai, 'GET', '/portal-api/products')).status, 401);
  assert.deepEqual(files(w.dir), []);
});

test('End now and sign-out remove it from the folder at once, also for an AI that has not come back since the restart', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ADA);
  const one = { 'x-portal-agent-token': await w.letIn(cookie) }, two = { 'x-portal-agent-token': await w.letIn(cookie) };
  assert.equal(files(w.dir, 'a-').length, 2);
  await w.start();
  const first = (await w.call({ cookie }, 'GET', '/api/ai/access')).json.acting[0].id as string;
  assert.equal((await w.call({ cookie }, 'POST', '/api/ai/end', { id: first })).json.ended, 1);
  assert.equal(files(w.dir, 'a-').length, 1);
  await w.start();
  assert.deepEqual([(await w.call(one, 'GET', '/api/ai/access')).status, (await w.call(two, 'GET', '/api/ai/access')).status], [401, 200]);
  await w.call({ cookie }, 'POST', '/auth/logout');
  assert.deepEqual(files(w.dir), []);
  await w.start();
  for (const who of [{ cookie }, two]) assert.equal((await w.call(who, 'GET', '/api/ai/access')).status, 401);
});

// ---- The store itself.

const grant = (n: number): FactoryGrant => ({ accessToken: `at-${n}`, refreshToken: `rt-${n}`, clientId: 'c', tokenEndpoint: 'http://f.test/token', resource: 'http://f.test/api' });
function portal(dir: string, clock = { now: Date.now() }, factory = 'http://f.test') {
  const keep = new SignInFolder(dir, factory), now = () => clock.now;
  const sessions = new MemorySessionStore({ now, keep }), desk = new AiAccessDesk({ now, keep });
  desk.onHold = (id, until) => sessions.hold(id, until);
  sessions.onEnd = (s) => desk.endSession(s.id);
  const letIn = (by: { id: string; principal: string }) => {
    const asked = desk.start('AI')!, seen = desk.look(asked.userCode, by);
    assert.ok(typeof seen === 'object');
    desk.decide({ code: asked.userCode, proof: seen.proof, approve: true, by, sessionEndsAt: sessions.endsAt(by.id) });
    const got = desk.collect(asked.deviceCode);
    assert.ok('token' in got);
    return got.token;
  };
  return { sessions, desk, letIn };
}

test('a restart makes nothing last longer: an hour without use, eight hours for an AI, twelve in all', (t) => {
  const dir = folder(t), clock = { now: Date.now() };
  const a = portal(dir, clock);
  const idle = a.sessions.create('user:idle', grant(1)), busy = a.sessions.create('user:busy', grant(2));
  const token = a.letIn(busy);
  clock.now += 50 * MIN;
  a.sessions.touch(busy.id);
  const b = portal(dir, clock);
  clock.now += 11 * MIN;
  assert.equal(b.sessions.get(idle.id), null);
  assert.equal(b.sessions.forBrowser(busy.id)?.principal, 'user:busy', 'its last use was written down');
  assert.equal(files(dir, 's-').length, 1);
  clock.now += 2 * HOUR;
  const c = portal(dir, clock);
  assert.equal(c.sessions.forBrowser(busy.id), null, 'the browser is signed out');
  assert.equal(c.sessions.get(c.desk.find(token)!.sessionId)?.factoryGrant?.refreshToken, 'rt-2', 'the AI goes on');
  clock.now += 5 * HOUR;
  const d = portal(dir, clock);
  assert.equal(d.desk.find(token), null);
  assert.equal(d.sessions.get(busy.id), null);
  assert.deepEqual(files(dir), []);
});

test('what nobody comes back for is removed when its time is up', (t) => {
  const dir = folder(t), clock = { now: Date.now() };
  const a = portal(dir, clock);
  a.letIn(a.sessions.create('user:one', grant(1)));
  const b = portal(dir, clock);
  clock.now += 7 * HOUR;
  b.sessions.get('nobody');
  assert.equal(files(dir).length, 2, 'the AI may still come');
  clock.now += 2 * HOUR;
  b.sessions.get('nobody');
  clock.now += 2 * MIN;
  b.sessions.get('nobody');
  assert.deepEqual(files(dir), []);
});

test('an entry that cannot be read, was changed or is of another factory counts as signed out, and is removed', (t) => {
  const broken: Array<[string, (v: Record<string, unknown>) => unknown]> = [
    ['no JSON', () => '{"v":1,'], ['another shape', () => []], ['the start moved', (v) => ({ ...v, startedAt: Number(v.startedAt) + HOUR })], ['what is sealed', (v) => ({ ...v, sealed: String(v.sealed).replace(/^..../, 'AAAA') })], ['nothing sealed', (v) => ({ ...v, sealed: undefined })],
    ['longer for the AI', (v) => ({ ...v, startedAt: 1, endsAt: 9e15, usedAt: undefined })],
  ];
  for (const [name, change] of broken) {
    const dir = folder(t), a = portal(dir), s = a.sessions.create('user:one', grant(1)), token = a.letIn(s);
    for (const n of files(dir)) { const v = change(JSON.parse(readFileSync(join(dir, n), 'utf8'))); writeFileSync(join(dir, n), typeof v === 'string' ? v : JSON.stringify(v)); }
    const b = portal(dir);
    assert.deepEqual([b.desk.find(token), b.sessions.get(s.id)], [null, null], name);
    assert.deepEqual(files(dir), [], name);
  }
  const dir = folder(t), a = portal(dir), s = a.sessions.create('user:one', grant(1)), token = a.letIn(s);
  const b = portal(dir, undefined, 'http://other.test');
  assert.deepEqual([b.desk.find(token), b.sessions.get(s.id)], [null, null]);
});

/** A factory that gives each refresh token once. A second use ends the sign-in, as the real one does. */
function tokens() {
  const state = { n: 1, ended: false, used: [] as string[], answer: 200 };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const given = new URLSearchParams(String(init.body)).get('refresh_token')!;
    state.used.push(given);
    await new Promise((r) => setTimeout(r, 40));
    if (state.answer !== 200) return Response.json({}, { status: state.answer });
    if (state.ended || given !== `rt-${state.n}`) { state.ended = true; return Response.json({ error: 'invalid_grant' }, { status: 400 }); }
    state.n += 1;
    return Response.json({ access_token: `at-${state.n}`, refresh_token: `rt-${state.n}`, expires_in: 600 });
  }) as unknown as typeof fetch;
  return { state, fetchImpl };
}

test('two portals on one folder use a refresh token once, and both go on with the new one', async (t) => {
  const dir = folder(t), f = tokens(), a = portal(dir), id = a.sessions.create('user:one', grant(1)).id, b = portal(dir);
  const renew = (p: typeof a) => renewFactoryGrant({ sessions: p.sessions, fetch: f.fetchImpl }, id, p.sessions.get(id)!.factoryGrant!);
  b.sessions.get(id);
  const both = await Promise.all([renew(a), renew(b)]);
  assert.deepEqual(both.map((g) => (g as FactoryGrant).accessToken), ['at-2', 'at-2']);
  // Later too: one that was away does not use what the other has used.
  await renew(a);
  assert.equal((await renew(b) as FactoryGrant).refreshToken, 'rt-3');
  assert.deepEqual([f.state.used, f.state.ended], [['rt-1', 'rt-2'], false]);
  assert.equal(portal(dir).sessions.get(id)!.factoryGrant!.refreshToken, 'rt-3', 'and it is there after a restart');
});

test('a refused renewal removes the entry at once; no clear answer keeps it', async (t) => {
  const dir = folder(t), f = tokens(), a = portal(dir), id = a.sessions.create('user:one', grant(1)).id;
  const renew = () => renewFactoryGrant({ sessions: a.sessions, fetch: f.fetchImpl }, id, a.sessions.get(id)!.factoryGrant!);
  f.state.answer = 503;
  assert.equal(await renew(), 'unknown');
  assert.equal(files(dir).length, 1);
  f.state.answer = 400;
  assert.equal(await renew(), 'refused');
  assert.deepEqual(files(dir), []);
});

test('what one portal ends is ended in the other, and a renewal on its way does not bring it back', async (t) => {
  const dir = folder(t), clock = { now: Date.now() }, f = tokens();
  const a = portal(dir, clock), s = a.sessions.create('user:one', grant(1)), token = a.letIn(s), b = portal(dir, clock);
  assert.ok(b.desk.find(token) && b.sessions.get(s.id));
  const renewing = renewFactoryGrant({ sessions: b.sessions, fetch: f.fetchImpl }, s.id, b.sessions.get(s.id)!.factoryGrant!);
  await new Promise((r) => setTimeout(r, 10));
  a.desk.endSession(s.id);
  a.sessions.delete(s.id);
  await renewing;
  assert.deepEqual(files(dir), []);
  clock.now += 1_000;
  assert.deepEqual([b.desk.find(token), b.sessions.get(s.id)], [null, null]);
});

test('a folder that takes nothing leaves the sign-ins as they were: in memory', async (t) => {
  const dir = folder(t);
  writeFileSync(dir, 'a file, no folder');
  const f = tokens(), a = portal(dir), s = a.sessions.create('user:one', grant(1)), token = a.letIn(s);
  assert.equal(a.desk.find(token)?.sessionId, s.id);
  assert.equal((await renewFactoryGrant({ sessions: a.sessions, fetch: f.fetchImpl }, s.id, grant(1)) as FactoryGrant).accessToken, 'at-2');
  assert.ok(a.sessions.get(s.id));
});

test('the portal process itself keeps them', async (t) => {
  const dir = folder(t), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, HOME: dir, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_DEV_TYPED_LOGIN: '1', BCL_FLEET_STATE_DIR: join(dir, 'state') };
  const run = async () => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { env, stdio: 'ignore' });
    t.after(() => p.kill('SIGKILL'));
    for (let i = 0; i < 300; i += 1) { if (await fetch(base + '/healthz').then((r) => r.ok, () => false)) return p; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('the portal did not start');
  };
  let p = await run();
  const login = await fetch(base + '/auth/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'user:one' }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('portal_session='))!;
  p.kill('SIGTERM');
  await once(p, 'exit');
  p = await run();
  assert.equal((await fetch(base + '/portal-api/products', { headers: { cookie } })).status, 200);
  p.kill('SIGTERM');
  await once(p, 'exit');
});
