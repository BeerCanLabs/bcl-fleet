// A product's maps list shows only maps made for that product (docs/guided-setup.md, "List only a product's own
// maps"). The factory here is a local fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { listProductMaps } from '../src/maps/resolve.ts';
import { listCatalogMaps } from '../src/maps/catalog.ts';

const SAMPLE_IDS = [
  'epic-17-small-work', 'epic-18-grooming', 'epic-25-portal-setup', 'epic-40-engagement-loop',
  'epic-42-map-design-system', 'initiative-onboarding-planning',
];

async function fakeFactory() {
  const codes = new Map<string, { challenge: string }>();
  const tokens = new Set<string>();
  const runs = new Map<string, Record<string, unknown>>();
  let wakes = 0;
  const server = createServer(async (req, res) => {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: base + '/api', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/api/v1/auth/register' });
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
      const entry = codes.get(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const t = 'tok-' + Math.random().toString(36).slice(2);
      tokens.add(t);
      return json(200, { access_token: t, token_type: 'Bearer' });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.po', roles: [] }) : json(401, { error: 'unauthorized' });
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') {
      const runId = 'run-' + (++wakes);
      runs.set(runId, { runId, agentId: wake[1], state: 'WORKING' });
      return json(202, { runId, agentId: wake[1], state: 'STARTING' });
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, runs };
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolve) => {
    const p = createServer();
    p.listen(0, '127.0.0.1', () => { const n = (p.address() as AddressInfo).port; p.close(() => resolve(n)); });
  });
}

async function startPortal(factoryUrl: string | null) {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const app = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => false,
    factorySignIn: factoryUrl ? new FactorySignIn({ factoryUrl, publicUrl: base }) : null,
    ...(factoryUrl ? { factoryUrl } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(base + '/auth/factory/start?returnTo=%2Fui%2Fproducts', { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

async function typedSignIn(base: string, principal: string): Promise<string> {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/products' }),
    redirect: 'manual',
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function register(base: string, cookie: string, id: string, who: string) {
  const reg = await fetch(base + '/api/products', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: id, repos: ['example-org/' + id], techLead: who, pm: who, team: [{ id: who, role: 'product_owner' }] }),
  });
  assert.equal(reg.status, 201, 'product registered: ' + (await reg.text()));
}

const submitForm = (base: string, cookie: string, id: string, prd: string) =>
  fetch(base + '/ui/products/' + id + '/prd', {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prd }), redirect: 'manual',
  });

async function mapsList(base: string, cookie: string, id: string) {
  const res = await fetch(base + '/ui/products/' + id + '/maps', { headers: { cookie } });
  const html = await res.text();
  const ids = [...html.matchAll(new RegExp('/ui/products/' + id + '/maps/([a-z0-9-]+)"', 'g'))].map((m) => m[1]!);
  return { status: res.status, html, ids };
}

function assertNoSampleMaps(ids: string[], html: string) {
  for (const s of SAMPLE_IDS) assert.ok(!ids.includes(s), 'the maps list does not list the fleet sample onboarding map ' + s);
  assert.doesNotMatch(html, /Product onboarding and planning|Grooming: PRD to approved epics/);
}

const PRD = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8');
const ga = (f: string) => JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/' + f, import.meta.url), 'utf8'));
const epicExample = () => ga('epic-18-grooming.json');
const initiativeExample = () => ga('initiative-onboarding-planning.json');

function archieMaps() {
  const initiative = initiativeExample();
  initiative.initiative.title = 'Pantry List initiative';
  const epics = initiative.epics.map((card: { number: number }, i: number) => {
    const e = epicExample();
    e.epic.number = card.number;
    e.epic.title = 'Pantry List epic ' + (i + 1);
    return e;
  });
  for (const card of initiative.epics) card.epic_map = 'epic-' + card.number + '.json';
  return { initiative, epics, ids: ['initiative', ...initiative.epics.map((card: { number: number }) => 'epic-' + card.number)] };
}

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}

test('listProductMaps returns no maps for a product with no maps of its own, not the fleet sample onboarding maps', () => {
  assert.ok(listCatalogMaps().length > 0, 'the fleet sample onboarding maps exist');
  assert.deepEqual(listProductMaps('recipe-box'), []);
});

