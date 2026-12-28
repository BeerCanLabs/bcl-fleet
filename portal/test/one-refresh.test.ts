// Everything in the portal that calls the factory for one session shares one token refresh. A factory replaces a refresh
// token when it is used and ends the whole sign-in when one is used twice (docs/flow-handoff.md, section 6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FactoryAdminCheck } from '../src/admin/fleet-admin.ts';
import { FactoryGitHubApps } from '../src/github/factory-installations.ts';
import { FactoryArchieRunner } from '../src/intake/factory-archie.ts';
import { MemorySessionStore } from '../src/session.ts';
import { FactoryReadiness } from '../src/setup/factory-readiness.ts';
import { FleetBudget } from '../src/setup/fleet-budget.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

/** A factory whose refresh tokens work once; a second use ends the sign-in. */
async function factory() {
  const state = { family: true, refresh: 'rt-0', access: 'tok-0', n: 0, slow: '' };
  const refreshes: string[] = [];
  let open = 0;
  let most = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    let raw = '';
    for await (const c of req) raw += c;
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/token') {
      const given = new URLSearchParams(raw).get('refresh_token')!;
      refreshes.push(given);
      await new Promise((r) => setTimeout(r, 30));
      if (!state.family || given !== state.refresh) { state.family = false; return json(400, { error: 'invalid_grant' }); }
      state.n += 1;
      state.refresh = `rt-${state.n}`;
      state.access = `tok-${state.n}`;
      return json(200, { access_token: state.access, refresh_token: state.refresh, expires_in: 600 });
    }
    const ok = state.family && req.headers.authorization === `Bearer ${state.access}`;
    open += 1;
    most = Math.max(most, open);
    await new Promise((r) => setTimeout(r, state.slow && url.pathname === state.slow ? 120 : 10));
    open -= 1;
    if (!ok) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/whoami') return json(200, { actor: 'user:a', roles: ['admin'] });
    if (url.pathname === '/api/v1/registry/agents') return json(200, { agents: [...ROLES.map((r) => ({ id: `acme-${r}`, name: r, state: 'SLEEPING' })), { id: 'finley', name: 'Chuck Finley', houseStaff: true }] });
    if (url.pathname === '/api/v1/models') return json(200, { models: [{ name: 'm1' }] });
    if (url.pathname.endsWith('/models')) return json(200, { currentModel: 'm1' });
    if (url.pathname.endsWith('/installations')) return json(200, { configured: true, owners: [{ org: 'o', installed: true, repositorySelection: 'all', repositories: ['o/r'], permissions: { contents: 'read' } }] });
    if (url.pathname.endsWith('/policy')) return json(200, { budgetUsd: { perMonth: 10 } });
    if (url.pathname === '/api/v1/spend/budgets') return json(200, { current: { budgets: { totalMonthUsd: 100 } } });
    if (url.pathname.startsWith('/api/v1/runs/')) return json(200, { state: 'WORKING' });
    return json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, state, refreshes, most: () => most, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setup(expired: boolean) {
  const f = await factory();
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:a', {
    accessToken: 'tok-0', refreshToken: 'rt-0', clientId: 'c', tokenEndpoint: `${f.url}/token`, resource: f.url,
    ...(expired ? { expiresAt: Date.now() - 1 } : {}),
  });
  const common = { factoryUrl: f.url, sessions };
  const env = { PORTAL_FLEET_COMPANY: 'acme' };
  const admin = new FactoryAdminCheck(common);
  const apps = new FactoryGitHubApps({ ...common, env });
  const readiness = new FactoryReadiness({ ...common, env });
  const budget = new FleetBudget(readiness);
  const archie = new FactoryArchieRunner({ ...common, archieAgentId: 'acme-archie', findInstalled: false });
  const everything = () => Promise.all([
    admin.confirm(session),
    apps.inspectorFor(session).installation('flow', 'o/r'),
    apps.inspectorFor(session).installation('rev', 'o/r'),
    readiness.itemsFor(session, '', 'o'),
    budget.view(session),
    archie.readRun('run-1', { principal: 'user:a', sessionId: session.id }),
  ]);
  const check = ([who, flow, rev, items, view, run]: Awaited<ReturnType<typeof everything>>) => {
    assert.equal(who, 'same');
    assert.equal(flow.installed, true);
    assert.equal(rev.installed, true);
    assert.equal(items.agents.state, 'ready', items.agents.detail);
    assert.ok(!('problem' in view));
    assert.equal(view.fleetMonthUsd, 60);
    assert.equal(run.ok, true);
  };
  return { f, sessions, session, everything, check, readiness, admin };
}

test('an expired token is refreshed once when the admin check, app checks, readiness, budget and run reads ask together', async () => {
  const t = await setup(true);
  try {
    t.check(await t.everything());
    assert.deepEqual(t.f.refreshes, ['rt-0']);
    assert.equal(t.sessions.get(t.session.id)?.factoryGrant?.refreshToken, 'rt-1');
  } finally { t.f.server.close(); }
});

test('a token the factory refuses is refreshed once for all of them, and again only when the next one is refused', async () => {
  const t = await setup(false);
  try {
    t.f.state.access = 'gone';
    t.check(await t.everything());
    t.f.state.access = 'gone';
    t.check(await t.everything());
    assert.deepEqual(t.f.refreshes, ['rt-0', 'rt-1']);
  } finally { t.f.server.close(); }
});

test('a refusal that arrives after another call has refreshed uses the new token instead of refreshing again', async () => {
  const t = await setup(false);
  try {
    t.f.state.access = 'gone';
    t.f.state.slow = '/api/v1/whoami';
    const late = t.admin.confirm(t.session);
    assert.equal((await t.readiness.request(t.session, 'GET', '/api/v1/models'))?.status, 200);
    assert.equal(await late, 'same');
    assert.deepEqual(t.f.refreshes, ['rt-0']);
  } finally { t.f.server.close(); }
});

test('readiness and the budget read each agent at the same time', async () => {
  const t = await setup(false);
  try {
    await t.readiness.itemsFor(t.session, '', 'o');
    assert.ok(t.f.most() >= 6, `at most ${t.f.most()} reads were open at once`);
  } finally { t.f.server.close(); }
});
