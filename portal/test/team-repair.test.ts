// Repairing products registered before #137 (docs/portal-sign-in.md, "Repairing products registered before #137").
// On a portal pointed at a factory, a fleet admin lists and repairs products that hold typed team names.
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

async function withAdmins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PORTAL_FLEET_ADMINS;
  if (value === undefined) delete process.env.PORTAL_FLEET_ADMINS; else process.env.PORTAL_FLEET_ADMINS = value;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.PORTAL_FLEET_ADMINS; else process.env.PORTAL_FLEET_ADMINS = saved; }
}

const listRepairs = (base: string, cookie?: string) => fetch(base + '/api/admin/team-repairs', { headers: cookie ? { cookie } : {} });
const repair = (base: string, id: string, team: unknown, cookie?: string) => fetch(base + '/api/admin/products/' + id + '/team-repair', {
  method: 'PUT', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ team }),
});
const putTeam = (base: string, id: string, team: unknown, cookie: string) => fetch(base + '/api/products/' + id + '/team', {
  method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ team }),
});
const maps = (base: string, id: string, cookie: string) => fetch(base + '/ui/products/' + id + '/maps', { headers: { cookie } });

/** Signs in the fleet admin dale and the people pat.owner and lee.tech, and stores products as registered before #137. */
async function legacyRig() {
  const t = await rig(true);
  const dale = await t.signInFactory('user:dale.sackrider');
  const pat = await t.signInFactory('user:pat.owner');
  const lee = await t.signInFactory('user:lee.tech');
  await t.registry.register({ name: 'Legacy', repos: ['example-org/legacy'], techLead: 'tl.lee', pm: 'pat.po', owner: 'user:dale.sackrider' }, 5);
  await t.registry.register({ name: 'Legacy Two', repos: ['example-org/legacy-two'], techLead: 'user:dale.sackrider', pm: 'user:dale.sackrider', owner: 'user:dale.sackrider',
    team: [{ id: 'user:dale.sackrider', role: 'product_owner' }, { id: 'qa.sam', role: 'qa' }] }, 5);
  await t.registry.register({ name: 'Healthy', repos: ['example-org/healthy'], techLead: 'user:lee.tech', pm: 'user:pat.owner', owner: 'user:pat.owner' }, 5);
  return { ...t, dale, pat, lee };
}

const NEW_TEAM = [{ id: 'user:pat.owner', role: 'product_owner' }, { id: 'user:lee.tech', role: 'tech_lead' }];

test('before a repair, the recorded owner of a product registered before #137 gets 404 on its maps and 403 on a team change, even as a fleet admin', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      assert.equal((await maps(t.base, 'legacy', t.dale)).status, 404);
      assert.equal((await putTeam(t.base, 'legacy', NEW_TEAM, t.dale)).status, 403);
    } finally { t.close(); }
  });
});

test('a fleet admin lists the products that need repair, with the ids that are not known factory identities', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      const res = await listRepairs(t.base, t.dale);
      assert.equal(res.status, 200);
      const body = await res.json() as { products: { productId: string; unknownIds: string[]; owner: string | null }[] };
      assert.deepEqual(body.products.map((p) => p.productId), ['legacy', 'legacy-two']);
      assert.deepEqual(body.products[0]!.unknownIds, ['pat.po', 'tl.lee']);
      assert.deepEqual(body.products[1]!.unknownIds, ['qa.sam']);
      assert.equal(body.products[0]!.owner, 'user:dale.sackrider');
    } finally { t.close(); }
  });
});

test('only a fleet admin lists or repairs; nobody signed in gets 401', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      assert.equal((await listRepairs(t.base)).status, 401);
      assert.equal((await repair(t.base, 'legacy', NEW_TEAM)).status, 401);
      assert.equal((await listRepairs(t.base, t.pat)).status, 403);
      assert.equal((await repair(t.base, 'legacy', NEW_TEAM, t.pat)).status, 403);
      assert.deepEqual((await t.registry.get('legacy'))?.team.map((m) => m.id), ['pat.po', 'tl.lee']);
    } finally { t.close(); }
  });
});

