// JSON null, a JSON array where an object is expected, or a body over the limit gets a 4xx, not a server error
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


const NOT_OBJECT = { error: 'body_not_object', errors: ['the request body must be a JSON object'] };
const TOO_LARGE = { error: 'body_too_large', errors: ['the request body is too large (limit 512 KB)'] };

for (const withFactory of [true, false]) {
  const where = withFactory ? 'on a portal pointed at a factory' : 'with no factory configured';

  test(`${where}, JSON null or a JSON array on the registration routes is refused with 400`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      for (const path of ['/api/products', '/portal-api/products']) {
        for (const b of ['null', ' null ', '[1,2]', '[]']) {
          const res = await raw(r.base, 'POST', path, { cookie: c, 'content-type': 'application/json' }, b);
          assert.equal(res.status, 400, `${path} ${b}: ${res.text}`);
          assert.deepEqual(JSON.parse(res.text), NOT_OBJECT);
        }
      }
      assert.deepEqual(JSON.parse((await raw(r.base, 'GET', '/api/products', { cookie: c })).text), []);
    } finally { r.close(); }
  });

  test(`${where}, JSON null or a JSON array on other routes that read a JSON object is refused with 400`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const J = { cookie: c, 'content-type': 'application/json' };
      const reg = await raw(r.base, 'POST', '/api/products', J,
        JSON.stringify({ name: 'Body Product', repos: ['acme/web'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }));
      assert.equal(reg.status, 201, reg.text);
      const pid = JSON.parse(reg.text).product.productId as string;
      const routes: [string, string][] = [
        ['POST', '/api/small-work'],
        ['PUT', '/api/start-state/x'],
        ['PUT', '/portal-api/fleet-settings'],
        ['PUT', '/api/admin/settings'],
        ['POST', '/portal-api/repo-check'],
        ['POST', `/portal-api/products/${pid}/prd`],
        ['POST', '/api/qa/gate'],
        ['POST', '/api/runs/start'],
        ['POST', '/api/runs/finish'],
        ['PUT', `/api/products/${pid}/team`],
        ['POST', `/api/products/${pid}/items`],
        ['POST', `/api/products/${pid}/grooming/propose`],
        ['PUT', `/api/products/${pid}/config`],
        ['POST', `/api/products/${pid}/review-rounds`],
        ['POST', `/api/products/${pid}/ready`],
      ];
      for (const [m, path] of routes) {
        for (const b of ['null', '[1]']) {
          const res = await raw(r.base, m, path, J, b);
          assert.equal(res.status, 400, `${m} ${path} ${b}: ${res.text}`);
          assert.deepEqual(JSON.parse(res.text), NOT_OBJECT, `${m} ${path} ${b}`);
        }
      }
      // The refused review round was not started: the next one is round 1.
      const round = await raw(r.base, 'POST', `/api/products/${pid}/review-rounds`, J, JSON.stringify({ bytes: 4000 }));
      assert.equal(round.status, 201, round.text);
      assert.equal(JSON.parse(round.text).round, 1);
    } finally { r.close(); }
  });

  test(`${where}, a body over the 512 KB limit is refused with 413 and the connection stays usable`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      for (const b of ['{"name":"' + 'x'.repeat(600_000) + '"}', '{' + 'x'.repeat(600_000)]) {
        const res = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' }, b);
        assert.equal(res.status, 413, res.text);
        assert.deepEqual(JSON.parse(res.text), TOO_LARGE);
      }
      const after = await raw(r.base, 'GET', '/nope', { cookie: c });
      assert.equal(after.status, 404, after.text);
      // A body just under the limit is still read as before.
      const under = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' }, '{"name":"' + 'x'.repeat(500_000) + '"}');
      assert.equal(under.status, 400, under.text);
      assert.notEqual(JSON.parse(under.text).error, 'body_too_large');
    } finally { r.close(); }
  });
}

test('with no factory configured, JSON null or a JSON array on the development sign-in route sent as JSON is refused with 400', async () => {
  const r = await rig(false);
  try {
    for (const b of ['null', '[1]']) {
      const res = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, b);
      assert.equal(res.status, 400, res.text);
      assert.deepEqual(JSON.parse(res.text), NOT_OBJECT);
    }
    const js = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, JSON.stringify({ principal: 'user:dale.sackrider' }));
    assert.equal(js.status, 303, js.text);
  } finally { r.close(); }
});

test('an empty body is still read as an empty object, and valid JSON bodies still work', async () => {
  const r = await rig(false);
  try {
    const c = await r.signIn();
    const empty = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(JSON.parse(empty.text).error, 'registration_invalid');
    const ok = await raw(r.base, 'POST', '/api/products', { cookie: c, 'content-type': 'application/json' },
      JSON.stringify({ name: 'Valid Product', repos: ['acme/web'], techLead: 'tl', pm: 'pm' }));
    assert.equal(ok.status, 201, ok.text);
    const settings = await raw(r.base, 'PUT', '/api/admin/settings', { cookie: c, 'content-type': 'application/json' }, JSON.stringify({ company_name: 'Acme' }));
    assert.equal(settings.status, 200, settings.text);
    const cfg = await raw(r.base, 'PUT', '/api/products/valid-product/config', { cookie: c, 'content-type': 'application/json' }, JSON.stringify({}));
    assert.ok(cfg.status < 500, cfg.text);
  } finally { r.close(); }
});
