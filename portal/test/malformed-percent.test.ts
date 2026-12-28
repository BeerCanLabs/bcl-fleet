// A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error
// (docs/guided-setup.md, "A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { InMemoryKnownPeopleStore } from '../src/setup/known-people.ts';
import { cookieValue } from '../src/session.ts';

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

async function rig(withFactory: boolean, modules: string[] = []) {
  const port = await new Promise<number>((resolve) => {
    const p = createServer();
    p.listen(0, '127.0.0.1', () => { const x = (p.address() as AddressInfo).port; p.close(() => resolve(x)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const state = { actor: 'user:dale.sackrider' };
  const factory = withFactory ? await fakeFactory(state) : null;
  const registry = new InMemoryProductRegistry();
  const app: Server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'user:dale.sackrider',
    devTypedLogin: !withFactory,
    isAdmin: () => true,
    knownPeople: new InMemoryKnownPeopleStore(),
    factorySignIn: factory ? new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) : null,
    fleetStateDir: mkdtempSync(join(tmpdir(), 'malformed-percent-')),
    modules,
    ...(factory ? { factoryUrl: factory.url } : {}),
  } as Parameters<typeof createPortal>[0]);
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return {
    base,
    registry,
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

const raw = (base: string, method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; text: string; location: string }>((resolve, reject) => {
    const u = new URL(base);
    const q = httpRequest({ host: u.hostname, port: Number(u.port), method, path, headers }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t, location: String(res.headers.location ?? '') }));
    });
    q.on('error', reject);
    if (body !== undefined) q.write(body);
    q.end();
  });

const JSON_H = { 'content-type': 'application/json' };
const BAD = ['%E0%A4%A', '%ZZ', '%', '%C3%28'];
const short = (t: string) => t.replace(/\s+/g, ' ').slice(0, 120);

