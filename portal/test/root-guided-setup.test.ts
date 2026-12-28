// On a portal pointed at a factory, the old registration form at `/` gives way to guided setup
// (docs/guided-setup.md, "The old registration form at `/` gives way to guided setup"; GA gap 9).
// The factory is a local fake. All keys are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { InMemoryKnownPeopleStore } from '../src/setup/known-people.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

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

const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g)].map((m) => `${m[2]} -> ${m[1]}`);
const get = (base: string, path: string, cookie?: string) =>
  fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });

test('on a portal pointed at a factory, a signed-in person at / is sent to /ui/setup', async () => {
  const r = await rig(true);
  try {
    const c = await r.signIn();
    const res = await get(r.base, '/', c);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/ui/setup');
    const setup = await get(r.base, '/ui/setup', c);
    assert.equal(setup.status, 200);
    assert.doesNotMatch(await setup.text(), /<h1>Register a product<\/h1>/);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, a person not signed in at / gets the sign-in page that returns to /ui/setup', async () => {
  const r = await rig(true);
  try {
    const res = await get(r.base, '/');
    const setup = await get(r.base, '/ui/setup');
    assert.equal(res.status, setup.status);
    assert.equal(res.status, 401);
    const page = await res.text();
    assert.equal(page, await setup.text());
    assert.doesNotMatch(page, /name="techLead"/);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, the products list and quality settings link to guided setup, not the old form', async () => {
  const r = await rig(true);
  try {
    const c = await r.signIn();
    const products = links(await (await get(r.base, '/ui/products', c)).text());
    assert.ok(products.includes('Product portal -> /ui/setup'), products.join(', '));
    assert.ok(!products.some((l) => l.endsWith(' -> /')), products.join(', '));
    const settings = links(await (await get(r.base, '/settings', c)).text());
    assert.deepEqual(settings, ['Register a product -> /ui/setup']);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, POST /api/products is unchanged', async () => {
  const r = await rig(true);
  try {
    const c = await r.signIn();
    const post = (techLead: string) => fetch(r.base + '/api/products', {
      method: 'POST', headers: { cookie: c, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Api Product ' + techLead, repos: ['acme/web'], techLead, pm: 'user:dale.sackrider' }),
    });
    assert.equal((await post('pat.po')).status, 400);
    assert.equal((await post('user:dale.sackrider')).status, 201);
    const anon = await fetch(r.base + '/api/products', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Anon', repos: ['acme/web'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }),
    });
    assert.equal(anon.status, 401);
  } finally { r.close(); }
});

test('with no factory configured, / still serves a signed-in person the old registration form and its links', async () => {
  const r = await rig(false);
  try {
    assert.equal((await get(r.base, '/')).status, 401);
    assert.equal((await get(r.base, '/settings')).status, 401);
    const cookie = await sessionCookieFor(r.base, 'pat.po');
    const res = await get(r.base, '/', cookie);
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /<h1>Register a product<\/h1>/);
    for (const f of ['name', 'repos', 'techLead', 'pm']) assert.match(page, new RegExp(`<input name="${f}"`));
    assert.ok(links(page).includes('Register -> /'));
    assert.deepEqual(links(await (await get(r.base, '/settings', cookie)).text()), ['Register a product -> /']);
  } finally { r.close(); }
});
