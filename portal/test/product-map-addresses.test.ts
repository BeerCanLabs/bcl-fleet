// A product's map addresses serve only maps made for that product, and every product page links to its maps list
// (docs/guided-setup.md, "Open only a product's own maps by address, and link a product page to its maps list").
// The factory here is a local fake.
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

const SAMPLE_IDS = [
  'epic-17-small-work', 'epic-18-grooming', 'epic-25-portal-setup', 'epic-40-engagement-loop',
  'epic-42-map-design-system', 'initiative-onboarding-planning',
];
const mapsLink = (id: string) => 'href="/ui/products/' + id + '/maps"';

async function status(base: string, cookie: string, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'manual',
  });
  await res.text();
  return res.status;
}

async function productPage(base: string, cookie: string, id: string) {
  const res = await fetch(base + '/ui/products/' + id, { headers: { cookie } });
  return { status: res.status, html: await res.text() };
}

async function listedMapIds(base: string, cookie: string, id: string) {
  const html = await (await fetch(base + '/ui/products/' + id + '/maps', { headers: { cookie } })).text();
  return [...html.matchAll(new RegExp('/ui/products/' + id + '/maps/([a-z0-9-]+)"', 'g'))].map((m) => m[1]!);
}

/** Every address of a map under a product: the page, a revision page, and the map's API addresses. */
async function mapAddressStatuses(base: string, cookie: string, product: string, map: string) {
  const ui = '/ui/products/' + product + '/maps/' + map;
  const api = '/api/products/' + product + '/maps/' + map;
  return {
    page: await status(base, cookie, ui),
    revisionPage: await status(base, cookie, ui + '/revisions/1'),
    commentsRead: await status(base, cookie, api + '/comments'),
    commentAdd: await status(base, cookie, api + '/comments', 'POST', { target: { kind: 'demo', id: 'el-review' }, text: 'A comment.' }),
    revisionsRead: await status(base, cookie, api + '/revisions'),
    sendToArchie: await status(base, cookie, api + '/send-to-archie', 'POST', {}),
    approve: await status(base, cookie, api + '/approve', 'POST', { revision: 1 }),
    go: await status(base, cookie, api + '/go', 'POST', {}),
  };
}

const PRD = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8');
const ga = (f: string) => JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/' + f, import.meta.url), 'utf8'));

function archieMaps() {
  const initiative = ga('initiative-onboarding-planning.json');
  initiative.initiative.title = 'Pantry List initiative';
  const epics = initiative.epics.map((card: { number: number }, i: number) => {
    const e = ga('epic-18-grooming.json');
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

test('a fleet sample onboarding map opened by its own address under a product answers 404 on its page, revision page and API addresses (development sign-in, local stand-in)', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'pantry-list', 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    assert.equal((await submitForm(p.base, cookie, 'pantry-list', PRD)).status, 303);
    for (const product of ['recipe-box', 'pantry-list']) {
      for (const sample of SAMPLE_IDS) {
        assert.equal(await status(p.base, cookie, '/ui/products/' + product + '/maps/' + sample), 404,
          product + ': the sample map ' + sample + ' does not open by its own address');
      }
      const all = await mapAddressStatuses(p.base, cookie, product, 'epic-40-engagement-loop');
      for (const [what, code] of Object.entries(all)) {
        assert.equal(code, 404, product + ': ' + what + ' of a sample map answers 404, got ' + code);
      }
      assert.equal(await status(p.base, cookie, '/ui/products/' + product + '/maps/initiative-onboarding-planning/revisions/1'), 404);
    }
  } finally {
    await closeAll(p.app);
  }
});

test("a product's own maps still open by their addresses, and another product's maps answer 404 there", async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'pantry-list', 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    assert.equal((await submitForm(p.base, cookie, 'pantry-list', PRD)).status, 303);
    const own = await listedMapIds(p.base, cookie, 'pantry-list');
    assert.ok(own.length > 0, 'Pantry List has maps of its own');
    for (const map of own) {
      assert.equal(await status(p.base, cookie, '/ui/products/pantry-list/maps/' + map), 200, 'Pantry List opens its own map ' + map);
      assert.equal(await status(p.base, cookie, '/api/products/pantry-list/maps/' + map + '/comments'), 200, 'Pantry List reads comments on its own map ' + map);
      assert.equal(await status(p.base, cookie, '/ui/products/recipe-box/maps/' + map), 404, "Recipe Box does not serve Pantry List's map " + map);
      assert.equal(await status(p.base, cookie, '/api/products/recipe-box/maps/' + map + '/comments'), 404, "Recipe Box does not serve comments on Pantry List's map " + map);
    }
    const epic = own.find((m) => /^epic-\d+$/.test(m))!;
    assert.equal(await status(p.base, cookie, '/ui/products/pantry-list/maps/' + epic + '/revisions/1'), 200);
    assert.equal(await status(p.base, cookie, '/api/products/pantry-list/maps/' + epic + '/revisions'), 200);
  } finally {
    await closeAll(p.app);
  }
});

