// Owner approves the map and tells Flo to go; the portal starts Flo in the factory (docs/flow-handoff.md, #105, #29).
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { RepoOwnership } from '../src/setup/repo-ownership.ts';
import { saveWithProvenRepo } from './helpers/proven-repo.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { FactoryFlowRunner, flowAgentIdFromEnv } from '../src/setup/factory-flow.ts';
import type { FlowRunner } from '../src/setup/flow-run.ts';
import { demosOf } from '../src/maps/progress.ts';
import { MapProgressStore } from '../src/maps/progress-store.ts';
import { MemorySessionStore } from '../src/session.ts';
import { freePort } from './helpers/free-port.ts';

type Call = { method: string; path: string; auth: string; body: unknown };

interface FactoryOpts {
  wakeStatus?: number;
  wakeState?: string;
  unreachable?: boolean;
  noRunId?: boolean;
  runState?: string;
  expireFirstToken?: boolean;
  /** Cody's policy, which this person may change (a number: how a change is answered). Absent: the factory lists no agents. */
  cody?: { policy: Record<string, unknown>; put?: number };
}

/** Stand-in for the factory authorization server and API. Records every call; never a real factory. */
async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const refresh = new Map<string, string>();
  const calls: Call[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  /** While true, a start is accepted by the network but gets no answer; the rest of the factory works. */
  const agents = { down: false };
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
    if (url.pathname === '/api/v1/whoami') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: 'user:pat.po', roles: [] });
    }
    if (opts.cody && tokens.has(bearer)) {
      if (url.pathname === '/api/v1/registry/agents') return json(200, ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
      if (url.pathname === '/api/v1/agents/acme-cody/policy') {
        if (req.method === 'GET') return json(200, { ...opts.cody.policy, revision: 'p1:1' });
        if (opts.cody.put) return json(opts.cody.put, { error: 'forbidden' });
        opts.cody.policy = JSON.parse(raw) as Record<string, unknown>;
        return json(200, opts.cody.policy);
      }
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && agents.down) return void req.socket.destroy();
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.wakeStatus && opts.wakeStatus !== 202) return json(opts.wakeStatus, { error: 'refused' });
      const runId = `run-${calls.length}`;
      const run = { runId, agentId: wake[1], state: opts.wakeState ?? 'STARTING' };
      runs.set(runId, { ...run, state: opts.runState ?? 'WORKING' });
      return json(202, opts.noRunId ? { agentId: wake[1] } : run);
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url, calls, runs, agents, unreachable: Boolean(opts.unreachable) };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | null, registry = new InMemoryProductRegistry(), admin = false, flowRunner?: (sessions: MemorySessionStore, ownership: RepoOwnership) => FlowRunner, more: { mapProgress?: MapProgressStore } = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const sessions = new MemorySessionStore();
  const repoOwnership = new RepoOwnership();
  const app = createPortal({
    registry,
    sessions,
    ...(flowRunner ? { repoOwnership, flowRunner: flowRunner(sessions, repoOwnership) } : {}),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    drafts: draftsWithOwnMaps('widget-shop'),
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => admin,
    factorySignIn: factoryUrl ? new FactorySignIn({ factoryUrl, publicUrl: base }) : null,
    ...(factoryUrl ? { factoryUrl } : {}),
    ...more,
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

async function typedSignIn(base: string, principal: string): Promise<string> {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/products' }),
    redirect: 'manual',
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

const team = [
  { id: 'user:pat.po', role: 'product_owner' },
  { id: 'user:dee.design', role: 'design' },
];
const MAP = 'epic-40';

async function registerAndApprove(base: string, cookie: string, registry: InMemoryProductRegistry, members = team) {
  const regBody = await saveWithProvenRepo(base, cookie, registry, { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po', team: members });
  const approve = await fetch(base + `/api/products/widget-shop/maps/${MAP}/approve`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }),
  });
  return { regBody, approve };
}

const go = (base: string, cookie: string) =>
  fetch(base + `/api/products/widget-shop/maps/${MAP}/go`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' } });

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}

test('Flo agent id follows the installer company rule', () => {
  assert.equal(flowAgentIdFromEnv({}, 'https://factory-dashboard.dalesackrider.com'), 'factory-dashboard-flow');
  assert.equal(flowAgentIdFromEnv({ PORTAL_FLEET_COMPANY: 'acme' }, 'https://x.example'), 'acme-flow');
  assert.equal(flowAgentIdFromEnv({ PORTAL_FLOW_AGENT_ID: 'beercanlabs-flow' }, 'https://x.example'), 'beercanlabs-flow');
});

test('approval locks the map without starting Flo; the owner go wakes Flo in the factory with product, map and repo, and records the run id', async () => {
  const ff = await fakeFactory();
  const mapProgress = new MapProgressStore();
  const { app, base, registry } = await startPortal(ff.url, undefined, false, undefined, { mapProgress });
  try {
    const cookie = await factorySignIn(base);
    const { regBody, approve } = await registerAndApprove(base, cookie, registry);
    assert.equal(approve.status, 201);
    const approved = await approve.json() as { flow: { state: string; runId: string; progress: string } };
    assert.equal(approved.flow.runId, '');
    assert.match(approved.flow.progress, /Tell Flo to go/);
    // Save started Flo in the factory, approval started nothing.
    assert.equal(ff.calls.length, 1);
    assert.equal(regBody.flowRun?.runId, 'run-1');
    const saveInput = wokenWith((ff.calls[0]!.body as { input: Record<string, unknown> }).input);
    assert.deepEqual(saveInput.event, { type: 'product-saved', product: 'widget-shop' });

    const page = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(page, /id="flow-go"/);
    assert.match(page, /Flo runs in the factory/);

    const res = await go(base, cookie);
    assert.equal(res.status, 200);
    const body = await res.json() as { flow: { runId: string; state: string; progress: string }; runner: string };
    assert.equal(body.runner, 'factory');
    assert.equal(body.flow.runId, 'run-2');
    assert.equal(body.flow.state, 'running');
    assert.equal(ff.calls.length, 2);
    const call = ff.calls[1]!;
    assert.match(call.path, /-flow\/wake$/);
    assert.ok(call.auth.startsWith('tok-'), 'wake uses the signed-in person\'s factory token');
    const input = wokenWith((call.body as { input: Record<string, any> }).input);
    assert.equal(input.event.type, 'phase-start');
    assert.equal(input.event.repo, 'example-org/widget-shop');
    assert.equal(input.go.by, 'user:pat.po');
    assert.equal(input.product.id, 'widget-shop');
    assert.deepEqual(input.product.repos, ['example-org/widget-shop']);
    assert.equal(input.map.id, MAP);
    assert.equal(input.map.revision, 1);
    assert.equal(input.map.approvedBy, 'user:pat.po');
    assert.ok(input.map.data, 'the approved map data is handed to Flo');
    assert.match(input.message, /told Flo to go/);
    assert.equal((await registry.get('widget-shop'))?.flowRun?.runId, 'run-2');

    // A second go starts nothing new.
    const again = await go(base, cookie);
    assert.equal(((await again.json()) as { alreadyStarted: boolean }).alreadyStarted, true);
    assert.equal(ff.calls.filter((c) => c.method === 'POST').length, 2);

    // Progress is refreshed from the factory run.
    ff.runs.set('run-2', { runId: 'run-2', state: 'DONE', result: 'Slice 1 demo ready.' });
    const after = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(after, /run run-2 in the factory finished/);
    assert.match(after, /Slice 1 demo ready/);
    const prod = await (await fetch(base + '/portal-api/products/widget-shop', { headers: { cookie } })).json() as { flowRun: { state: string } };
    assert.equal(prod.flowRun.state, 'succeeded');
    // She ended, and no story of the map is known: the work may never have begun, so she can be told again.
    const idle = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(idle, /No story of this map is known yet/);
    assert.match(idle, /id="flow-go">Tell Flo to go again</);
    const next = await (await go(base, cookie)).json() as { alreadyStarted: boolean; flow: { runId: string } };
    assert.equal(next.alreadyStarted, false);
    const wakes = ff.calls.filter((c) => c.method === 'POST');
    assert.equal(wakes.length, 3);
    assert.equal(wokenWith((wakes[2]!.body as { input: Record<string, any> }).input).event.type, 'phase-start');

    // With a story the work has begun: nothing to press, and a go starts nobody.
    ff.runs.set(next.flow.runId, { runId: next.flow.runId, state: 'DONE', result: 'Archie saves the epic.' });
    mapProgress.link('widget-shop', [{ story: '7', map: MAP, demo: 'd1' }]);
    const locked = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(locked, /Archie saves the epic/);
    assert.doesNotMatch(locked, /id="flow-go"/);
    assert.equal(((await (await go(base, cookie)).json()) as { alreadyStarted: boolean }).alreadyStarted, true);
    assert.equal(ff.calls.filter((c) => c.method === 'POST').length, 3);
    assert.ok(!JSON.stringify([...ff.runs.values()]).includes('tok-'));
  } finally { await closeAll(app, ff.server); }
});

test('a sign-off wakes Flo in the factory with the person\'s own authorization, once, and says what changed', async () => {
  const ff = await fakeFactory();
  const mapProgress = new MapProgressStore();
  const { app, base, registry } = await startPortal(ff.url, undefined, false, undefined, { mapProgress });
  try {
    const cookie = await factorySignIn(base);
    assert.equal((await registerAndApprove(base, cookie, registry)).approve.status, 201);
    const demo = demosOf(draftsWithOwnMaps('widget-shop').current('widget-shop')!.maps[0]!.json).find((d) => d.interactive)!.id;
    mapProgress.check('widget-shop', { map: MAP, demo, passed: true, commit: 'c'.repeat(40), evidence: 'https://ci.example.test/1' });
    const before = ff.calls.length;
    const sign = () => fetch(base + `/api/demos/widget-shop/${MAP}/sign-offs`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ demo, seen: 'It works.' }) });
    const res = await sign();
    assert.equal(res.status, 201);
    assert.equal((await res.json() as { flo_not_told?: string }).flo_not_told, undefined);
    assert.equal((await sign()).status, 200, 'signed already');
    assert.equal(ff.calls.length, before + 1);
    const call = ff.calls.at(-1)!;
    assert.match(call.path, /-flow\/wake$/);
    assert.ok(call.auth.startsWith('tok-'));
    const input = wokenWith((call.body as { input: Record<string, any> }).input);
    assert.deepEqual(input.event, { type: 'demo-changed', repo: 'example-org/widget-shop', product: 'widget-shop' });
    assert.deepEqual(input.demo, { map: MAP, demo, change: 'signed-off', note: 'It works.', by: 'user:pat.po' });
  } finally { await closeAll(app, ff.server); }
});

