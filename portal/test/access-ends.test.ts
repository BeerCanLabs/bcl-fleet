// Access ends when it should: sessions run out, a person the factory no longer accepts decides nothing, tokens are
// revoked at sign-out, someone taken off a team loses the product, and a write must come from the portal's own pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { MemorySessionStore, SESSION_LIMITS, sessionLimitsFromEnv, type FactoryGrant } from '../src/session.ts';
import { isProductMember, memberRole, productMembers } from '../src/intake/access.ts';
import { inlineScripts, sameOriginWrite } from '../src/security-headers.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const MIN = 60_000;
const grant: FactoryGrant = { accessToken: 'a', refreshToken: 'r', clientId: 'c', tokenEndpoint: 'http://f.test/token', resource: 'http://f.test/api' };

// ---- Sessions.

test('a session ends after an hour without use, and twelve hours after sign-in however much it is used', () => {
  assert.deepEqual([SESSION_LIMITS.idleMs, SESSION_LIMITS.absoluteMs], [60 * MIN, 720 * MIN]);
  let now = 0;
  const ended: string[] = [];
  const s = new MemorySessionStore({ now: () => now });
  s.onEnd = (x) => ended.push(x.principal);
  const idle = s.create('user:idle', grant);
  const busy = s.create('user:busy');
  for (now = 30 * MIN; now < 720 * MIN; now += 30 * MIN) {
    assert.ok(s.get(busy.id), `still there after ${now / MIN} minutes`);
    s.touch(busy.id);
    if (now >= 60 * MIN) assert.equal(s.get(idle.id), null);
  }
  assert.deepEqual(ended, ['user:idle']);
  now = 720 * MIN;
  s.touch(busy.id);
  assert.equal(s.get(busy.id), null);
  assert.equal(s.size, 0);
});

test('reading a session does not keep it alive; only the person using it does', () => {
  let now = 0;
  const s = new MemorySessionStore({ now: () => now });
  const one = s.create('user:one');
  for (now = 0; now < 59 * MIN; now += MIN) s.get(one.id);
  now = 60 * MIN;
  assert.equal(s.get(one.id), null);
});

test('sessions are capped for one person and in all, the least recently used first', () => {
  let now = 0;
  const s = new MemorySessionStore({ now: () => now, max: 5, maxPerPerson: 2 });
  const mine = [1, 2, 3].map(() => { now += 1; return s.create('user:one'); });
  assert.deepEqual(mine.map((x) => Boolean(s.get(x.id))), [false, true, true]);
  const others = [1, 2, 3].map((i) => { now += 1; return s.create('user:other' + i); });
  assert.equal(s.size, 5);
  now += 1;
  s.touch(mine[1]!.id);
  s.create('user:new');
  assert.equal(s.size, 5);
  assert.ok(s.get(mine[1]!.id));
  assert.equal(s.get(mine[2]!.id), null);
  assert.ok(others.every((x) => s.get(x.id)));
});

test('session limits come from the settings, and one that is not a number above zero is refused', () => {
  assert.deepEqual(sessionLimitsFromEnv({}), SESSION_LIMITS);
  const set = sessionLimitsFromEnv({ PORTAL_SESSION_IDLE_MINUTES: '15', PORTAL_SESSION_MAX_HOURS: '8', PORTAL_SESSION_LIMIT: '100' });
  assert.deepEqual([set.idleMs, set.absoluteMs, set.max], [15 * MIN, 480 * MIN, 100]);
  for (const env of [{ PORTAL_SESSION_IDLE_MINUTES: '0' }, { PORTAL_SESSION_MAX_HOURS: 'never' }, { PORTAL_SESSION_LIMIT: '1.5' }]) assert.throws(() => sessionLimitsFromEnv(env), /above zero/);
});

// ---- The factory's word on who a person is.

