// Team members through the products API (docs/portal-sign-in.md, "Team members through the products API").
// On a portal pointed at a factory, pm, techLead and team member ids are recorded only when they are a
// factory identity the portal knows, and POST /api/products needs a signed-in person.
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
import { setupChoices } from '../src/setup/guided.ts';
import { EMPTY_SETTINGS } from '../src/admin/schema.ts';

/** A stand-in for the factory. The next sign-in is for `state.actor`. */
async function fakeFactory(state: { actor: string }) {
  const codes = new Map<string, { challenge: string; actor: string }>();
  const tokens = new Map<string, string>();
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
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, actor: state.actor });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      const form = new URLSearchParams(raw);
      const entry = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const token = 'tok-' + Math.random().toString(36).slice(2);
      tokens.set(token, entry.actor);
      return json(200, { access_token: token, token_type: 'Bearer' });
    }
    if (url.pathname === '/api/v1/whoami') {
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: tokens.get(bearer), roles: [] });
    }
    if (url.pathname === '/api/v1/registry/agents') return json(200, { agents: [] });
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

interface Rig {
  base: string;
  registry: InMemoryProductRegistry;
  signInFactory: (actor: string) => Promise<string>;
  signInTyped: (principal: string) => Promise<string>;
  close: () => void;
}