async function register(base: string, cookie: string) {
  const path = '/portal-api/products';
  const r = await raw(base, 'POST', path, { cookie, ...JSON_H }, JSON.stringify({ kind: 'existing', name: 'Probe One', repos: ['acme/probe'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider' }));
  return r;
}

for (const withFactory of [true, false]) {
  const where = withFactory ? 'on a portal pointed at a factory' : 'with no factory configured';

  test(`${where}, a portal_session cookie that is not valid percent-encoding is treated as no session, not 500`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      for (const path of ['/api/fleet', '/ui/setup', '/portal-api/guided-setup', '/']) {
        const none = await raw(r.base, 'GET', path, {});
        for (const bad of BAD) {
          const got = await raw(r.base, 'GET', path, { cookie: `portal_session=${bad}` });
          assert.notEqual(got.status, 500, `${path} with portal_session=${bad}: ${short(got.text)}`);
          assert.equal(got.status, none.status, `${path} with portal_session=${bad} answers as with no session cookie`);
          assert.equal(got.location, none.location, `${path} with portal_session=${bad} redirects as with no session cookie`);
        }
      }
      const ok = await raw(r.base, 'GET', '/ui/setup', { cookie: c });
      assert.equal(ok.status, 200, 'a valid session cookie still opens guided setup');
    } finally { r.close(); }
  });

  test(`${where}, a malformed path segment on GET /api/repos/<owner>/<repo> gets 404 repo_not_registered, not 500`, async () => {
    const r = await rig(withFactory);
    try {
      const c = await r.signIn();
      for (const path of ['/api/repos/%E0%A4%A/x', '/api/repos/acme/%ZZ', '/api/repos/%/x', '/api/repos/acme/%C3%28']) {
        const got = await raw(r.base, 'GET', path, { cookie: c });
        assert.equal(got.status, 404, `${path}: ${short(got.text)}`);
        assert.equal(JSON.parse(got.text).error, 'repo_not_registered', path);
      }
    } finally { r.close(); }
  });
}

test('on a portal pointed at a factory, a malformed product id on the Thanos environment and team-repair routes gets 404 product_not_found, not 500', async () => {
  const r = await rig(true);
  try {
    const c = await r.signIn();
    for (const bad of BAD) {
      for (const m of ['GET', 'PUT']) {
        const got = await raw(r.base, m, `/portal-api/thanos-environments/${bad}`, { cookie: c, ...JSON_H }, m === 'PUT' ? '{}' : undefined);
        assert.equal(got.status, 404, `${m} thanos-environments/${bad}: ${short(got.text)}`);
        assert.equal(JSON.parse(got.text).error, 'product_not_found');
      }
      const tr = await raw(r.base, 'PUT', `/api/admin/products/${bad}/team-repair`, { cookie: c, ...JSON_H }, '{}');
      assert.equal(tr.status, 404, `team-repair ${bad}: ${short(tr.text)}`);
      assert.equal(JSON.parse(tr.text).error, 'product_not_found');
    }
    const unknown = await raw(r.base, 'PUT', '/api/admin/products/nope/team-repair', { cookie: c, ...JSON_H }, '{}');
    assert.equal(unknown.status, 404);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, a malformed portal_login cookie on the sign-in callback is treated as no login cookie, not 500', async () => {
  const r = await rig(true);
  try {
    const none = await raw(r.base, 'GET', '/auth/callback?code=abc&state=xyz', {});
    assert.notEqual(none.status, 500);
    for (const bad of BAD) {
      const got = await raw(r.base, 'GET', '/auth/callback?code=abc&state=xyz', { cookie: `portal_login=${bad}` });
      assert.notEqual(got.status, 500, `portal_login=${bad}: ${short(got.text)}`);
      assert.equal(got.status, none.status);
      assert.equal(got.location, none.location);
    }
    // A real sign-in still completes.
    const c = await r.signIn();
    assert.ok(c.startsWith('portal_session='));
  } finally { r.close(); }
});

test('with the cost module on, a malformed cost center or run id gets the route\'s usual answer, not 500', async () => {
  const r = await rig(true, ['cost']);
  try {
    const c = await r.signIn();
    const reg = await register(r.base, c);
    assert.equal(reg.status, 201, short(reg.text));
    for (const bad of BAD) {
      const cc = await raw(r.base, 'GET', `/api/cost-centers/${bad}/charges`, { cookie: c });
      assert.notEqual(cc.status, 500, `cost center ${bad}: ${short(cc.text)}`);
      const literal = await raw(r.base, 'GET', `/api/cost-centers/${encodeURIComponent(bad)}/charges`, { cookie: c });
      assert.equal(cc.status, literal.status);
      const ap = await raw(r.base, 'POST', `/api/products/probe-one/costs/${bad}/approve`, { cookie: c, ...JSON_H }, '{}');
      assert.notEqual(ap.status, 500, `run ${bad}: ${short(ap.text)}`);
    }
    const ok = await raw(r.base, 'GET', '/api/cost-centers/cc1/charges', { cookie: c });
    assert.equal(ok.status, 200, short(ok.text));
  } finally { r.close(); }
});

test('valid percent-encoding in a path segment is still decoded, and valid cookies still work', async () => {
  const r = await rig(true);
  try {
    const c = await r.signIn();
    const reg = await register(r.base, c);
    assert.equal(reg.status, 201, short(reg.text));
    // On a factory the repo is registered once it is shown to be the team's (repo-ownership.test.ts).
    await r.registry.claimProvenRepo('probe-one', 'acme/probe', { repo: 'acme/probe', provenBy: 'x', githubLogin: 'x', issue: 1, provenAt: '', codeSha256: '', issuedAt: '', expiresAt: '' });
    const repo = await raw(r.base, 'GET', '/api/repos/acme/probe', { cookie: c });
    assert.equal(repo.status, 200, short(repo.text));
    const enc = await raw(r.base, 'GET', '/api/repos/acme/pro%62e', { cookie: c });
    assert.equal(enc.status, 200, `pro%62e decodes to probe: ${short(enc.text)}`);
    const env = await raw(r.base, 'GET', '/portal-api/thanos-environments/probe%2Done', { cookie: c });
    assert.equal(env.status, 200, `probe%2Done decodes to probe-one: ${short(env.text)}`);
    const env2 = await raw(r.base, 'GET', '/portal-api/thanos-environments/probe-one', { cookie: c });
    assert.equal(env2.status, 200);
  } finally { r.close(); }
});

test('cookieValue returns null for a value that is not valid percent-encoding and decodes valid values', () => {
  const req = (cookie: string) => ({ headers: { cookie } }) as never;
  for (const bad of BAD) assert.equal(cookieValue(req(`a=1; portal_session=${bad}`), 'portal_session'), null, bad);
  assert.equal(cookieValue(req('portal_session=abc%2D1'), 'portal_session'), 'abc-1');
  assert.equal(cookieValue(req('portal_session=abc'), 'portal_session'), 'abc');
  assert.equal(cookieValue(req('other=x'), 'portal_session'), null);
});