const codes = new Map<string, string>();
async function fakeFactory(opts: { revocation?: 'yes' | 'no' | 'elsewhere' } = {}) {
  const people = new Map<string, { actor: string; roles: string[] }>();
  const state = { actor: 'user:pat.po', roles: [] as string[], down: false, revoked: [] as string[], elsewhere: 0 };
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    const form = new URLSearchParams(raw);
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
        ...(opts.revocation === 'yes' ? { revocation_endpoint: `${base}/revoke` } : opts.revocation === 'elsewhere' ? { revocation_endpoint: `http://localhost:${(server.address() as AddressInfo).port}/elsewhere` } : {}),
      });
    }
    if (url.pathname === '/register') return json(201, { client_id: 'portal' });
    if (url.pathname === '/token') {
      if (codes.get(form.get('code') ?? '') !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return json(400, {});
      const token = `tok-${++n}`;
      people.set(token, { actor: state.actor, roles: state.roles });
      return json(200, { access_token: token, refresh_token: `ref-${n}`, expires_in: 600 });
    }
    if (url.pathname === '/revoke') { state.revoked.push(form.get('token') ?? ''); people.delete(form.get('token') ?? ''); return json(200, {}); }
    if (url.pathname === '/elsewhere') { state.elsewhere += 1; return json(200, {}); }
    if (state.down) return void req.socket.destroy();
    if (url.pathname === '/api/v1/whoami') {
      const who = people.get(String(req.headers.authorization ?? '').replace('Bearer ', ''));
      return who ? json(200, who) : json(401, {});
    }
    return json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, people, state, close: () => { server.closeAllConnections(); server.close(); } };
}

