// Real sign-in (#104, docs/portal-sign-in.md): a portal session is created only for a person the factory verified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn, devTypedLoginFromEnv, factorySignInFromEnv } from '../src/factory-signin.ts';

type FactoryOpts = { actor?: string; whoamiStatus?: number; signedIn?: boolean };

/** A stand-in for the factory authorization server and API. */
async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const resources: string[] = [];
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/api/v1/auth/register` });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      resources.push(url.searchParams.get('resource') ?? '');
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      if (url.searchParams.get('code_challenge_method') !== 'S256') return json(400, { error: 'invalid_request' });
      if (opts.signedIn === false) {
        back.searchParams.set('error', 'access_denied');
      } else {
        const code = 'code-' + Math.random().toString(36).slice(2);
        codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      const form = new URLSearchParams(raw);
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge || entry.redirect !== form.get('redirect_uri') || form.get('resource') !== `${base}/api`) {
        return json(400, { error: 'invalid_grant' });
      }
      const token = 'tok-' + Math.random().toString(36).slice(2);
      tokens.add(token);
      return json(200, { access_token: token, token_type: 'Bearer' });
    }
    if (url.pathname === '/api/v1/whoami') {
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.whoamiStatus && opts.whoamiStatus !== 200) return json(opts.whoamiStatus, { error: 'unavailable' });
      return json(200, { actor: opts.actor ?? 'user:dale.sackrider', roles: [] });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, resources };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function portal(extra: Record<string, unknown>): Server {
  return createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: false,
    ...extra,
  } as Parameters<typeof createPortal>[0]);
}

async function startPortal(extra: Record<string, unknown>): Promise<{ app: Server; base: string; port: number }> {
  const port = await freePort();
  const app = portal(extra);
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base: `http://127.0.0.1:${port}`, port };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