async function rig(withFactory: boolean): Promise<Rig> {
  const registry = new InMemoryProductRegistry();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const state = { actor: 'user:dale.sackrider' };
  const factory = withFactory ? await fakeFactory(state) : null;
  const app: Server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !withFactory,
    knownPeople: new InMemoryKnownPeopleStore(),
    factorySignIn: factory ? new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }) : null,
    ...(factory ? { factoryUrl: factory.url } : {}),
  } as Parameters<typeof createPortal>[0]);
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return {
    base,
    registry,
    async signInFactory(actor: string) {
      state.actor = actor;
      const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fproducts`, { redirect: 'manual' });
      assert.equal(start.status, 302);
      const loginCookie = cookieOf(start, 'portal_login');
      const authz = await fetch(start.headers.get('location')!, { redirect: 'manual' });
      const back = new URL(authz.headers.get('location')!);
      const cb = await fetch(base + back.pathname + back.search, { headers: { cookie: loginCookie }, redirect: 'manual' });
      const session = cookieOf(cb, 'portal_session');
      assert.ok(session, 'factory sign-in creates a session');
      return session;
    },
    async signInTyped(principal: string) {
      const res = await fetch(base + '/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ principal, returnTo: '/ui/products' }), redirect: 'manual',
      });
      return cookieOf(res, 'portal_session');
    },
    close() { app.close(); factory?.server.close(); },
  };
}

const post = (base: string, path: string, body: unknown, cookie?: string) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const product = (name: string, pm: string, techLead: string, team?: { id: string; role: string }[]) => ({
  name, repos: [`example-org/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`], pm, techLead, ...(team ? { team } : {}),
});

test('on a portal pointed at a factory, POST /api/products needs a signed-in person', async () => {
  const r = await rig(true);
  try {
    const res = await post(r.base, '/api/products', product('Anon', 'user:dale.sackrider', 'user:dale.sackrider'));
    assert.equal(res.status, 401);
    assert.equal((await r.registry.list()).length, 0);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, POST /api/products refuses typed names and registers factory identities', async () => {
  const r = await rig(true);
  try {
    const dale = await r.signInFactory('user:dale.sackrider');
    const bad = await post(r.base, '/api/products', product('Widget Shop', 'pat.po', 'tl.lee'), dale);
    assert.equal(bad.status, 400);
    const body = await bad.json() as { error: string; errors: string[] };
    assert.equal(body.error, 'team_not_factory_identity');
    assert.match(body.errors[0]!, /"pat\.po", "tl\.lee"/);
    assert.match(body.errors[0]!, /factory identity/);
    assert.equal(await r.registry.get('widget-shop'), null);

    const teamBad = await post(r.base, '/api/products', product('Team Shop', 'user:dale.sackrider', 'user:dale.sackrider',
      [{ id: 'user:dale.sackrider', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }]), dale);
    assert.equal(teamBad.status, 400);
    assert.equal(await r.registry.get('team-shop'), null);

    const ok = await post(r.base, '/api/products', product('Pantry', 'user:dale.sackrider', 'user:dale.sackrider'), dale);
    assert.equal(ok.status, 201);
    const maps = await fetch(r.base + '/ui/products/pantry/maps', { headers: { cookie: dale } });
    assert.equal(maps.status, 200);
  } finally { r.close(); }
});

test('a person who signed in to the portal earlier is a known factory identity and can be named as the product manager', async () => {
  const r = await rig(true);
  try {
    const dale = await r.signInFactory('user:dale.sackrider');
    await r.signInFactory('user:pat.owner');
    const ok = await post(r.base, '/api/products', product('Owned', 'user:pat.owner', 'user:dale.sackrider'), dale);
    assert.equal(ok.status, 201);
    const saved = await r.registry.get('owned');
    assert.deepEqual(saved?.team.map((m) => m.id), ['user:pat.owner', 'user:dale.sackrider']);
  } finally { r.close(); }
});

test('on a portal pointed at a factory, POST /portal-api/products and PUT /api/products/:id/team refuse ids that are not known factory identities', async () => {
  const r = await rig(true);
  try {
    const dale = await r.signInFactory('user:dale.sackrider');
    const bad = await post(r.base, '/portal-api/products', { name: 'Chat Shop', productId: 'chat-shop', kind: 'existing', repos: ['example-org/chat-shop'], pm: 'pat.po', techLead: 'user:dale.sackrider' }, dale);
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, 'team_not_factory_identity');
    assert.equal(await r.registry.get('chat-shop'), null);

    const ok = await post(r.base, '/portal-api/products', { name: 'Chat Two', productId: 'chat-two', kind: 'existing', repos: ['example-org/chat-two'], techLead: 'user:dale.sackrider' }, dale);
    assert.equal(ok.status, 201, await ok.clone().text());

    const put = (team: unknown) => fetch(r.base + '/api/products/chat-two/team', {
      method: 'PUT', headers: { cookie: dale, 'content-type': 'application/json' }, body: JSON.stringify({ team }),
    });
    const refused = await put([{ id: 'user:dale.sackrider', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }]);
    assert.equal(refused.status, 400);
    assert.equal(((await refused.json()) as { error: string }).error, 'team_not_factory_identity');
    assert.deepEqual((await r.registry.get('chat-two'))?.team.map((m) => m.id), ['user:dale.sackrider']);

    const invalid = await put([{ id: 'user:dale.sackrider', role: '' }]);
    assert.equal(invalid.status, 400);
    assert.notEqual(((await invalid.json()) as { error: string }).error, 'team_not_factory_identity');
  } finally { r.close(); }
});

test('on a portal pointed at a factory, the old registration form at / gives way to guided setup', async () => {
  // docs/guided-setup.md, "The old registration form at `/` gives way to guided setup".
  const r = await rig(true);
  try {
    const dale = await r.signInFactory('user:dale.sackrider');
    const res = await fetch(r.base + '/', { headers: { cookie: dale }, redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/ui/setup');
    const anon = await fetch(r.base + '/', { redirect: 'manual' });
    assert.equal(anon.status, 401);
    const page = await anon.text();
    assert.match(page, /<h1>Sign in<\/h1>/);
    assert.doesNotMatch(page, /Register a product/);
  } finally { r.close(); }
});

test('with no factory configured, the products API still accepts typed names, from a signed-in person', async () => {
  const r = await rig(false);
  try {
    const anon = await post(r.base, '/api/products', product('Local Anon', 'pat.po', 'tl.lee'));
    assert.equal(anon.status, 401);
    const pat = await r.signInTyped('pat.po');
    assert.ok(pat);
    const typed = await post(r.base, '/api/products', product('Local Shop', 'pat.po', 'tl.lee'), pat);
    assert.equal(typed.status, 201);
    const put = await fetch(r.base + '/api/products/local-shop/team', {
      method: 'PUT', headers: { cookie: pat, 'content-type': 'application/json' },
      body: JSON.stringify({ team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'someone.else', role: 'tech_lead' }] }),
    });
    assert.equal(put.status, 200);
    const page = await (await fetch(r.base + '/', { headers: { cookie: pat } })).text();
    assert.match(page, /GitHub login or directory id/);
    assert.doesNotMatch(page, /identity-note/);
  } finally { r.close(); }
});

// Guided setup people picks after #137 (docs/guided-setup.md, P6).
test('on a portal pointed at a factory, guided setup offers only known factory identities, not typed names from earlier product teams', async () => {
  const t = await rig(true);
  try {
    const dale = await t.signInFactory('user:dale.sackrider');
    await t.signInFactory('user:pat.owner');
    // A product registered before #137, with typed names on its team.
    await t.registry.register({ name: 'Legacy', repos: ['example-org/legacy'], techLead: 'tl.lee', pm: 'pat.po', owner: 'user:dale.sackrider' }, 5);
    const ctx = await (await fetch(t.base + '/portal-api/guided-setup', { headers: { cookie: dale } })).json() as { choices: { people: string[]; peopleAreFactoryIdentities: boolean } };
    assert.deepEqual(ctx.choices.people, ['user:dale.sackrider', 'user:pat.owner']);
    assert.equal(ctx.choices.peopleAreFactoryIdentities, true);
    for (const p of ctx.choices.people) {
      const r = await fetch(t.base + '/portal-api/products', { method: 'POST', headers: { cookie: dale, 'content-type': 'application/json' }, body: JSON.stringify({ name: `pick ${p}`, productId: `pick-${p.replace(/[^a-z]/g, '')}`, kind: 'existing', repos: [`example-org/pick-${p.replace(/[^a-z]/g, '')}`], pm: p, techLead: 'user:dale.sackrider' }) });
      assert.equal(r.status, 201, `offered person ${p} can be saved`);
    }
    const refused = await fetch(t.base + '/portal-api/products', { method: 'POST', headers: { cookie: dale, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'typed pick', productId: 'typed-pick', kind: 'existing', repos: ['example-org/typed-pick'], pm: 'pat.po', techLead: 'user:dale.sackrider' }) });
    assert.equal(refused.status, 400);
  } finally { t.close(); }
});

test('with no factory configured, guided setup still offers people from earlier product teams', async () => {
  const t = await rig(false);
  try {
    const pat = await t.signInTyped('pat.po');
    await t.registry.register({ name: 'Legacy', repos: ['example-org/legacy'], techLead: 'tl.lee', pm: 'pat.po' }, 5);
    const ctx = await (await fetch(t.base + '/portal-api/guided-setup', { headers: { cookie: pat } })).json() as { choices: { people: string[]; peopleAreFactoryIdentities: boolean } };
    assert.deepEqual(ctx.choices.people, ['pat.po', 'tl.lee']);
    assert.equal(ctx.choices.peopleAreFactoryIdentities, false);
  } finally { t.close(); }
});

test('the setup chat wording follows the people list, and a resumed recap with a person no longer offered asks again', async () => {
  const { readFile } = await import('node:fs/promises');
  const js = await readFile(new URL('../src/ui/flow-client.js', import.meta.url), 'utf8');
  assert.match(js, /peopleAreFactoryIdentities\s*\n?\s*\? 'Pick from people who have signed in to the portal\.'/);
  assert.match(js, /function recap\(\) \{\s*\/\/ Never offer Save[^]*?if \(stalePeople\(\)\)/);
  assert.match(js, /if \(sub === 'pm' && staleTechLead\(\)\) sub = null;/);
  assert.deepEqual(setupChoices([{ pm: 'pat.po', techLead: 'tl.lee' }], EMPTY_SETTINGS, 'user:a', ['user:b'], true).people, ['user:a', 'user:b']);
  assert.deepEqual(setupChoices([{ pm: 'pat.po', techLead: 'tl.lee' }], EMPTY_SETTINGS, 'user:a', ['user:b']).people, ['pat.po', 'tl.lee', 'user:a', 'user:b']);
});