test('a newly registered product\'s maps list lists no maps and says none are published yet (development sign-in, local stand-in)', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    const list = await mapsList(p.base, cookie, 'recipe-box');
    assert.equal(list.status, 200);
    assert.deepEqual(list.ids, []);
    assertNoSampleMaps(list.ids, list.html);
    assert.match(list.html, /No maps are published yet\./);
  } finally {
    await closeAll(p.app);
  }
});

test('a product whose PRD the local stand-in mapped lists only its own maps, and another product lists none', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'pantry-list', 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    assert.equal((await submitForm(p.base, cookie, 'pantry-list', PRD)).status, 303);
    const list = await mapsList(p.base, cookie, 'pantry-list');
    assert.equal(list.status, 200);
    assert.ok(list.ids.length > 0, 'Pantry List has maps of its own');
    assert.ok(list.ids.every((id) => /^epic-\d+$/.test(id) || id === 'initiative'), 'only ids of maps made for the product: ' + list.ids.join(', '));
    assertNoSampleMaps(list.ids, list.html);
    assert.doesNotMatch(list.html, /No maps are published yet/);
    const other = await mapsList(p.base, cookie, 'recipe-box');
    assert.deepEqual(other.ids, []);
    assertNoSampleMaps(other.ids, other.html);
    assert.match(other.html, /No maps are published yet\./);
  } finally {
    await closeAll(p.app);
  }
});

test('a product whose PRD Archie mapped in the factory lists only its own initiative and epic maps; a newly registered product lists none (factory sign-in)', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie, 'pantry-list', 'user:pat.po');
    await register(p.base, cookie, 'recipe-box', 'user:pat.po');
    const fresh = await mapsList(p.base, cookie, 'recipe-box');
    assert.equal(fresh.status, 200);
    assert.deepEqual(fresh.ids, []);
    assertNoSampleMaps(fresh.ids, fresh.html);
    assert.match(fresh.html, /No maps are published yet\./);

    const submitted = await submitForm(p.base, cookie, 'pantry-list', PRD);
    assert.equal(submitted.status, 303);
    const sessionUrl = submitted.headers.get('location')!;
    const running = await mapsList(p.base, cookie, 'pantry-list');
    assert.deepEqual(running.ids, [], 'while Archie runs, no map is published for the product');
    assertNoSampleMaps(running.ids, running.html);
    assert.match(running.html, /No maps are published yet\./);

    const runId = [...ff.runs.keys()].at(-1)!;
    const { initiative, epics, ids } = archieMaps();
    ff.runs.set(runId, { runId, state: 'DONE', result: { reply: 'Here is the intent map.\n\n```json\n' + JSON.stringify({ intentMap: { initiative, epics } }) + '\n```\n' } });
    const done = await (await fetch(p.base + sessionUrl, { headers: { cookie } })).text();
    assert.match(done, /Archie finished in the factory/, 'Archie published the maps');

    const list = await mapsList(p.base, cookie, 'pantry-list');
    assert.equal(list.status, 200);
    assert.deepEqual([...list.ids].sort(), [...ids].sort());
    assertNoSampleMaps(list.ids, list.html);
    assert.match(list.html, /Pantry List initiative/);
    assert.doesNotMatch(list.html, /No maps are published yet/);
    const other = await mapsList(p.base, cookie, 'recipe-box');
    assert.deepEqual(other.ids, []);
    assert.match(other.html, /No maps are published yet\./);
  } finally {
    await closeAll(p.app, ff.server);
  }
});

test('unchanged: access to the maps list, and a sample map opened by its own address', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    assert.equal((await fetch(p.base + '/ui/products/recipe-box/maps', { redirect: 'manual' })).status, 401);
    const outsider = await typedSignIn(p.base, 'sam.outsider');
    assert.equal((await fetch(p.base + '/ui/products/recipe-box/maps', { headers: { cookie: outsider } })).status, 404);
    // Changed by "Open only a product's own maps by address": a sample map opened by its own address now answers 404.
    assert.equal((await fetch(p.base + '/ui/products/recipe-box/maps/epic-18-grooming', { headers: { cookie } })).status, 404);
  } finally {
    await closeAll(p.app);
  }
});