test('go is refused before approval, and for a team member without decision authority', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    await saveWithProvenRepo(base, cookie, registry, { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po', team });
    const early = await go(base, cookie);
    assert.deepEqual([early.status, (await early.json() as { error: string }).error], [409, 'map_not_approved']);
    assert.equal((await fetch(base + `/api/products/widget-shop/maps/${MAP}/go`, { method: 'POST' })).status, 401);
    assert.equal(ff.calls.filter((c) => c.path.includes(MAP)).length, 0);
  } finally { await closeAll(app, ff.server); }
});

test('go waits while Flo checks another repo of the product, and not when that check is stuck', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    await registerAndApprove(base, cookie, registry);
    await registry.recordRepo('widget-shop', { reposToProve: ['example-org/second'] });
    const check = { runId: 'check', progress: 'x', startedBy: 'user:pat.po', purpose: 'onboarding' as const, onboarding: { checksRepo: 'example-org/second' } };
    await registry.recordFlowRun('widget-shop', { ...check, state: 'running' });
    const early = await go(base, cookie);
    assert.deepEqual([early.status, (await early.json() as { error: string }).error], [409, 'flow_running']);
    await registry.recordFlowRun('widget-shop', { ...check, state: 'stuck' });
    assert.equal((await go(base, cookie)).status, 200);
  } finally { await closeAll(app, ff.server); }
});

