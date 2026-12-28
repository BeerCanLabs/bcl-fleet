// The portal finds the Flo and Archie the fleet install registered on the factory agent list, when the
// installed company slug is not the factory host's first label (docs/flow-handoff.md, docs/archie-intent-map.md,
// "Find the installed agent"; GA gaps 11 and 12). The factory here is a local fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { saveWithProvenRepo } from './helpers/proven-repo.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { agentIdIsExplicit, pickInstalledAgent } from '../src/setup/installed-agent.ts';
import { freePort } from './helpers/free-port.ts';
import '../../fleet/test/no-lookup.ts';

type Call = { method: string; path: string; auth: string; body: unknown };
interface FactoryOpts { agents?: unknown; listStatus?: number; expireFirstToken?: boolean }

async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const refresh = new Map<string, string>();
  const calls: Call[] = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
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
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      n += 1;
      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token') ?? '';
        if (!refresh.has(rt)) return json(400, { error: 'invalid_grant' });
        refresh.delete(rt);
        const t = `tok-refreshed-${n}`;
        const r2 = `rt-${n}`;
        tokens.add(t);
        refresh.set(r2, t);
        return json(200, { access_token: t, refresh_token: r2, expires_in: 600 });
      }
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const t = `tok-${n}`;
      const rt = `rt-${n}`;
      tokens.add(t);
      refresh.set(rt, t);
      return json(200, { access_token: t, refresh_token: rt, expires_in: opts.expireFirstToken ? -100 : 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.po', roles: [] }) : json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.listStatus && opts.listStatus !== 200) return json(opts.listStatus, { error: 'refused' });
      return json(200, opts.agents ?? { error: 'not_found' });
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const id = decodeURIComponent(wake[1]!);
      const known = Array.isArray(opts.agents) ? opts.agents.map((a) => (a as { id: string }).id) : [];
      if (!known.includes(id)) return json(404, { error: 'not_found' });
      return json(202, { runId: `run-${calls.length}`, agentId: id, state: 'STARTING' });
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') return json(200, { runId: get[1], state: 'WORKING' });
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const registry = new InMemoryProductRegistry();
  const app = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    drafts: draftsWithOwnMaps('widget-shop'),
    actor: () => 'unused',
    devTypedLogin: false,
    isAdmin: () => true,
    factorySignIn: new FactorySignIn({ factoryUrl, publicUrl: base }),
    factoryUrl,
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base, registry };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fproducts`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

const team = [{ id: 'user:pat.po', role: 'product_owner' }];
const MAP = 'epic-40';

async function saveProduct(base: string, cookie: string, registry: InMemoryProductRegistry) {
  return saveWithProvenRepo(base, cookie, registry, { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po', team });
}

async function goToFlow(base: string, cookie: string, registry: InMemoryProductRegistry) {
  await saveProduct(base, cookie, registry);
  const approve = await fetch(base + `/api/products/widget-shop/maps/${MAP}/approve`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }),
  });
  assert.equal(approve.status, 201, await approve.clone().text());
  const go = await fetch(base + `/api/products/widget-shop/maps/${MAP}/go`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' } });
  return await go.json() as { flow?: { state: string; failure?: string } };
}

async function submitPrd(base: string, cookie: string, registry: InMemoryProductRegistry) {
  await saveWithProvenRepo(base, cookie, registry, { name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po', team });
  await fetch(base + '/ui/products/pantry-list/prd', {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prd: '# Pantry List\n\nA database-backed website that lists what is in the pantry.' }), redirect: 'manual',
  });
}

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}

const fleet = (company: string) => ['flow', 'archie', 'cody', 'rev-bcl', 'tessa', 'thanos'].map((r) => ({ id: `${company}-${r}`, state: 'SLEEPING' }));
const wakes = (calls: Call[]) => calls.filter((c) => c.method === 'POST').map((c) => decodeURIComponent(c.path.split('/')[4]!));
const lists = (calls: Call[]) => calls.filter((c) => c.path === '/api/v1/registry/agents');

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ['PORTAL_FLOW_AGENT_ID', 'PORTAL_ARCHIE_AGENT_ID', 'PORTAL_FLEET_COMPANY']) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// The fake factory host is 127.0.0.1, so the host guess is 127-flow and 127-archie.

test('pickInstalledAgent follows the documented order', () => {
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', { status: 200, body: fleet('acme') }), { kind: 'id', id: 'acme-flow', how: 'only-one' });
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', { status: 200, body: { items: [...fleet('acme'), { id: '127-flow' }] } }), { kind: 'id', id: '127-flow', how: 'guess-listed' });
  assert.deepEqual(pickInstalledAgent('archie', '127-archie', { status: 200, body: { agents: [...fleet('acme'), ...fleet('beta')] } }), { kind: 'ambiguous', candidates: ['acme-archie', 'beta-archie'] });
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', { status: 200, body: { nope: true } }), { kind: 'id', id: '127-flow', how: 'fallback' });
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', { status: 403, body: fleet('acme') }), { kind: 'id', id: '127-flow', how: 'fallback' });
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', null), { kind: 'id', id: '127-flow', how: 'fallback' });
  assert.deepEqual(pickInstalledAgent('flow', '127-flow', { status: 200, body: [{ id: 'flow' }, { id: 'acme-cody' }] }), { kind: 'id', id: '127-flow', how: 'fallback' });
  assert.equal(agentIdIsExplicit({}, 'flow'), false);
  assert.equal(agentIdIsExplicit({ PORTAL_FLEET_COMPANY: 'acme' }, 'archie'), true);
  assert.equal(agentIdIsExplicit({ PORTAL_ARCHIE_AGENT_ID: 'x-archie' }, 'flow'), false);
  assert.equal(agentIdIsExplicit({ PORTAL_FLOW_AGENT_ID: 'x-flow' }, 'flow'), true);
});

test('Save and the owner go wake the installed Flo when the company slug is not the host label', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: fleet('acme') });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const out = await goToFlow(base, cookie, registry);
      assert.deepEqual(wakes(ff.calls), ['acme-flow', 'acme-flow']);
      assert.notEqual(out.flow?.state, 'failed', out.flow?.failure);
      // Save and the go each find Flo; the go also finds Cody, to let Cody work in the product's repos
      // (docs/it/install-path.md, "Cody's workspace"), and Tessa and Thanos, whose CI jobs it allows (docs/agent-ci-jobs.md).
      assert.equal(lists(ff.calls).length, 4);
      assert.ok(lists(ff.calls).every((c) => c.auth.startsWith('tok-')), "the list is read with the signed-in person's token");
    } finally { await closeAll(app, ff.server); }
  });
});

test('a PRD wakes the installed Archie when the company slug is not the host label', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: fleet('acme') });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await submitPrd(base, cookie, registry);
      assert.ok(wakes(ff.calls).includes('acme-archie'), 'woke ' + wakes(ff.calls).join(', '));
      const page = await (await fetch(base + '/ui/products/pantry-list', { headers: { cookie } })).text();
      assert.match(page, /Archie in the factory \(acme-archie\)/);
      assert.ok(!wakes(ff.calls).includes('127-archie'));
    } finally { await closeAll(app, ff.server); }
  });
});

test('the host guess is kept when it is listed, even if another Flo is listed too', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: [...fleet('acme'), ...fleet('127')] });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await saveProduct(base, cookie, registry);
      assert.deepEqual(wakes(ff.calls), ['127-flow']);
    } finally { await closeAll(app, ff.server); }
  });
});

test('more than one Flo and no host guess listed: nothing is woken and the failure names the candidates', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: [...fleet('acme'), ...fleet('beta')] });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const saved = await saveProduct(base, cookie, registry);
      assert.equal(saved.flowRun?.state, 'failed');
      assert.match(saved.flowRun?.failure ?? '', /more than one Flo \(acme-flow, beta-flow\)/);
      assert.match(saved.flowRun?.failure ?? '', /PORTAL_FLOW_AGENT_ID/);
      assert.deepEqual(wakes(ff.calls), []);
    } finally { await closeAll(app, ff.server); }
  });
});

test('more than one Archie and no host guess listed: nothing is woken and the failure names the candidates', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: [...fleet('acme'), ...fleet('beta')] });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await submitPrd(base, cookie, registry);
      assert.ok(!wakes(ff.calls).some((w) => w.endsWith('-archie')), 'woke ' + wakes(ff.calls).join(', '));
      const page = await (await fetch(base + '/ui/products/pantry-list', { headers: { cookie } })).text();
      assert.match(page, /more than one Archie \(acme-archie, beta-archie\)/);
    } finally { await closeAll(app, ff.server); }
  });
});

test('an unreadable agent list falls back to the host guess', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: fleet('127'), listStatus: 403 });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const saved = await saveProduct(base, cookie, registry);
      assert.deepEqual(wakes(ff.calls), ['127-flow']);
      assert.notEqual(saved.flowRun?.state, 'failed', saved.flowRun?.failure);
    } finally { await closeAll(app, ff.server); }
  });
});

test('an explicit company slug is used as set and the agent list is not read', async () => {
  await withEnv({ PORTAL_FLEET_COMPANY: 'acme' }, async () => {
    const ff = await fakeFactory({ agents: fleet('acme') });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await submitPrd(base, cookie, registry);
      assert.ok(wakes(ff.calls).includes('acme-flow'));
      assert.ok(wakes(ff.calls).includes('acme-archie'));
      assert.equal(lists(ff.calls).length, 0);
    } finally { await closeAll(app, ff.server); }
  });
});

test('an expired factory token is refreshed by the list read, and the wake uses the refreshed token', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ agents: fleet('acme'), expireFirstToken: true });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const saved = await saveProduct(base, cookie, registry);
      assert.notEqual(saved.flowRun?.state, 'failed', saved.flowRun?.failure);
      assert.deepEqual(wakes(ff.calls), ['acme-flow']);
      const wake = ff.calls.find((c) => c.method === 'POST')!;
      assert.ok(wake.auth.startsWith('tok-refreshed-'), 'wake used ' + wake.auth);
    } finally { await closeAll(app, ff.server); }
  });
});

// Independent review of #130: the factory keeps retired agents on its list until they are purged.
test('review #130: a retired agent ending in -flow or -archie is not a candidate', () => {
  const retiredOld = { id: 'old-flow', state: 'RETIRED_PENDING_PURGE', retiredAt: '2026-12-01T00:00:00Z' };
  const pick = pickInstalledAgent('flow', '127-flow', { status: 200, body: [retiredOld, { id: 'acme-flow', state: 'SLEEPING' }] });
  assert.deepEqual(pick, { kind: 'id', id: 'acme-flow', how: 'only-one' });
  const byRetiredAt = pickInstalledAgent('archie', '127-archie', { status: 200, body: { items: [{ id: 'old-archie', retiredAt: '2026-12-01T00:00:00Z' }, { id: 'acme-archie' }] } });
  assert.deepEqual(byRetiredAt, { kind: 'id', id: 'acme-archie', how: 'only-one' });
  const guessRetired = pickInstalledAgent('flow', '127-flow', { status: 200, body: [{ id: '127-flow', state: 'RETIRED_PENDING_PURGE' }, { id: 'acme-flow', state: 'SLEEPING' }] });
  assert.deepEqual(guessRetired, { kind: 'id', id: 'acme-flow', how: 'only-one' });
  const onlyRetired = pickInstalledAgent('flow', '127-flow', { status: 200, body: [retiredOld] });
  assert.deepEqual(onlyRetired, { kind: 'id', id: '127-flow', how: 'fallback' });
  const paused = pickInstalledAgent('flow', '127-flow', { status: 200, body: [{ id: 'acme-flow', state: 'PAUSED' }] });
  assert.deepEqual(paused, { kind: 'id', id: 'acme-flow', how: 'only-one' });
});