test('a fleet admin repairs a product registered before #137: the team is the given team, pm and techLead follow it, and the team can open its maps and change the team', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      const res = await repair(t.base, 'legacy', NEW_TEAM, t.dale);
      assert.equal(res.status, 200, await res.clone().text());
      const out = await res.json() as { before: { team: { id: string }[]; pm: string; techLead: string }; repairedBy: string };
      assert.deepEqual(out.before.team.map((m) => m.id), ['pat.po', 'tl.lee']);
      assert.equal(out.before.pm, 'pat.po');
      assert.equal(out.repairedBy, 'user:dale.sackrider');
      const saved = (await t.registry.get('legacy'))!;
      assert.deepEqual(saved.team, NEW_TEAM);
      assert.equal(saved.pm, 'user:pat.owner');
      assert.equal(saved.techLead, 'user:lee.tech');
      assert.equal(saved.owner, 'user:dale.sackrider');
      assert.equal(saved.name, 'Legacy');
      assert.deepEqual(saved.repos, ['example-org/legacy']);
      assert.equal((await maps(t.base, 'legacy', t.pat)).status, 200);
      assert.equal((await maps(t.base, 'legacy', t.lee)).status, 200);
      assert.equal((await maps(t.base, 'legacy', t.dale)).status, 404, 'the fleet admin is not put on the team');
      const changed = await putTeam(t.base, 'legacy', [...NEW_TEAM, { id: 'user:dale.sackrider', role: 'viewer' }], t.pat);
      assert.equal(changed.status, 200, await changed.clone().text());
      const listed = await (await listRepairs(t.base, t.dale)).json() as { products: { productId: string }[] };
      assert.deepEqual(listed.products.map((p) => p.productId), ['legacy-two']);
    } finally { t.close(); }
  });
});

test('a repair refuses a team with an id that is not a known factory identity, an invalid team, and a team without a product owner, and changes nothing', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      const typed = await repair(t.base, 'legacy', [{ id: 'user:pat.owner', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }], t.dale);
      assert.equal(typed.status, 400);
      assert.equal(((await typed.json()) as { error: string }).error, 'team_not_factory_identity');
      const invalid = await repair(t.base, 'legacy', [{ id: 'user:pat.owner', role: '' }], t.dale);
      assert.equal(invalid.status, 400);
      assert.equal(((await invalid.json()) as { error: string }).error, 'registration_invalid');
      const noPo = await repair(t.base, 'legacy', [{ id: 'user:lee.tech', role: 'tech_lead' }], t.dale);
      assert.equal(noPo.status, 400);
      assert.equal(((await noPo.json()) as { error: string }).error, 'repair_no_product_owner');
      const saved = (await t.registry.get('legacy'))!;
      assert.deepEqual(saved.team.map((m) => m.id), ['pat.po', 'tl.lee']);
      assert.equal(saved.pm, 'pat.po');
    } finally { t.close(); }
  });
});

test('a product that needs no repair answers 409, and an unknown product answers 404', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      const res = await repair(t.base, 'healthy', [{ id: 'user:dale.sackrider', role: 'product_owner' }], t.dale);
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { error: string }).error, 'repair_not_needed');
      assert.deepEqual((await t.registry.get('healthy'))?.team.map((m) => m.id), ['user:pat.owner', 'user:lee.tech']);
      assert.equal((await repair(t.base, 'no-such', NEW_TEAM, t.dale)).status, 404);
    } finally { t.close(); }
  });
});

test('a repaired team with no tech lead keeps a known techLead and replaces a typed one with pm', async () => {
  await withAdmins('user:dale.sackrider', async () => {
    const t = await legacyRig();
    try {
      const res = await repair(t.base, 'legacy-two', [{ id: 'user:pat.owner', role: 'product_owner' }], t.dale);
      assert.equal(res.status, 200, await res.clone().text());
      const two = (await t.registry.get('legacy-two'))!;
      assert.equal(two.pm, 'user:pat.owner');
      assert.equal(two.techLead, 'user:dale.sackrider');
      await t.registry.register({ name: 'Legacy Three', repos: ['example-org/legacy-three'], techLead: 'tl.lee', pm: 'user:pat.owner', owner: 'user:pat.owner' }, 5);
      const three = await repair(t.base, 'legacy-three', [{ id: 'user:pat.owner', role: 'product_owner' }], t.dale);
      assert.equal(three.status, 200, await three.clone().text());
      assert.equal((await t.registry.get('legacy-three'))!.techLead, 'user:pat.owner');
    } finally { t.close(); }
  });
});

test('with no factory configured, the repair routes answer 404', async () => {
  const t = await rig(false);
  try {
    const pat = await t.signInTyped('pat.po');
    assert.equal((await listRepairs(t.base, pat)).status, 404);
    assert.equal((await repair(t.base, 'legacy', NEW_TEAM, pat)).status, 404);
  } finally { t.close(); }
});

test('a repair is kept in the file-backed registry across a reload', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { FileProductRegistry } = await import('../src/registry/product.ts');
  const dir = await mkdtemp(join(tmpdir(), 'team-repair-'));
  try {
    const reg = new FileProductRegistry(dir);
    await reg.register({ name: 'Legacy', repos: ['example-org/legacy'], techLead: 'tl.lee', pm: 'pat.po', owner: 'user:dale.sackrider' }, 5);
    await reg.repairTeam('legacy', { team: NEW_TEAM, pm: 'user:pat.owner', techLead: 'user:lee.tech' });
    const again = await new FileProductRegistry(dir).get('legacy');
    assert.deepEqual(again?.team, NEW_TEAM);
    assert.equal(again?.pm, 'user:pat.owner');
    assert.equal(again?.techLead, 'user:lee.tech');
    assert.equal(again?.owner, 'user:dale.sackrider');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