test('go lets Cody work in the product\'s repo when the person may; when not, Flo starts all the same', async () => {
  for (const put of [undefined, 403, 500]) {
    const cody = { policy: { routes: ['github'] } as Record<string, unknown>, ...(put ? { put } : {}) };
    const ff = await fakeFactory({ cody });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await registerAndApprove(base, cookie, registry);
      assert.equal((await go(base, cookie)).status, 200, `HTTP ${put ?? 200}`);
      assert.deepEqual((cody.policy.workspace as { repositories?: string[] } | undefined)?.repositories, put ? undefined : ['example-org/widget-shop']);
      assert.equal(ff.calls.filter((c) => c.path.endsWith('/wake')).length, 2, 'the onboarding and the go');
    } finally { await closeAll(app, ff.server); }
  }
});

test('go is refused while the product\'s repo is not registered', async () => {
  const ff = await fakeFactory();
  const { app, base } = await startPortal(ff.url);
  try {
    const headers = { cookie: await factorySignIn(base), 'content-type': 'application/json' };
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    await (await post('/portal-api/products', { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' })).arrayBuffer();
    assert.equal((await post(`/api/products/widget-shop/maps/${MAP}/approve`, { revision: 1 })).status, 201);
    const res = await post(`/api/products/widget-shop/maps/${MAP}/go`, {});
    assert.deepEqual([res.status, (await res.json() as { error: string }).error], [409, 'repo_not_registered']);
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/wake')).length, 0);
  } finally { await closeAll(app, ff.server); }
});

for (const [status, pattern] of [
  [403, /not allowed to start Flo/],
  [404, /is not installed on the factory/],
  [409, /paused or isolated/],
  [402, /budget is exceeded/],
  [412, /secret is not bound/],
  [500, /HTTP 500/],
] as Array<[number, RegExp]>) {
  test(`factory answers ${status}: the failure is shown plainly, the map stays locked, and go can be retried`, async () => {
    const ff = await fakeFactory({ wakeStatus: status });
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await registerAndApprove(base, cookie, registry);
      const res = await go(base, cookie);
      assert.equal(res.status, 502);
      const body = await res.json() as { flow: { state: string; failure: string } };
      assert.equal(body.flow.state, 'failed');
      assert.match(body.flow.failure, pattern);
      const page = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
      assert.match(page, /locked at revision 1/);
      assert.match(page, /Tell Flo to go again/);
      assert.match(page, pattern);
    } finally { await closeAll(app, ff.server); }
  });
}

test('factory unreachable: the go fails plainly and nothing falls back to the local stand-in', async () => {
  const ff = await fakeFactory();
  const registry = new InMemoryProductRegistry();
  // Who is asking can still be confirmed, but the connection for the start itself is refused.
  let refused = false;
  const { app, base } = await startPortal(ff.url, registry, false, (sessions, ownership) => new FactoryFlowRunner({
    ownership,
    flowAgentId: 'acme-flow', factoryUrl: ff.url, registry, sessions, findInstalled: false,
    fetch: ((input, init) => refused && String(input).endsWith('/wake')
      ? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
      : fetch(input, init)) as typeof fetch,
  }));
  try {
    const cookie = await factorySignIn(base);
    await registerAndApprove(base, cookie, registry);
    refused = true;
    const res = await go(base, cookie);
    assert.equal(res.status, 502);
    const body = await res.json() as { runner: string; flow: { state: string; runId: string; failure: string } };
    assert.equal(body.runner, 'factory');
    assert.equal(body.flow.state, 'failed');
    assert.equal(body.flow.runId, '');
    assert.match(body.flow.failure, /factory could not be reached, so Flo was not started/);
    const page = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(page, /could not be reached/);
    assert.doesNotMatch(page, /Local stand-in/);
  } finally { await closeAll(app, ff.server); }
});

test('a go whose answer is lost is recorded as unknown, not as failed, and a second go does not start another run', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    await registerAndApprove(base, cookie, registry);
    ff.agents.down = true;
    const first = await (await go(base, cookie)).json() as { flow: { state: string; runId: string; progress: string } };
    assert.equal(first.flow.state, 'unknown');
    assert.equal(first.flow.runId, '');
    assert.match(first.flow.progress, /cannot tell whether Flo started/);
    ff.agents.down = false;
    const wakes = () => ff.calls.filter((c) => c.path.endsWith('/wake')).length;
    const before = wakes();
    const second = await (await go(base, cookie)).json() as { flow: { state: string } };
    assert.equal(second.flow.state, 'unknown');
    assert.equal(wakes(), before);
  } finally { await closeAll(app, ff.server); }
});

