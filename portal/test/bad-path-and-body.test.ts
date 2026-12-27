// A malformed path or a body that is not JSON gets a 4xx, not a server error
// (docs/guided-setup.md, "A malformed path or a body that is not JSON gets a 4xx, not a server error").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { InMemoryKnownPeopleStore } from '../src/setup/known-people.ts';

async function fakeFactory(state: { actor: string }) {
  const codes = new Map<string, string>();
  const tokens = new Set<string>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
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
      codes.set(code, url.searchParams.get('code_challenge')!);
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const ch = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (ch !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return json(400, { error: 'invalid_grant' });
      n += 1;
      const tk = `tok-${n}`;
      tokens.add(tk);
      return json(200, { access_token: tk, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: state.actor, roles: [] }) : json(401, { error: 'unauthorized' });
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function rig(withFactory: boolean) {
  const port = await new Promise<number>((resolve) => {
    const p = createServer();
    p.listen(0, '127.0.0.1', () => { const x = (p.address() as AddressInfo).port; p.close(() => resolve(x)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const state = { actor: 'user:dale.sackrider' };
  const factory = withFactory ? await fakeFactory(state) : null;
  const app: Server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'user:dale.sackrider',
    devTypedLogin: !withFactory,
    isAdmin: () => true,
    knownPeople: new InMemoryKnownPeopleStore(),
    factorySignIn: factory ? new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) : null,
    ...(factory ? { factoryUrl: factory.url } : {}),
  } as Parameters<typeof createPortal>[0]);
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return {
    base,
    async signIn() {
      if (!factory) {
        const res = await fetch(base + '/auth/login', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ principal: 'user:dale.sackrider', returnTo: '/ui/products' }), redirect: 'manual',
        });
        return cookieOf(res, 'portal_session');
      }
      const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
      const login = cookieOf(start, 'portal_login');
      const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
      const cb = new URL(auth.headers.get('location')!);
      const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
      const session = cookieOf(back, 'portal_session');
      assert.ok(session, 'factory sign-in creates a portal session');
      return session;
    },
    close() { app.close(); factory?.server.close(); },
  };
}

// raw requests, so the client does not rewrite paths such as //

const raw = (base: string, method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const u = new URL(base);
    const q = httpRequest({ host: u.hostname, port: Number(u.port), method, path, headers }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    q.on('error', reject);
    if (body !== undefined) q.write(body);
    q.end();
  });

for (const withFactory of [true, false]) {
  const where = withFactory ? 'on a portal pointed at a factory' : 'with no factory configured';

  test(`${where}, a path the portal cannot parse gets the normal 404, not a server error`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const nope = await raw(r.base, 'GET', '/nope', { cookie: c });
      assert.equal(nope.status, 404);
      for (const p of ['//', '///', '/\\']) {
        const res = await raw(r.base, 'GET', p, { cookie: c });
        assert.equal(res.status, 404, `${p}: ${res.text}`);
        assert.deepEqual(JSON.parse(res.text), JSON.parse(nope.text));
      }
      // The portal still answers afterwards.
      assert.equal((await raw(r.base, 'GET', '/ui/products', { cookie: c })).status, 200);
    } finally { r.close(); }
  });

  test(`${where}, POST /api/products with a body that is not JSON is refused with 400`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const form = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/x-www-form-urlencoded' },
        'name=Form+Product&repos=acme%2Fweb&techLead=user%3Adale.sackrider&pm=user%3Adale.sackrider');
      assert.equal(form.status, 400, form.text);
      assert.deepEqual(JSON.parse(form.text), { error: 'invalid_json', errors: ['the request body must be JSON'] });
      const bad = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' }, '{bad');
      assert.equal(bad.status, 400, bad.text);
      assert.equal(JSON.parse(bad.text).error, 'invalid_json');
      const list = await raw(r.base, 'GET', '/api/products', { cookie: c });
      assert.deepEqual(JSON.parse(list.text), []);
    } finally { r.close(); }
  });

  test(`${where}, POST /portal-api/products with a form-encoded body is refused with 400`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const res = await raw(r.base, 'POST', '/portal-api/products', { cookie: c, 'content-type': 'application/x-www-form-urlencoded' }, 'kind=existing&name=x');
      assert.equal(res.status, 400, res.text);
      assert.equal(JSON.parse(res.text).error, 'invalid_json');
    } finally { r.close(); }
  });
}

test('a valid JSON body still registers, an empty body still gets the validation error, and the development sign-in form still reads form bodies', async () => {
  const r = await rig(false);
  try {
    const c = await r.signIn();
    assert.ok(c, 'development sign-in form creates a session');
    const ok = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' },
      JSON.stringify({ name: 'Json Product', repos: ['acme/web'], techLead: 'tl', pm: 'pm' }));
    assert.equal(ok.status, 201, ok.text);
    const empty = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' });
    assert.equal(empty.status, 400, empty.text);
    assert.notEqual(JSON.parse(empty.text).error, 'invalid_json');
  } finally { r.close(); }
});

test('review of #152: with no factory configured, a malformed JSON body on the development sign-in route is refused with 400, and form and valid JSON sign-in still work', async () => {
  const r = await rig(false);
  try {
    const bad = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, '{bad');
    assert.equal(bad.status, 400, bad.text);
    assert.deepEqual(JSON.parse(bad.text), { error: 'invalid_json', errors: ['the request body must be JSON'] });
    const form = await r.signIn();
    assert.ok(form, 'development sign-in form still creates a session');
    const js = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, JSON.stringify({ principal: 'user:dale.sackrider' }));
    assert.equal(js.status, 303, js.text);
    const list = await raw(r.base, 'GET', '/api/products', { cookie: form });
    assert.equal(list.status, 200, list.text);
  } finally { r.close(); }
});
