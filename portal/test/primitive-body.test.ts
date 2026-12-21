// A JSON string, number or boolean on a route that reads a JSON object gets a 4xx, not a server error
// (docs/guided-setup.md, "A JSON string, number or boolean on a route that reads a JSON object gets a 4xx, not a server error").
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
const PRIMITIVES = ['"str"', '""', '42', '0', '-1.5', '1e3', 'true', 'false'];

for (const withFactory of [true, false]) {
  const where = withFactory ? 'on a portal pointed at a factory' : 'with no factory configured';

  test(`${where}, a JSON string, number or boolean on PUT /api/products/<id>/config is refused with 400 body_not_object, not 500`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const J = { cookie: c, 'content-type': 'application/json' };
      const reg = await raw(r.base, 'POST', '/api/products', J,
        JSON.stringify({ name: 'Primitive Product', repos: ['acme/web'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }));
      assert.equal(reg.status, 201, reg.text);
      const pid = JSON.parse(reg.text).product.productId as string;
      for (const b of PRIMITIVES) {
        const res = await raw(r.base, 'PUT', `/api/products/${pid}/config`, J, b);
        assert.equal(res.status, 400, `config ${b}: ${res.text}`);
        assert.deepEqual(JSON.parse(res.text), NOT_OBJECT, `config ${b}`);
      }
      // The refused bodies saved nothing: {} and an empty body still save as before.
      const empty = await raw(r.base, 'PUT', `/api/products/${pid}/config`, J, '{}');
      assert.equal(empty.status, 200, empty.text);
      const none = await raw(r.base, 'PUT', `/api/products/${pid}/config`, J);
      assert.equal(none.status, 200, none.text);
    } finally { r.close(); }
  });

  test(`${where}, a JSON string, number or boolean on every other route that reads a JSON object is refused with 400 body_not_object`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const J = { cookie: c, 'content-type': 'application/json' };
      const reg = await raw(r.base, 'POST', '/api/products', J,
        JSON.stringify({ name: 'Primitive Routes', repos: ['acme/web'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }));
      assert.equal(reg.status, 201, reg.text);
      const pid = JSON.parse(reg.text).product.productId as string;
      const routes: [string, string][] = [
        ['POST', '/api/products'],
        ['POST', '/portal-api/products'],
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
        ['POST', `/api/products/${pid}/review-rounds`],
        ['POST', `/api/products/${pid}/ready`],
      ];
      for (const [m, path] of routes) {
        for (const b of PRIMITIVES) {
          const res = await raw(r.base, m, path, J, b);
          assert.equal(res.status, 400, `${m} ${path} ${b}: ${res.text}`);
          assert.deepEqual(JSON.parse(res.text), NOT_OBJECT, `${m} ${path} ${b}`);
        }
      }
      // The refused review rounds were not started: the next one, sent as {}, is round 1.
      const round = await raw(r.base, 'POST', `/api/products/${pid}/review-rounds`, J, '{}');
      assert.equal(round.status, 201, round.text);
      assert.equal(JSON.parse(round.text).round, 1);
      // JSON null and a JSON array still get the same 400.
      for (const b of ['null', '[1]']) {
        const res = await raw(r.base, 'PUT', `/api/products/${pid}/config`, J, b);
        assert.equal(res.status, 400, res.text);
        assert.deepEqual(JSON.parse(res.text), NOT_OBJECT);
      }
    } finally { r.close(); }
  });

  test(`${where}, an empty body, {}, valid JSON bodies and form bodies keep working as before`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      const J = { cookie: c, 'content-type': 'application/json' };
      const empty = await raw(r.base, 'POST', '/api/products', J);
      assert.equal(empty.status, 400, empty.text);
      assert.equal(JSON.parse(empty.text).error, 'registration_invalid');
      const braces = await raw(r.base, 'POST', '/api/products', J, '{}');
      assert.equal(braces.status, 400, braces.text);
      assert.equal(JSON.parse(braces.text).error, 'registration_invalid');
      const ok = await raw(r.base, 'POST', '/api/products', J,
        JSON.stringify({ name: 'Valid Primitive', repos: ['acme/web'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }));
      assert.equal(ok.status, 201, ok.text);
      const settings = await raw(r.base, 'PUT', '/api/admin/settings', J, JSON.stringify({ company_name: 'Acme' }));
      assert.equal(settings.status, 200, settings.text);
      const settingsEmpty = await raw(r.base, 'PUT', '/api/admin/settings', J, '{}');
      assert.equal(settingsEmpty.status, 200, settingsEmpty.text);
      const ready = await raw(r.base, 'POST', '/api/products/valid-primitive/ready', J, '{}');
      assert.ok(ready.status < 500, ready.text);
      assert.notEqual(JSON.parse(ready.text).error, 'body_not_object');
      // A PRD sent as a form is read as a form, even when its text is JSON.
      const form = await raw(r.base, 'POST', '/portal-api/products/valid-primitive/prd', { cookie: c, 'content-type': 'application/x-www-form-urlencoded' }, 'prd=hello+world');
      assert.ok(form.status !== 500 && JSON.parse(form.text).error !== 'body_not_object', form.status + ' ' + form.text);
      assert.notEqual(JSON.parse(form.text).error, 'body_not_object');
      const formNum = await raw(r.base, 'POST', '/portal-api/products/valid-primitive/prd', { cookie: c, 'content-type': 'application/x-www-form-urlencoded' }, '42');
      assert.notEqual(formNum.status, 500, formNum.text);
      assert.notEqual(JSON.parse(formNum.text).error, 'body_not_object');
    } finally { r.close(); }
  });
}

test('with no factory configured, a JSON string, number or boolean on the development sign-in route sent as JSON is refused with 400 body_not_object', async () => {
  const r = await rig(false);
  try {
    for (const b of PRIMITIVES) {
      const res = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, b);
      assert.equal(res.status, 400, `${b}: ${res.text}`);
      assert.deepEqual(JSON.parse(res.text), NOT_OBJECT, b);
    }
    const js = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/json' }, JSON.stringify({ principal: 'user:dale.sackrider' }));
    assert.equal(js.status, 303, js.text);
    const form = await raw(r.base, 'POST', '/auth/login', { 'content-type': 'application/x-www-form-urlencoded' }, 'principal=user%3Adale.sackrider&returnTo=%2F');
    assert.equal(form.status, 303, form.text);
  } finally { r.close(); }
});
