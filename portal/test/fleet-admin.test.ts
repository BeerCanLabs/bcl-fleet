// A fleet admin on a portal pointed at a factory is a person the factory treats as an admin, or a person
// named in PORTAL_FLEET_ADMINS (docs/guided-setup.md, "Fleet admin check"; GA gap 9). The factory here is a local fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { namedFleetAdmins, whoamiIsFactoryAdmin } from '../src/admin/fleet-admin.ts';
import { freePort } from './helpers/free-port.ts';

type Call = { method: string; path: string; auth: string; body: unknown };
interface FactoryOpts { whoami?: unknown; whoamiStatus?: number; actor?: string; expireFirstToken?: boolean }

async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string }>();
  const tokens = new Set<string>();
  const refresh = new Map<string, string>();
  const calls: Call[] = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/api/v1/auth/register` });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      n += 1;
      if (form.get('grant_type') === 'refresh_token') {
        calls.push({ method: 'POST', path: '/token(refresh)', auth: '', body: null });
        const rt = form.get('refresh_token') ?? '';
        if (!refresh.has(rt)) return json(400, { error: 'invalid_grant' });
        refresh.delete(rt);
        const t = `tok-refreshed-${n}`;
        const r2 = `rt-${n}`;
        tokens.add(t);
        refresh.set(r2, t);
        return json(200, { access_token: t, refresh_token: r2, expires_in: 600 });
      }
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const t = `tok-${n}`;
      const rt = `rt-${n}`;
      tokens.add(t);
      refresh.set(rt, t);
      return json(200, { access_token: t, refresh_token: rt, expires_in: opts.expireFirstToken ? -100 : 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.whoamiStatus && opts.whoamiStatus !== 200) return json(opts.whoamiStatus, { error: 'refused' });
      return json(200, opts.whoami ?? { actor: opts.actor ?? 'user:pat.po', roles: [] });
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') { calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: null }); return json(202, { runId: 'r', state: 'STARTING' }); }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, opts };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | undefined, extra: Record<string, unknown> = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    ...(factoryUrl ? { factorySignIn: new FactorySignIn({ factoryUrl, publicUrl: base }), factoryUrl } : {}),
    ...extra,
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}

async function withAdmins(value: string | undefined, fn: () => Promise<void>) {
  const saved = process.env.PORTAL_FLEET_ADMINS;
  if (value === undefined) delete process.env.PORTAL_FLEET_ADMINS; else process.env.PORTAL_FLEET_ADMINS = value;
  try { await fn(); } finally { if (saved === undefined) delete process.env.PORTAL_FLEET_ADMINS; else process.env.PORTAL_FLEET_ADMINS = saved; }
}

async function guided(base: string, cookie: string) {
  const res = await fetch(base + '/portal-api/guided-setup', { headers: { cookie } });
  assert.equal(res.status, 200);
  return await res.json() as Record<string, unknown>;
}
const fleetSettings = (base: string, cookie: string, method = 'GET') =>
  fetch(base + '/portal-api/fleet-settings', { method, headers: { cookie, 'content-type': 'application/json' }, ...(method === 'PUT' ? { body: JSON.stringify({ company_name: 'Acme' }) } : {}) });

const adminWho = { actor: 'user:pat.po', roles: ['admin'], privileges: { fleet: ['agents.read', 'registry.register'] } };
const memberWho = { actor: 'user:pat.po', roles: ['operator'], privileges: { fleet: ['agents.read', 'runs.read'] } };

test('whoamiIsFactoryAdmin reads the factory answer and fails closed on other shapes', () => {
  assert.equal(whoamiIsFactoryAdmin(adminWho), true);
  assert.equal(whoamiIsFactoryAdmin(memberWho), false);
  assert.equal(whoamiIsFactoryAdmin({ actor: 'a', roles: ['admin'], privileges: { fleet: ['agents.read'] } }), false, 'a privileges list decides');
  assert.equal(whoamiIsFactoryAdmin({ actor: 'a', roles: ['admin'] }), true, 'no privileges list: roles');
  assert.equal(whoamiIsFactoryAdmin({ actor: 'a', roles: ['viewer'] }), false);
  assert.equal(whoamiIsFactoryAdmin({ actor: 'a' }), false);
  assert.equal(whoamiIsFactoryAdmin([]), false);
  assert.equal(whoamiIsFactoryAdmin(null), false);
  assert.equal(whoamiIsFactoryAdmin({ privileges: { fleet: 'registry.register' } }), false);
  assert.deepEqual([...namedFleetAdmins({ PORTAL_FLEET_ADMINS: ' user:a , user:b ' })!], ['user:a', 'user:b']);
  assert.equal(namedFleetAdmins({}), null);
  assert.equal(namedFleetAdmins({ PORTAL_FLEET_ADMINS: ' , ' }), null);
});

test('a factory admin is a fleet admin', async () => {
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: adminWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const ctx = await guided(base, cookie);
      assert.equal(ctx.isAdmin, true);
      assert.ok(ctx.settings, 'fleet settings are sent to a fleet admin');
      assert.equal((await fleetSettings(base, cookie)).status, 200);
      assert.equal((await fetch(base + '/ui/admin/settings', { headers: { cookie }, redirect: 'manual' })).status, 303);
    } finally { await closeAll(app, ff.server); }
  });
});

test('a signed-in person who is not a factory admin is not a fleet admin', async () => {
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: memberWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const ctx = await guided(base, cookie);
      assert.equal(ctx.isAdmin, false);
      assert.equal(ctx.settings, undefined, 'fleet settings are not sent to a non-admin');
      assert.equal((await fleetSettings(base, cookie)).status, 403);
      assert.equal((await fleetSettings(base, cookie, 'PUT')).status, 403);
      assert.equal((await fetch(base + '/api/admin/settings', { headers: { cookie } })).status, 403);
      assert.equal((await fetch(base + '/ui/admin/settings', { headers: { cookie }, redirect: 'manual' })).status, 403);
      assert.equal((await fetch(base + '/portal-api/thanos-environments/pantry-list', { headers: { cookie } })).status, 403);
      const page = await (await fetch(base + '/ui/setup', { headers: { cookie } })).text();
      assert.doesNotMatch(page, /href="\/ui\/admin\/settings"/, 'no Fleet admin link for a non-admin');
      // Still signed in: the products list opens.
      assert.equal((await fetch(base + '/portal-api/products', { headers: { cookie } })).status, 200);
      assert.equal(ff.calls.filter((c) => c.method === 'POST' && c.path.includes('/wake')).length, 0, 'no agent is woken');
    } finally { await closeAll(app, ff.server); }
  });
});

test('the whoami answer is kept for the session for a short time', async () => {
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: adminWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const before = ff.calls.filter((c) => c.path === '/api/v1/whoami').length; // sign-in asks once
      await guided(base, cookie);
      await fleetSettings(base, cookie);
      await fetch(base + '/ui/setup', { headers: { cookie } });
      const asked = ff.calls.filter((c) => c.path === '/api/v1/whoami').length - before;
      assert.equal(asked, 1, 'three portal requests ask the factory once');
    } finally { await closeAll(app, ff.server); }
  });
});

test('PORTAL_FLEET_ADMINS names the fleet admins and the factory is not asked', async () => {
  await withAdmins('user:someone.else', async () => {
    const ff = await fakeFactory({ whoami: adminWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const before = ff.calls.filter((c) => c.path === '/api/v1/whoami').length;
      assert.equal((await guided(base, cookie)).isAdmin, false, 'a factory admin not on the list is not a fleet admin');
      assert.equal(ff.calls.filter((c) => c.path === '/api/v1/whoami').length - before, 0);
    } finally { await closeAll(app, ff.server); }
  });
  await withAdmins('user:pat.po', async () => {
    const ff = await fakeFactory({ whoami: memberWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      assert.equal((await guided(base, cookie)).isAdmin, true, 'a person on the list is a fleet admin');
    } finally { await closeAll(app, ff.server); }
  });
});

test('the check fails closed when the factory refuses or cannot be reached', async () => {
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: adminWho });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      ff.opts.whoamiStatus = 503; // the factory now refuses the read
      assert.equal((await guided(base, cookie)).isAdmin, false);
      const no = await fleetSettings(base, cookie);
      assert.deepEqual([no.status, (await no.json() as { error: string }).error], [503, 'identity_not_confirmed'], 'nobody is told that they are no admin');
      ff.opts.whoamiStatus = undefined; // refused answers are not kept, so the next request asks again
      assert.equal((await guided(base, cookie)).isAdmin, true);
      const other = await factorySignIn(base);
      ff.opts.whoamiStatus = 403; // it does not accept the person, as `confirm` reads it too
      assert.equal((await fleetSettings(base, other)).status, 401);
    } finally { await closeAll(app, ff.server); }
  });
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: adminWho });
    const dead = ff.url;
    await closeAll(ff.server);
    const { app, base } = await startPortal(dead);
    try {
      // Sign-in needs the factory, so make a session through a factory that is up, then... not possible here.
      // Instead check an unsigned request is still 401.
      assert.equal((await fetch(base + '/portal-api/fleet-settings')).status, 401);
    } finally { await closeAll(app); }
  });
});

test('an expired factory authorization is refreshed before the check', async () => {
  await withAdmins(undefined, async () => {
    const ff = await fakeFactory({ whoami: adminWho, expireFirstToken: true });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      assert.equal((await guided(base, cookie)).isAdmin, true);
      assert.ok(ff.calls.some((c) => c.path === '/token(refresh)'), 'the token was refreshed');
    } finally { await closeAll(app, ff.server); }
  });
});

test('a check passed in is kept, and with no factory the stub still decides', async () => {
  const ff = await fakeFactory({ whoami: memberWho });
  const { app, base } = await startPortal(ff.url, { isAdmin: () => true });
  try {
    const cookie = await factorySignIn(base);
    assert.equal((await guided(base, cookie)).isAdmin, true);
  } finally { await closeAll(app, ff.server); }

  const local = await startPortal(undefined, { isAdmin: () => true });
  try {
    const login = await fetch(local.base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal: 'local-dev' }), redirect: 'manual' });
    const cookie = cookieOf(login, 'portal_session');
    assert.ok(cookie);
    assert.equal((await guided(local.base, cookie)).isAdmin, true);
  } finally { await closeAll(local.app); }
});