/** Portal -> factory -> back to the portal callback URL, as a browser would. */
async function factoryRoundTrip(base: string, returnTo = '/ui/products') {
  const start = await fetch(`${base}/auth/factory/start?returnTo=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const loginCookie = cookieOf(start, 'portal_login');
  assert.ok(loginCookie, 'start binds the sign-in to this browser');
  const authz = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  assert.equal(authz.status, 302);
  return { back: new URL(authz.headers.get('location')!), loginCookie };
}

const postTyped = (base: string, ctype: string, body: string) =>
  fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': ctype }, body, redirect: 'manual' });

test('typed name alone creates no session when the development stub is off', async () => {
  const { app, base } = await startPortal({});
  try {
    for (const [ctype, body] of [
      ['application/x-www-form-urlencoded', 'principal=dale.sackrider&returnTo=/ui/setup'],
      ['application/json', JSON.stringify({ principal: 'dale.sackrider' })],
    ]) {
      const res = await postTyped(base, ctype!, body!);
      assert.equal(res.status, 404);
      assert.equal(cookieOf(res, 'portal_session'), '');
    }
    const page = await (await fetch(base + '/auth/login')).text();
    assert.doesNotMatch(page, /name="principal"/);
    assert.match(page, /Sign-in is not configured/);
    assert.equal((await fetch(base + '/ui/setup')).status, 401);
  } finally {
    app.close();
  }
});

test('development stub is off by default and cannot be turned on when a factory is configured', () => {
  assert.equal(devTypedLoginFromEnv({}), false);
  assert.equal(devTypedLoginFromEnv({ PORTAL_DEV_TYPED_LOGIN: 'true' }), false);
  assert.equal(devTypedLoginFromEnv({ PORTAL_DEV_TYPED_LOGIN: '1' }), true);
  assert.equal(devTypedLoginFromEnv({ PORTAL_DEV_TYPED_LOGIN: '1', PORTAL_FACTORY_URL: 'https://factory.example' }), false);
  assert.equal(factorySignInFromEnv({ PORTAL_FACTORY_URL: 'https://factory.example' }), null);
  assert.equal(factorySignInFromEnv({ PORTAL_PUBLIC_URL: 'https://portal.example' }), null);
  assert.ok(factorySignInFromEnv({ PORTAL_FACTORY_URL: 'https://factory.example', PORTAL_PUBLIC_URL: 'https://portal.example' }));
});

test('the running portal process refuses a typed name, even with the development flag, when a factory is configured', async () => {
  const factory = await fakeFactory();
  const dataDir = await mkdtemp(join(tmpdir(), 'portal-signin-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], {
    cwd: dataDir,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: '',
      PORTAL_PORT: String(port),
      PORTAL_DATA_DIR: dataDir,
      PORTAL_FACTORY_URL: factory.url,
      PORTAL_PUBLIC_URL: base,
      PORTAL_DEV_TYPED_LOGIN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { await fetch(base + '/auth/login'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(up, 'portal started');
    const res = await postTyped(base, 'application/x-www-form-urlencoded', 'principal=dale.sackrider');
    assert.equal(res.status, 404);
    assert.equal(cookieOf(res, 'portal_session'), '');
    const page = await (await fetch(base + '/auth/login')).text();
    assert.match(page, /Sign in with the Agent Factory/);
    assert.doesNotMatch(page, /name="principal"/);

    const { back, loginCookie } = await factoryRoundTrip(base);
    const cb = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(cb.status, 303);
    const session = cookieOf(cb, 'portal_session');
    assert.ok(session);
    const products = await (await fetch(base + '/ui/products', { headers: { cookie: session } })).text();
    assert.match(products, /user:dale\.sackrider/);
    assert.match(products, /action="\/auth\/logout"/);
  } finally {
    child.kill();
    factory.server.close();
  }
});

test('factory sign-in creates a session for the verified actor, records it, and sign out ends it', async () => {
  const factory = await fakeFactory({ actor: 'user:pat.owner' });
  const registry = new InMemoryProductRegistry();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = portal({ registry, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  try {
    const page = await (await fetch(base + '/auth/login?returnTo=/ui/products')).text();
    assert.match(page, /Sign in with the Agent Factory/);
    assert.doesNotMatch(page, /name="principal"/);

    const { back, loginCookie } = await factoryRoundTrip(base);
    assert.deepEqual(factory.resources, [`${factory.url}/api`]);
    const cb = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get('location'), '/ui/products');
    const session = cookieOf(cb, 'portal_session');
    assert.ok(session);

    const products = await fetch(base + '/ui/products', { headers: { cookie: session } });
    assert.equal(products.status, 200);
    const body = await products.text();
    assert.match(body, /user:pat\.owner/);
    assert.match(body, /Sign out/);

    const reg = await fetch(base + '/portal-api/products', {
      method: 'POST', headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sign-in test', repos: ['acme/signin-test'], techLead: 'user:pat.owner', pm: 'user:pat.owner' }),
    });
    assert.ok(reg.status === 200 || reg.status === 201, `register status ${reg.status} ${await reg.text()}`);
    assert.equal((await registry.list())[0]?.owner, 'user:pat.owner');

    const replay = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(replay.headers.get('location'), '/auth/login?error=signin_failed');
    assert.equal(cookieOf(replay, 'portal_session'), '');

    const out = await fetch(base + '/auth/logout', { method: 'POST', headers: { cookie: session }, redirect: 'manual' });
    assert.equal(out.status, 303);
    assert.equal((await fetch(base + '/ui/products', { headers: { cookie: session } })).status, 401);
  } finally {
    app.close();
    factory.server.close();
  }
});

test('a callback from another browser, a refused sign-in, or an unconfirmed person creates no session', async () => {
  const cases: Array<{ opts: FactoryOpts; otherBrowser: boolean }> = [
    { opts: {}, otherBrowser: true },
    { opts: { signedIn: false }, otherBrowser: false },
    { opts: { whoamiStatus: 503 }, otherBrowser: false },
  ];
  for (const c of cases) {
    const factory = await fakeFactory(c.opts);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const app = portal({ factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) });
    await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
    try {
      const { back, loginCookie } = await factoryRoundTrip(base);
      const cb = await fetch(base + back.pathname + back.search, {
        headers: { cookie: c.otherBrowser ? 'portal_login=someone-else' : loginCookie }, redirect: 'manual',
      });
      assert.equal(cb.status, 303);
      assert.equal(cb.headers.get('location'), '/auth/login?error=signin_failed');
      assert.equal(cookieOf(cb, 'portal_session'), '');

      const forged = await fetch(base + '/auth/callback?code=made-up&state=made-up', { headers: { cookie: loginCookie }, redirect: 'manual' });
      assert.equal(cookieOf(forged, 'portal_session'), '');
    } finally {
      app.close();
      factory.server.close();
    }
  }
});

test('after sign-in the portal only returns to its own pages, never to another site', async () => {
  const factory = await fakeFactory();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = portal({ factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  try {
    for (const rt of ['/\\evil.example', '/\\\\evil.example', '/\t/evil.example', '/\n/evil.example', '//evil.example', '/\\/evil.example']) {
      const { back, loginCookie } = await factoryRoundTrip(base, rt);
      const cb = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
      assert.equal(cb.status, 303);
      assert.equal(cb.headers.get('location'), '/ui/setup', `returnTo ${JSON.stringify(rt)} must stay on the portal`);
    }
    const { back, loginCookie } = await factoryRoundTrip(base, '/ui/products?tab=team');
    const cb = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(cb.headers.get('location'), '/ui/products?tab=team');
  } finally {
    app.close();
    factory.server.close();
  }
});

test('a callback from another browser cannot cancel the sign-in the real browser started', async () => {
  const factory = await fakeFactory();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = portal({ factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  try {
    const { back, loginCookie } = await factoryRoundTrip(base);
    const other = await fetch(base + back.pathname + back.search, { headers: { cookie: 'portal_login=someone-else' }, redirect: 'manual' });
    assert.equal(other.headers.get('location'), '/auth/login?error=signin_failed');
    assert.equal(cookieOf(other, 'portal_session'), '');
    const none = await fetch(base + back.pathname + back.search, { redirect: 'manual' });
    assert.equal(cookieOf(none, 'portal_session'), '');
    const own = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(own.headers.get('location'), '/ui/products');
    assert.ok(cookieOf(own, 'portal_session'));
    const replay = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
    assert.equal(replay.headers.get('location'), '/auth/login?error=signin_failed');
  } finally {
    app.close();
    factory.server.close();
  }
});