test('factory gone altogether: who is asking cannot be confirmed, so the go is refused and nothing is recorded', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    await registerAndApprove(base, cookie, registry);
    ff.server.closeAllConnections();
    await new Promise<void>((r) => ff.server.close(() => r()));
    const res = await go(base, cookie);
    assert.equal(res.status, 503);
    assert.equal((await res.json() as { error: string }).error, 'identity_not_confirmed');
    const page = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(page, /Tell Flo to go/);
  } finally { await closeAll(app); }
});

test('an expired factory token is refreshed before Flo is started', async () => {
  const ff = await fakeFactory({ expireFirstToken: true });
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    const { regBody } = await registerAndApprove(base, cookie, registry);
    assert.equal(regBody.flowRun?.state, 'running', regBody.flowRun?.failure);
    assert.ok(ff.calls[0]!.auth.startsWith('tok-refreshed-'), 'refreshed token used');
  } finally { await closeAll(app, ff.server); }
});

test('without a factory, the local stand-in handles go and says so', async () => {
  const { app, base, registry } = await startPortal(null);
  try {
    const cookie = await typedSignIn(base, 'user:pat.po');
    await registerAndApprove(base, cookie, registry);
    const res = await go(base, cookie);
    const body = await res.json() as { runner: string; flow: { progress: string } };
    assert.equal(body.runner, 'local-stand-in');
    assert.match(body.flow.progress, /Local stand-in/);
    const page = await (await fetch(base + `/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(page, /local stand-in for development/);
  } finally { await closeAll(app); }
});

test('review #117: a GET on the go address starts nothing; only POST tells Flo to go', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    const reg = await fetch(`${base}/portal-api/products`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' }) });
    assert.equal(reg.status, 201);
    const beforePage = await (await fetch(`${base}/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    const beforeBox = beforePage.match(/<section class="pm-box approval-box"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(beforeBox, /Then a team member whose role holds decision authority tells Flo to go/);
    assert.doesNotMatch(beforeBox, /hands the map to Flo/);
    const approve = await fetch(`${base}/api/products/widget-shop/maps/${MAP}/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }) });
    assert.equal(approve.status, 201);
    const before = ff.calls.filter((c) => c.method === 'POST').length;
    const g = await fetch(`${base}/api/products/widget-shop/maps/${MAP}/go`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(g.status, 405);
    assert.equal(ff.calls.filter((c) => c.method === 'POST').length, before);
    const page = await (await fetch(`${base}/ui/products/widget-shop/maps/${MAP}`, { headers: { cookie } })).text();
    assert.match(page, /id="flow-go"/);
    // A demo of this map has these words in its name, so only the portal's own parts are looked at.
    assert.doesNotMatch((page.match(/<!--portal-->[\s\S]*?<!--\/portal-->/g) ?? []).join(''), /hands the map to Flo\./);
  } finally { await closeAll(app, ff.server); }
});

test('review #117: two goes that arrive together start Flo once', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(base);
    await registerAndApprove(base, cookie, registry);
    const before = ff.calls.filter((c) => c.path.endsWith('/wake')).length;
    const [a, b] = await Promise.all([go(base, cookie), go(base, cookie)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/wake')).length, before + 1);
  } finally { await closeAll(app, ff.server); }
});

test('merge with guided setup: Save of a brand-new product wakes Flo in the factory with the saved fleet configuration', async () => {
  const ff = await fakeFactory();
  const { app, base, registry } = await startPortal(ff.url, new InMemoryProductRegistry(), true);
  try {
    const cookie = await factorySignIn(base);
    const settings = await fetch(base + '/portal-api/fleet-settings', {
      method: 'PUT', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
        new_product: { github_org: 'example-org', repo_name_rule: '{scope_id}', repo_visibility: 'private', board_title_rule: '{name} board', backlog_tool: 'github', board_columns: ['Backlog', 'Done'] },
        draft: { answer: 'already-adopted', drafting_table: 'acme/drafting-table' },
      }),
    });
    assert.ok(settings.status < 300, `settings saved (${settings.status})`);
    const reg = await fetch(base + '/portal-api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Brand New Notes', kind: 'new', techLead: 'user:pat.po', pm: 'user:pat.po' }),
    });
    assert.equal(reg.status, 201, await reg.clone().text());
    const wake = ff.calls.find((c) => c.path.endsWith('/wake'));
    assert.ok(wake, 'Save woke Flo in the factory');
    const input = wokenWith((wake!.body as { input: Record<string, any> }).input);
    assert.equal(input.event.type, 'product-saved');
    assert.equal(input.fleetConfiguration.github_org, 'example-org');
    assert.equal(input.fleetConfiguration.repo_name_rule, '{scope_id}');
    assert.equal(input.fleetConfiguration.board_title_rule, '{name} board');
  } finally { await closeAll(app, ff.server); }
});