async function rig(factory?: Awaited<ReturnType<typeof fakeFactory>>, extra: Partial<PortalDeps> = {}) {
  const registry = new InMemoryProductRegistry();
  const probe = createServer();
  const port = await new Promise<number>((r) => probe.listen(0, '127.0.0.1', () => { const p = (probe.address() as AddressInfo).port; probe.close(() => r(p)); }));
  const base = `http://127.0.0.1:${port}`;
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x',
    ...(factory ? { devTypedLogin: false, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }), factoryUrl: factory.url } : {}), ...extra,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const signIn = async () => {
    const start = await fetch(base + '/auth/factory/start', { redirect: 'manual' });
    const to = new URL(start.headers.get('location')!);
    const code = 'code-' + Math.random();
    codes.set(code, to.searchParams.get('code_challenge')!);
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${to.searchParams.get('state')}`, {
      redirect: 'manual', headers: { cookie: start.headers.getSetCookie()[0]!.split(';')[0]! },
    });
    const cookie = back.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('portal_session='));
    assert.ok(cookie, 'signed in');
    return cookie;
  };
  const call = async (cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, error: (() => { try { return (JSON.parse(text) as { error?: string }).error; } catch { return undefined; } })() };
  };
  return { base, registry, call, signIn, close: () => { server.closeAllConnections(); server.close(); } };
}
const items = '/api/products/widget-shop/items';
const seed = (registry: InMemoryProductRegistry) => registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' });

test('an approval is refused when the factory no longer accepts the person, and their session ends', async () => {
  const f = await fakeFactory();
  const p = await rig(f);
  try {
    await seed(p.registry);
    const cookie = await p.signIn();
    assert.equal((await p.call(cookie, 'POST', items, { id: 'epic-1', version: 1 })).status, 201);
    assert.equal((await p.call(cookie, 'POST', `${items}/epic-1/approvals`, { version: 1 })).status, 201);
    f.people.clear(); // the factory ended every sign-in
    assert.equal((await p.call(cookie, 'GET', `${items}/epic-1`)).status, 200, 'reading is not a decision');
    const late = await p.call(cookie, 'POST', `${items}/epic-1/approvals`, { version: 1 });
    assert.deepEqual([late.status, late.error], [401, 'session_ended']);
    assert.match(late.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await p.call(cookie, 'GET', `${items}/epic-1`)).status, 401);
    const again = await p.signIn();
    const list = JSON.parse((await p.call(again, 'GET', `${items}/epic-1/approvals`)).text) as { approvals: unknown[] };
    assert.equal(list.approvals.length, 1, 'the refused approval was not recorded');
  } finally { p.close(); f.close(); }
});

test('a decision is refused, and can be tried again, while the factory cannot be asked who the person is', async () => {
  const f = await fakeFactory();
  const p = await rig(f);
  try {
    await seed(p.registry);
    const cookie = await p.signIn();
    f.state.down = true;
    const r = await p.call(cookie, 'PUT', '/api/products/widget-shop/config', { review: { juror_count: 1 } });
    assert.deepEqual([r.status, r.error], [503, 'identity_not_confirmed']);
    f.state.down = false;
    assert.equal((await p.call(cookie, 'PUT', '/api/products/widget-shop/config', { review: { juror_count: 1 } })).status, 200);
  } finally { p.close(); f.close(); }
});

test('someone who is no longer a factory admin, or whom the factory knows as someone else, makes no admin change', async () => {
  const f = await fakeFactory();
  const p = await rig(f);
  try {
    f.state.roles = ['admin'];
    const cookie = await p.signIn();
    const settings = { company_name: 'Acme' };
    assert.equal((await p.call(cookie, 'PUT', '/api/admin/settings', settings)).status, 200);
    for (const who of f.people.values()) who.roles = [];
    const demoted = await p.call(cookie, 'PUT', '/api/admin/settings', { company_name: 'Other' });
    assert.equal(demoted.status, 403, 'checked now, not from the answer a minute ago');
    for (const who of f.people.values()) { who.roles = ['admin']; who.actor = 'user:someone.else'; }
    assert.equal((await p.call(cookie, 'PUT', '/api/admin/settings', settings)).status, 401);
  } finally { p.close(); f.close(); }
});

test('signing out revokes both tokens when the factory offers it, and still signs out when it does not', async () => {
  for (const revocation of ['yes', 'no', 'elsewhere'] as const) {
    const f = await fakeFactory({ revocation });
    const p = await rig(f);
    try {
      const cookie = await p.signIn();
      assert.equal((await p.call(cookie, 'POST', '/auth/logout')).status, 303);
      assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 401);
      assert.deepEqual(f.state.revoked.sort(), revocation === 'yes' ? ['ref-1', 'tok-1'] : [], revocation);
      assert.equal(f.state.elsewhere, 0, 'no token is sent to an address off the factory');
    } finally { p.close(); f.close(); }
  }
});

test('tokens are revoked too when a session runs out', async () => {
  const f = await fakeFactory({ revocation: 'yes' });
  let now = Date.now();
  const p = await rig(f, { sessions: new MemorySessionStore({ now: () => now }) });
  try {
    const cookie = await p.signIn();
    assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 200);
    now += 61 * MIN;
    assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 401);
    for (let i = 0; i < 100 && f.state.revoked.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.state.revoked.length, 2);
  } finally { p.close(); f.close(); }
});

// ---- Product membership.

test('membership is the current team; the recorded owner counts only while there is no product owner', () => {
  const p = { productId: 'x', name: 'X', repos: [], createdAt: '', pm: 'old.pm', techLead: 'old.lead', owner: 'reg.owner', team: [{ id: 'new.po', role: 'product_owner' }, { id: 'rev[bot]', role: 'reviewer' }] } as Product;
  assert.deepEqual(['new.po', 'old.pm', 'old.lead', 'reg.owner', 'rev[bot]', ''].map((id) => isProductMember(p, id)), [true, false, false, false, false, false]);
  assert.deepEqual([memberRole(p, 'new.po'), memberRole(p, 'old.pm'), memberRole(p, 'reg.owner')], ['product_owner', null, null]);
  const noOwner = { ...p, team: [{ id: 'des.kim', role: 'designer' }] } as Product;
  assert.deepEqual(productMembers(noOwner), ['des.kim', 'reg.owner']);
  assert.equal(memberRole(noOwner, 'reg.owner'), 'owner');
  assert.equal(isProductMember({ ...noOwner, owner: undefined } as Product, 'old.pm'), false);
});

test('someone taken off the team loses the product at once, on the API and on the pages', async () => {
  const p = await rig();
  try {
    await p.registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', owner: 'pat.po' });
    const lead = await sessionCookieFor(p.base, 'tl.lee');
    const po = await sessionCookieFor(p.base, 'pat.po');
    const paths = ['/api/products/widget-shop', '/portal-api/products/widget-shop', '/ui/products/widget-shop', '/api/repos/example-org/widget-shop'];
    for (const path of paths) assert.equal((await p.call(lead, 'GET', path)).status, 200, path);
    assert.equal((await p.call(po, 'PUT', '/api/products/widget-shop/team', { team: [{ id: 'pat.po', role: 'product_owner' }] })).status, 200);
    for (const path of paths) assert.equal((await p.call(lead, 'GET', path)).status, 404, path);
    assert.equal((await p.call(lead, 'GET', '/api/products')).text, '[]');
  } finally { p.close(); }
});

// ---- What the browser is told.

test('every answer carries the security headers, and only the portal\'s own scripts may run', async () => {
  for (const basePath of ['', '/fleet']) {
    const p = await rig(undefined, { basePath, publicUrl: '' });
    try {
      // Under a base path the sign-in address is under it too.
      const cookie = await sessionCookieFor(p.base + basePath, 'pat.po');
      await p.registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'pat.po', pm: 'pat.po' });
      let scripts = 0;
      for (const path of ['/healthz', '/auth/login', '/', '/settings', '/ui/setup/product', '/ui/products', '/ui/flow-client.js', '/api/products', '/api/none', '/ui/products/widget-shop/maps/initiative']) {
        const r = await p.call(cookie, 'GET', basePath + path);
        const csp = r.headers.get('content-security-policy') ?? '';
        assert.match(csp, /default-src 'none'/, path);
        assert.match(csp, /frame-ancestors 'self'/, path);
        const scriptSrc = /script-src ([^;]*)/.exec(csp)![1]!;
        assert.doesNotMatch(scriptSrc, /unsafe|\*/, path);
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
        assert.equal(r.headers.get('strict-transport-security'), null, 'not on plain HTTP');
        assert.doesNotMatch(r.text, /\son[a-z]+="/, `${path} has a script in an attribute, which would not run`);
        for (const script of inlineScripts(r.text)) {
          scripts += 1;
          const hash = createHash('sha256').update(script, 'utf8').digest('base64');
          assert.ok(scriptSrc.includes(`'sha256-${hash}'`), `the script on ${basePath}${path} may run`);
        }
      }
      assert.ok(scripts >= 2, `${scripts} inline scripts were checked`);
    } finally { p.close(); }
  }
});

test('over HTTPS the browser is told to stay on HTTPS', async () => {
  const p = await rig(undefined, { publicUrl: 'https://factory.example/fleet' });
  try {
    assert.match((await p.call('', 'GET', '/healthz')).headers.get('strict-transport-security') ?? '', /max-age=\d{7,}/);
  } finally { p.close(); }
});

test('a write from another site is refused before anything is read; one from the portal, or not from a browser, goes on', async () => {
  const p = await rig();
  try {
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    const write = (headers: Record<string, string>, path = '/api/small-work', method = 'POST') => p.call(cookie, method, path, { repo: 'o/r', title: 't' }, headers);
    for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'null', 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }] as Array<Record<string, string>>) {
      const r = await write(headers);
      assert.deepEqual([r.status, r.error], [403, 'cross_site_request'], JSON.stringify(headers));
    }
    for (const [path, method] of [['/auth/logout', 'POST'], ['/auth/login', 'POST'], ['/api/start-state/x', 'PUT'], ['/api/products', 'POST']] as const) {
      assert.equal((await write({ origin: 'https://evil.example' }, path, method)).status, 403, path);
    }
    assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 200, 'the refused sign-out signed nobody out');
    for (const headers of [{}, { origin: p.base }, { origin: p.base, 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'same-origin' }] as Array<Record<string, string>>) {
      assert.equal((await write(headers)).status, 201, JSON.stringify(headers));
    }
  } finally { p.close(); }
  const req = (headers: Record<string, string>) => ({ headers }) as never;
  assert.equal(sameOriginWrite(req({ origin: 'https://factory.example', host: 'internal:8080' }), 'https://factory.example'), true, 'behind the front door');
  assert.equal(sameOriginWrite(req({ origin: 'http://internal:8080', host: 'internal:8080' }), 'https://factory.example'), false);
});

test('with the development sign-in on, only this machine can reach the portal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-local-'));
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  const reach = (host: string, port: number) => new Promise<boolean>((resolve) => {
    const c = connect({ host, port, timeout: 2_000 });
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
    c.once('timeout', () => { c.destroy(); resolve(false); });
  });
  try {
    for (const typed of [true, false]) {
      const probe = createServer();
      const port = await new Promise<number>((r) => probe.listen(0, () => { const x = (probe.address() as AddressInfo).port; probe.close(() => r(x)); }));
      const env: NodeJS.ProcessEnv = { ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_DEV_TYPED_LOGIN: typed ? '1' : '' };
      for (const k of ['NODE_TEST_CONTEXT', 'PORTAL_FACTORY_URL', 'PORTAL_PUBLIC_URL']) delete env[k];
      const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { env, stdio: 'ignore' });
      try {
        let up = false;
        for (let i = 0; i < 200 && !up; i++) { up = await reach('127.0.0.1', port); if (!up) await new Promise((r) => setTimeout(r, 50)); }
        assert.ok(up, 'started');
        if (lan) assert.equal(await reach(lan, port), !typed, `reached from ${lan} with the development sign-in ${typed ? 'on' : 'off'}`);
      } finally { child.kill('SIGKILL'); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
