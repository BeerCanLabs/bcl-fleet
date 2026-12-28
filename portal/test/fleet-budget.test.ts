// Guided setup sets the fleet budget (map demo d9; docs/guided-setup.md, "Guided setup sets the fleet budget"). The
// factory is a local fake that answers like agent-factory's control plane (the budget allocate and deploy routes).
// All tokens are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { budgetChoices, splitBudget } from '../src/setup/fleet-budget.ts';
import { expectedUse } from '../src/fleet/expected-use.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

type Call = { method: string; path: string; auth: string; body: unknown };
interface Opts {
  /** The factory's own monthly total; undefined: the factory does not say (403). */
  factoryMonthUsd?: number;
  /** Each role's starting state; default PENDING_BUDGET. */
  states?: Record<string, string>;
  /** Agent ids whose budget the factory refuses. */
  refuseBudget?: string[];
}

async function fakeFactory(opts: Opts = {}) {
  const agents = new Map(ROLES.map((r) => [`acme-${r}`, { state: opts.states?.[r] ?? 'PENDING_BUDGET', perMonth: undefined as number | undefined }]));
  const codes = new Map<string, string>();
  const tokens = new Set<string>();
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
      codes.set(code, url.searchParams.get('code_challenge')!);
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const challenge = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!challenge || challenge !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return json(400, { error: 'invalid_grant' });
      n += 1;
      tokens.add(`tok-${n}`);
      return json(200, { access_token: `tok-${n}`, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    let body: unknown = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.admin', roles: ['admin'] }) : json(401, { error: 'unauthorized' });
    if (url.pathname.startsWith('/api/')) calls.push({ method: req.method ?? '', path: url.pathname, auth: bearer, body });
    if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') return json(200, ROLES.map((r) => ({ id: `acme-${r}`, state: agents.get(`acme-${r}`)!.state })));
    if (url.pathname === '/api/v1/spend/budgets' && req.method === 'GET') {
      if (opts.factoryMonthUsd === undefined) return json(403, { error: 'forbidden' });
      return json(200, { current: { version: 1, budgets: { totalMonthUsd: opts.factoryMonthUsd } } });
    }
    const pol = /^\/api\/v1\/agents\/([a-z0-9-]+)\/policy$/.exec(url.pathname);
    if (pol && req.method === 'GET') {
      const a = agents.get(pol[1]!);
      return a ? json(200, { routes: ['github', 'anthropic'], ...(a.perMonth !== undefined ? { budgetUsd: { perMonth: a.perMonth } } : {}) }) : json(404, { error: 'not_found' });
    }
    const alloc = /^\/api\/v1\/budget\/agents\/([a-z0-9-]+)$/.exec(url.pathname);
    if (alloc && req.method === 'PUT') {
      const a = agents.get(alloc[1]!);
      if (!a) return json(404, { error: 'not_found' });
      if (opts.refuseBudget?.includes(alloc[1]!)) return json(403, { error: 'forbidden' });
      a.perMonth = (body as { budgetUsd: { perMonth: number } }).budgetUsd.perMonth;
      if (a.state === 'PENDING_BUDGET') a.state = 'PENDING_DEPLOY';
      return json(200, { agentId: alloc[1], budgetUsd: { perMonth: a.perMonth } });
    }
    const dep = /^\/api\/v1\/registry\/agents\/([a-z0-9-]+)\/deploy$/.exec(url.pathname);
    if (dep && req.method === 'POST') {
      const a = agents.get(dep[1]!);
      if (!a) return json(404, { error: 'not_found' });
      a.state = 'DEPLOYING';
      return json(202, { id: dep[1], state: 'DEPLOYING' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, agents };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string, o: { admin?: boolean; basePath?: string; org?: string; publicUrl?: (origin: string) => string } = {}) {
  const port = await new Promise<number>((resolve) => {
    const p = createServer();
    p.listen(0, '127.0.0.1', () => { const k = (p.address() as AddressInfo).port; p.close(() => resolve(k)); });
  });
  const origin = `http://127.0.0.1:${port}`;
  const publicUrl = origin + (o.basePath ?? '');
  const adminSettings = new InMemoryAdminSettingsStore();
  await adminSettings.put({
    company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' },
    new_product: { github_org: o.org ?? 'acme', backlog_tool: 'github' },
    draft: { answer: 'already-adopted', drafting_table: 'acme/acme-drafting-table' },
  }, 'user:pat.admin');
  const app = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), adminSettings,
    apps: [], inspector: unconfiguredInspector, actor: () => 'unused', devTypedLogin: false,
    isAdmin: () => o.admin ?? true,
    factorySignIn: new FactorySignIn({ factoryUrl, publicUrl }), factoryUrl,
    ...(o.basePath ? { basePath: o.basePath } : {}),
    ...(o.publicUrl ? { publicUrl: o.publicUrl(origin) } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base: publicUrl, origin };
}

async function signIn(base: string, origin: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(origin + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

const close = (...s: Server[]) => Promise.all(s.map((x) => new Promise<void>((r) => x.close(() => r()))));
const budget = (base: string, cookie: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  fetch(`${base}/portal-api/fleet-budget`, { method: 'POST', headers: { cookie, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('each share follows the agent\'s expected use, adds up to the fleet budget exactly, and is never below 5%', () => {
  const use = expectedUse();
  for (const total of [30, 50, 100, 150, 300, 99.99]) {
    const s = splitBudget(total, ROLES);
    assert.equal(Math.round(Object.values(s).reduce((n, v) => n + v, 0) * 100), Math.round(total * 100), String(total));
    // Whoever is expected to use more gets more, so the busiest agent does not run out first.
    const by = (of: Record<string, number>) => [...ROLES].sort((a, b) => of[b]! - of[a]!);
    assert.deepEqual(by(s), by(use));
    // No agent's share runs out before the fleet's does, apart from the one raised to the smallest share.
    const work = (r: string) => s[r]! / (use as Record<string, number>)[r]!;
    const rest = ROLES.filter((r) => r !== 'flow').map(work);
    assert.ok(Math.max(...rest) / Math.min(...rest) < 1.01, 'every share lasts for about the same amount of work');
    assert.ok(work('flow') > Math.max(...rest));
    assert.ok(ROLES.every((r) => s[r]! >= Math.floor(total * 5) / 100));
  }
  assert.equal(splitBudget(100, ROLES).cody, 36.5);
});

test('the amounts offered stop at the factory\'s monthly total; unknown, none; below the smallest, the total itself', () => {
  assert.deepEqual(budgetChoices(300), [50, 100, 150, 200, 300]);
  assert.deepEqual(budgetChoices(null), []);
  assert.deepEqual(budgetChoices(30), [30]);
  assert.deepEqual(budgetChoices(0), []);
});

test('Set the fleet budget: each agent gets its share as the admin, then each agent that waited for it is deployed', async () => {
  const ff = await fakeFactory({ factoryMonthUsd: 300, states: { rev: 'SLEEPING' } });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const view = await (await fetch(`${base}/portal-api/fleet-budget`, { headers: { cookie } })).json() as { agents: Array<{ role: string; perMonthUsd: number | null; state: string }>; choices: number[]; factoryMonthUsd: number; fleetMonthUsd: number | null };
    assert.deepEqual(view.choices, [50, 100, 150, 200, 300]);
    assert.equal(view.factoryMonthUsd, 300);
    assert.equal(view.fleetMonthUsd, null, 'no fleet budget yet');
    assert.deepEqual(view.agents.map((a) => a.role), ROLES);
    assert.ok(view.agents.every((a) => a.perMonthUsd === null));

    const res = await budget(base, cookie, { monthlyUsd: 150 });
    assert.equal(res.status, 200);
    const done = await res.json() as { message: string; results: Array<{ role: string; perMonthUsd: number; budget: string; deploy: string }> };
    assert.equal(done.message, 'The fleet budget is $150 a month, split across the six agents. Their deploys have started; check again in a minute or two.');
    const puts = ff.calls.filter((c) => c.method === 'PUT');
    assert.deepEqual(puts.map((c) => c.path), ROLES.map((r) => `/api/v1/budget/agents/acme-${r}`));
    assert.ok(puts.every((c) => /^tok-/.test(c.auth)), 'each budget is set with the signed-in admin\'s own factory authorization');
    assert.deepEqual(puts.map((c) => c.body), ROLES.map((r) => ({ budgetUsd: { perMonth: splitBudget(150, ROLES)[r] } })));
    const deploys = ff.calls.filter((c) => c.path.endsWith('/deploy')).map((c) => c.path);
    assert.deepEqual(deploys, ROLES.filter((r) => r !== 'rev').map((r) => `/api/v1/registry/agents/acme-${r}/deploy`), 'Rev was already running, so it is not deployed again');
    assert.equal(done.results.find((r) => r.role === 'rev')!.deploy, 'not-needed');
    assert.ok(done.results.filter((r) => r.role !== 'rev').every((r) => r.deploy === 'started'));

    const after = await (await fetch(`${base}/portal-api/fleet-budget`, { headers: { cookie } })).json() as { fleetMonthUsd: number };
    assert.equal(after.fleetMonthUsd, 150);

    // Another portal on the same factory, as after a restart, shows the same shares.
    const again = await startPortal(ff.url);
    try {
      const shown = await (await fetch(`${again.base}/portal-api/fleet-budget`, { headers: { cookie: await signIn(again.base, again.origin) } })).json() as { agents: Array<{ role: string; perMonthUsd: number }>; splits: Record<string, Record<string, number>> };
      assert.deepEqual(Object.fromEntries(shown.agents.map((a) => [a.role, a.perMonthUsd])), splitBudget(150, ROLES));
      assert.deepEqual(shown.splits['150'], splitBudget(150, ROLES));
    } finally { await close(again.app); }
  } finally { await close(app, ff.server); }
});

test('Only an offered amount is accepted: no amount over the factory total, and none typed in', async () => {
  const ff = await fakeFactory({ factoryMonthUsd: 100 });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    for (const monthlyUsd of [150, 75, '100', -50]) {
      const res = await budget(base, cookie, { monthlyUsd });
      assert.equal(res.status, 400, String(monthlyUsd));
      assert.equal((await res.json() as { message: string }).message, 'Pick one of the amounts offered: $50, $100 a month.');
    }
    assert.equal(ff.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was written');
  } finally { await close(app, ff.server); }
});

test('A refused budget is named, and no agent is deployed until every agent has its share', async () => {
  const ff = await fakeFactory({ factoryMonthUsd: 300, refuseBudget: ['acme-thanos'] });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const res = await budget(base, cookie, { monthlyUsd: 300 });
    assert.equal(res.status, 207);
    const done = await res.json() as { message: string };
    assert.equal(done.message, "The fleet budget is not complete: 5 of six agents have their new share (Flo, Archie, Cody, Rev, Tessa). Thanos: The factory did not let you set Thanos's budget. Only a factory admin or budget owner can. No agent was deployed. Fix that, then set the budget again.");
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/deploy')).length, 0);
  } finally { await close(app, ff.server); }
});

test('An agent the factory did not move to waiting for a deploy is named, and the answer is not a plain success', async () => {
  const ff = await fakeFactory({ factoryMonthUsd: 300, states: { tessa: 'PAUSED' } });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const res = await budget(base, cookie, { monthlyUsd: 300 });
    assert.equal(res.status, 207);
    const done = await res.json() as { message: string };
    assert.equal(done.message, 'The fleet budget is $300 a month, split across the six agents, but 1 of six was not deployed. Tessa: $41.62 a month; not deployed: the factory says it is PAUSED');
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/deploy')).length, 5);
  } finally { await close(app, ff.server); }
});

test('With the factory\'s monthly total unknown, no amount is offered and none is accepted', async () => {
  const ff = await fakeFactory({});
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const view = await (await fetch(`${base}/portal-api/fleet-budget`, { headers: { cookie } })).json() as { choices: number[]; message: string };
    assert.deepEqual(view.choices, []);
    assert.match(view.message, /I couldn't read this factory's monthly budget/);
    const res = await budget(base, cookie, { monthlyUsd: 50 });
    assert.equal(res.status, 409);
    assert.equal(ff.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was written');
  } finally { await close(app, ff.server); }
});

test('The budget is set only by a fleet admin, only with a JSON body', async () => {
  const ff = await fakeFactory({ factoryMonthUsd: 300 });
  const { app, base, origin } = await startPortal(ff.url, { admin: false });
  const admin = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    assert.equal((await budget(base, cookie, { monthlyUsd: 50 })).status, 403);
    assert.equal((await fetch(`${base}/portal-api/fleet-budget`, { headers: { cookie } })).status, 403);
    const adminCookie = await signIn(admin.base, admin.origin);
    assert.equal((await budget(admin.base, adminCookie, 'monthlyUsd=50', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal(ff.calls.filter((c) => c.method !== 'GET').length, 0);
  } finally { await close(app, admin.app, ff.server); }
});