test('a product whose PRD Archie mapped in the factory opens only its own maps by address; sample maps answer 404 (factory sign-in)', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie, 'pantry-list', 'user:pat.po');
    await register(p.base, cookie, 'recipe-box', 'user:pat.po');
    const submitted = await submitForm(p.base, cookie, 'pantry-list', PRD);
    assert.equal(submitted.status, 303);
    const sessionUrl = submitted.headers.get('location')!;
    const runId = [...ff.runs.keys()].at(-1)!;
    const { initiative, epics, ids } = archieMaps();
    ff.runs.set(runId, { runId, state: 'DONE', result: { reply: 'Here is the intent map.\n\n```json\n' + JSON.stringify({ intentMap: { initiative, epics } }) + '\n```\n' } });
    const done = await (await fetch(p.base + sessionUrl, { headers: { cookie } })).text();
    assert.match(done, /Archie finished in the factory/, 'Archie published the maps');
    assert.deepEqual((await listedMapIds(p.base, cookie, 'pantry-list')).sort(), [...ids].sort());
    for (const map of ids) {
      assert.equal(await status(p.base, cookie, '/ui/products/pantry-list/maps/' + map), 200, 'Pantry List opens its own map ' + map);
      assert.equal(await status(p.base, cookie, '/ui/products/recipe-box/maps/' + map), 404, "Recipe Box does not serve Pantry List's map " + map);
    }
    for (const product of ['recipe-box', 'pantry-list']) {
      for (const sample of SAMPLE_IDS) {
        assert.equal(await status(p.base, cookie, '/ui/products/' + product + '/maps/' + sample), 404, product + ': sample map ' + sample);
      }
      assert.equal(await status(p.base, cookie, '/api/products/' + product + '/maps/epic-40-engagement-loop/comments'), 404);
    }
  } finally {
    await closeAll(p.app, ff.server);
  }
});

test("a newly registered product page links to that product's maps list, before and after its PRD is mapped", async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    await register(p.base, cookie, 'pantry-list', 'pat.po');
    for (const id of ['recipe-box', 'pantry-list']) {
      const page = await productPage(p.base, cookie, id);
      assert.equal(page.status, 200);
      assert.ok(page.html.includes(mapsLink(id)), 'the newly registered product page of ' + id + ' links to its maps list');
      assert.match(page.html, /maps list/i);
    }
    assert.equal((await submitForm(p.base, cookie, 'pantry-list', PRD)).status, 303);
    const after = await productPage(p.base, cookie, 'pantry-list');
    assert.ok(after.html.includes(mapsLink('pantry-list')), 'the product page still links to its maps list after its draft is published');
    const followed = await fetch(p.base + '/ui/products/recipe-box/maps', { headers: { cookie } });
    assert.equal(followed.status, 200, 'the link opens the maps list');
    assert.match(await followed.text(), /No maps are published yet\./);
  } finally {
    await closeAll(p.app);
  }
});

test('unchanged: access to a map address and to the product page', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'pat.po');
    await register(p.base, cookie, 'recipe-box', 'pat.po');
    assert.equal((await fetch(p.base + '/ui/products/recipe-box/maps/epic-18-grooming', { redirect: 'manual' })).status, 401);
    assert.equal((await fetch(p.base + '/ui/products/recipe-box', { redirect: 'manual' })).status, 401);
    const outsider = await typedSignIn(p.base, 'sam.outsider');
    assert.equal((await fetch(p.base + '/ui/products/recipe-box/maps/epic-18-grooming', { headers: { cookie: outsider } })).status, 404);
    const outPage = await productPage(p.base, outsider, 'recipe-box');
    assert.equal(outPage.status, 404);
    assert.ok(!outPage.html.includes(mapsLink('recipe-box')), 'a person not on the team does not see the product page');
  } finally {
    await closeAll(p.app);
  }
});
