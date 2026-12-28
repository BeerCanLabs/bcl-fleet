// Guided setup readiness on a portal pointed at a factory checks the six fleet agents and Chuck Finley from the
// factory (docs/guided-setup.md, "Readiness checks the fleet agents and Chuck Finley from the factory"; GA gaps 3
// and 7). The factory is a local fake. All keys are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { freePort } from './helpers/free-port.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
type Row = Record<string, unknown>;
interface Opts {
  company?: string;
  agents?: Row[];
  finley?: Row | null;
  listStatus?: number;
  listBody?: unknown;
  catalogStatus?: number;
  catalog?: Row[];
  /** The factory's helper list; by default it has the fleet's juror helper with no model. */
  helpers?: unknown;
  helpersStatus?: number;
  /** Rev's policy; by default as the install sets it. */
  revPolicy?: Record<string, unknown>;
  revPolicyStatus?: number;
  /** GET /agents/:id/action-grants by agent; a factory without approved actions answers 404. A number is a status. */
  actionGrants?: Record<string, unknown>;
  /** Teams in the policies, by agent. Absent: a factory without teams. A number: how the list of teams answers. */
  teams?: Record<string, string[]>;
  teamsStatus?: number;
  teamList?: unknown[];
  models?: Record<string, { status?: number; currentModel?: string | null; policyModel?: string; allowed?: string[] }>;
}

async function fakeFactory(opts: Opts = {}) {
  const company = opts.company ?? 'acme';
  const codes = new Map<string, { challenge: string }>();
  const tokens = new Set<string>();
  const calls: Array<{ method: string; path: string }> = [];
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
      codes.set(code, { challenge: url.searchParams.get('code_challenge')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const entry = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      n += 1;
      const tk = `tok-${n}`;
      tokens.add(tk);
      return json(200, { access_token: tk, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.po', roles: [] }) : json(401, { error: 'unauthorized' });
    calls.push({ method: req.method ?? '', path: url.pathname });
    if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') {
      if (opts.listStatus && opts.listStatus !== 200) return json(opts.listStatus, { error: 'refused' });
      if (opts.listBody !== undefined) return json(200, opts.listBody);
      const finley = opts.finley === undefined ? { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING' } : opts.finley;
      return json(200, [...(opts.agents ?? ROLES.map((r) => ({ id: `${company}-${r}`, state: 'SLEEPING' }))), ...(finley ? [finley] : [])]);
    }
    if (url.pathname === '/api/v1/registry/subagents') return json(opts.helpersStatus ?? 200, opts.helpers ?? [{ id: `${company}-juror`, approvedModels: [] }]);
    if (url.pathname === '/api/v1/models') {
      if (opts.catalogStatus && opts.catalogStatus !== 200) return json(opts.catalogStatus, { error: 'refused' });
      return json(200, { items: opts.catalog ?? [{ id: 'model-economy', approved: true }, { id: 'model-old', approved: false }] });
    }
    let m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(url.pathname);
    if (m && req.method === 'GET') {
      const o = opts.models?.[decodeURIComponent(m[1]!)];
      if (o?.status) return json(o.status, { error: 'refused' });
      const cur = o && 'currentModel' in o ? o.currentModel : 'model-economy';
      return json(200, { ...(cur ? { currentModel: cur } : {}), models: o?.allowed ?? [] });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(url.pathname);
    if (m && req.method === 'GET') {
      const id = decodeURIComponent(m[1]!);
      const o = opts.models?.[id];
      if (opts.teams?.[id]) return json(200, { teams: opts.teams[id] });
      if (id === `${company}-rev`) return json(opts.revPolicyStatus ?? 200, opts.revPolicy ?? { subagents: [`${company}-juror`], env: { SDLC_JUROR_ID: `${company}-juror` }, ...(o?.policyModel ? { currentModel: o.policyModel } : {}) });
      return json(200, o?.policyModel ? { currentModel: o.policyModel } : {});
    }
    if (url.pathname === '/api/v1/teams' && opts.teams) return json(opts.teamsStatus ?? 200, { teams: opts.teamList ?? [] });
    m = /^\/api\/v1\/agents\/([^/]+)\/action-grants$/.exec(url.pathname);
    const grants = m && req.method === 'GET' ? opts.actionGrants?.[decodeURIComponent(m[1]!)] : undefined;
    if (grants !== undefined) return typeof grants === 'number' ? json(grants, { error: 'refused' }) : json(200, grants);
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | undefined, admin = true) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'user:pat.po',
    devTypedLogin: !factoryUrl,
    isAdmin: () => admin,
    ...(factoryUrl ? { factorySignIn: new FactorySignIn({ factoryUrl, publicUrl: base }), factoryUrl } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

type Item = { id: string; state: string; detail: string };
async function readiness(base: string, cookie: string): Promise<{ status: number; text: string; items: Record<string, Item> }> {
  const r = await fetch(base + '/portal-api/guided-setup', { headers: { cookie } });
  const text = await r.text();
  const body = JSON.parse(text) as { readiness?: Item[] };
  return { status: r.status, text, items: Object.fromEntries((body.readiness ?? []).map((i) => [i.id, i])) };
}
const close = (...s: Server[]) => Promise.all(s.map((x) => new Promise<void>((r) => x.close(() => r()))));

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ['PORTAL_FLEET_COMPANY', 'PORTAL_FLOW_AGENT_ID', 'PORTAL_ARCHIE_AGENT_ID', 'PORTAL_FLEET_ADMINS']) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
  try { await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

async function run(opts: Opts, check: (r: Awaited<ReturnType<typeof readiness>>, calls: Array<{ method: string; path: string }>) => void, env: Record<string, string> = {}) {
  await withEnv(env, async () => {
    const ff = await fakeFactory(opts);
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      ff.calls.length = 0;
      const r = await readiness(base, cookie);
      assert.equal(r.status, 200);
      check(r, ff.calls);
      assert.ok(ff.calls.every((c) => c.method === 'GET'), 'readiness only reads: ' + JSON.stringify(ff.calls));
      assert.ok(!ff.calls.some((c) => /wake|resume/.test(c.path)), 'no agent is woken');
      for (const tk of ['tok-1', 'rt-1']) assert.ok(!r.text.includes(tk), 'no factory authorization in the answer');
    } finally { await close(app, ff.server); }
  });
}

const six = (company = 'acme', over: Record<string, Row> = {}) => ROLES.map((r) => ({ id: `${company}-${r}`, state: 'SLEEPING', ...(over[r] ?? {}) }));

test('all six agents SLEEPING with an approved model, and Finley house staff: both items are Ready', async () => {
  await run({}, (r, calls) => {
    assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /all six fleet agents/);
    assert.equal(r.items.finley!.state, 'ready', r.items.finley!.detail);
    for (const path of ['/api/v1/registry/agents', '/api/v1/models', '/api/v1/agents/' + r.items.agents!.detail.match(/Rev (\S+?)[,)]/)![1] + '/models']) {
      assert.equal(calls.filter((c) => c.path === path).length, 1, path);
    }
  });
});

test('a paused agent and an agent in error are named, and the agents item is not ready', async () => {
  await run({ agents: six('acme', { rev: { state: 'PAUSED' }, thanos: { state: 'ERROR' } }) }, (r) => {
    assert.equal(r.items.agents!.state, 'not-ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Rev \(acme-rev\) attention: state PAUSED stops it from running/);
    assert.match(r.items.agents!.detail, /Thanos \(acme-thanos\) attention: state ERROR stops it from running/);
  });
});

test('an agent with no model, and an agent whose model is not approved, are attention', async () => {
  await run({ models: { 'acme-cody': { currentModel: null }, 'acme-tessa': { currentModel: 'model-old' } } }, (r) => {
    assert.equal(r.items.agents!.state, 'not-ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Cody \(acme-cody\) attention: no model/);
    assert.match(r.items.agents!.detail, /Tessa \(acme-tessa\) attention: model model-old is not an approved model/);
  });
});

test('a model is approved by its catalog name; an agent pinned to the provider id is not (agent-factory #1387)', async () => {
  const catalog = [{ name: 'claude-fable-5-1', id: 'us.anthropic.claude-fable-5-1', approved: true }];
  const named = Object.fromEntries(ROLES.map((r) => [`acme-${r}`, { currentModel: 'claude-fable-5-1' }]));
  await run({ catalog, models: named }, (r) => {
    assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail);
  });
  await run({ catalog, models: { ...named, 'acme-rev': { currentModel: 'us.anthropic.claude-fable-5-1' } } }, (r) => {
    assert.match(r.items.agents!.detail, /Rev \(acme-rev\) attention: model us\.anthropic\.claude-fable-5-1 is not an approved model/);
  });
});

test('six agents waiting for the fleet budget are said once, and the item says the budget is what they wait for', async () => {
  const pending = Object.fromEntries(ROLES.map((r) => [r, { state: 'PENDING_BUDGET' }]));
  await run({ agents: six('acme', pending) }, (r) => {
    const a = r.items.agents! as { state: string; detail: string; needs?: string[] };
    assert.equal(a.state, 'not-ready', a.detail);
    assert.equal(a.detail, 'Not ready: all six fleet agents are waiting for the fleet budget.');
    assert.doesNotMatch(a.detail, /PENDING_BUDGET/);
    assert.deepEqual(a.needs, ['budget']);
  });
});

test('two agents waiting for the budget and one with no model: each problem is named once, budget first in what they need', async () => {
  await run({ agents: six('acme', { flow: { state: 'PENDING_BUDGET' }, rev: { state: 'PENDING_BUDGET' } }), models: { 'acme-cody': { currentModel: null } } }, (r) => {
    const a = r.items.agents! as { state: string; detail: string; needs?: string[] };
    assert.match(a.detail, /Flo \(acme-flow\) and Rev \(acme-rev\) are waiting for the fleet budget/);
    assert.match(a.detail, /Cody \(acme-cody\) attention: no model/);
    assert.deepEqual(a.needs, ['budget', 'model']);
  });
});

test('a missing agent is missing', async () => {
  await run({ agents: six().filter((a) => a.id !== 'acme-tessa') }, (r) => {
    assert.equal(r.items.agents!.state, 'not-ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Tessa \(acme-tessa\) missing: not in the factory agent list/);
  });
});

test('a retired agent is attention', async () => {
  await run({ agents: six('acme', { cody: { retiredAt: '2026-12-01T00:00:00Z' } }) }, (r) => {
    assert.equal(r.items.agents!.state, 'not-ready');
    assert.match(r.items.agents!.detail, /Cody \(acme-cody\) attention: retired/);
  });
});

test('the model is read from the policy when the models answer has none', async () => {
  await run({ models: { 'acme-flow': { currentModel: null, policyModel: 'model-economy' } } }, (r) => {
    assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail);
  });
});

test('agents registered under another company slug are found by the -<role> ending', async () => {
  await run({ agents: six('other') }, (r) => {
    assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Flo other-flow/);
  });
});

test('PORTAL_FLEET_COMPANY names the agents', async () => {
  await run({ agents: [...six('other'), ...six('acme', { rev: { state: 'PAUSED' } })] }, (r) => {
    assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail);
  }, { PORTAL_FLEET_COMPANY: 'other' });
});

test('the factory refusing the agent list (HTTP 403): both items are Not checked, not missing', async () => {
  await run({ listStatus: 403 }, (r) => {
    assert.equal(r.items.agents!.state, 'not-checked');
    assert.match(r.items.agents!.detail, /HTTP 403/);
    assert.equal(r.items.finley!.state, 'not-checked');
    assert.match(r.items.finley!.detail, /HTTP 403/);
  });
});

test('an agent list answer that is not a list: both items are Not checked', async () => {
  await run({ listBody: { message: 'hello' } }, (r) => {
    assert.equal(r.items.agents!.state, 'not-checked');
    assert.equal(r.items.finley!.state, 'not-checked');
  });
});

test('the model catalog refused: the agents item is Not checked, and Finley is still checked', async () => {
  await run({ catalogStatus: 500 }, (r) => {
    assert.equal(r.items.agents!.state, 'not-checked', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /model catalog could not be read \(HTTP 500\)/);
    assert.equal(r.items.finley!.state, 'ready');
  });
});

test('an agent model read refused, with the others ok: the agents item is Not checked', async () => {
  await run({ models: { 'acme-rev': { status: 403 } } }, (r) => {
    assert.equal(r.items.agents!.state, 'not-checked', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Rev \(acme-rev\) unknown: could not read its model \(HTTP 403\)/);
  });
});

test('Finley not registered: not available', async () => {
  await run({ finley: null }, (r) => {
    assert.equal(r.items.finley!.state, 'not-ready');
    assert.match(r.items.finley!.detail, /not registered in this factory/);
  });
});

test('Finley registered without the house staff mark, while another agent carries it: not available', async () => {
  await run({ finley: { id: 'finley', name: 'Chuck Finley', state: 'SLEEPING' }, agents: [...six(), { id: 'rosie', houseStaff: true }] }, (r) => {
    assert.equal(r.items.finley!.state, 'not-ready');
    assert.match(r.items.finley!.detail, /not marked as factory house staff/);
  });
});

test('Finley recognised by id and name when no agent carries the house staff mark', async () => {
  await run({ finley: { id: 'finley', name: 'Chuck Finley', state: 'PENDING_DEPLOY' } }, (r) => {
    assert.equal(r.items.finley!.state, 'ready', r.items.finley!.detail);
  });
});

test('Finley in ERROR, paused or retired: not available', async () => {
  for (const f of [{ id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'ERROR' }, { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'PAUSED' }, { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING', retiredAt: 'x' }]) {
    await run({ finley: f }, (r) => {
      assert.equal(r.items.finley!.state, 'not-ready', r.items.finley!.detail);
    });
  }
});

test('a person who is not a fleet admin gets no readiness list, and the portal reads nothing from the factory for it', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const { app, base } = await startPortal(ff.url, false);
    try {
      const cookie = await factorySignIn(base);
      ff.calls.length = 0;
      const r = await readiness(base, cookie);
      assert.equal(r.status, 200);
      assert.deepEqual(r.items, {});
      assert.equal(ff.calls.length, 0);
    } finally { await close(app, ff.server); }
  });
});

test('with no factory configured, both items stay Not checked yet', async () => {
  const { app, base } = await startPortal(undefined);
  try {
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'pat-owner', returnTo: '/ui/setup' }), redirect: 'manual' });
    const cookie = cookieOf(login, 'portal_session');
    const r = await readiness(base, cookie);
    assert.equal(r.items.agents!.state, 'not-checked');
    assert.match(r.items.agents!.detail, /Not checked yet/);
    assert.equal(r.items.finley!.state, 'not-checked');
  } finally { await close(app); }
});

test('the setup data tells the fleet admin that run costs are not read from the factory', async () => {
  await run({}, (r) => {
    assert.equal(r.items['run-costs']!.state, 'not-ready');
    assert.match(r.items['run-costs']!.detail, /PORTAL_FACTORY_SERVICE_TOKEN_FILE/);
  }, { PORTAL_FLEET_COMPANY: 'acme' });
});

test('the setup data says whether a failed deploy can start Thanos', async () => {
  // This factory gives no settings, so nothing is claimed; what each answer means is in installer/test/deploy-hook.test.ts.
  await run({}, (r) => {
    const item = r.items['deploy-hook']!;
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /the settings of acme-thanos could not be read from the factory/);
  }, { PORTAL_FLEET_COMPANY: 'acme' });
});

test('the setup data says when stories cannot run at the same time; on a factory without teams it says nothing', async () => {
  const of = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, ['acme-fleet']]));
  await run({ teams: of('acme-cody', 'acme-rev', 'acme-tessa') }, (r) => assert.equal(r.items['side-by-side']!.state, 'ready', r.items['side-by-side']!.detail));
  for (const teamsStatus of [200, 403]) {
    await run({ teams: of('acme-rev', 'acme-tessa'), teamsStatus }, (r) => {
      assert.equal(r.items['side-by-side']!.state, 'not-ready');
      assert.match(r.items['side-by-side']!.detail, /^Not ready: acme-cody does one job at a time\. A factory admin runs factory fleet upgrade, which sets it\. .*Nothing else changes\.$/);
    });
  }
  await run({ teams: { 'acme-rev': ['x'] }, teamList: [{ id: 'payments', channels: ['discord:1'] }] }, (r) => {
    assert.equal(r.items['side-by-side']!.state, 'not-ready');
    assert.match(r.items['side-by-side']!.detail, /chat channels that belong to a team \(payments\), and there acme-cody, acme-tessa would no longer answer/);
    assert.doesNotMatch(r.items['side-by-side']!.detail, /runs factory fleet upgrade/, 'an upgrade would not change it');
  });
  await run({}, (r) => assert.equal(r.items['side-by-side'], undefined));
});

test('the setup data has each juror\'s model and price, and says when Rev may not start them', async () => {
  const prices = { 'eco-a': [0.1, 0.5], 'eco-b': [0.2, 0.8], 'eco-c': [0.3, 1.2], 'eco-d': [0.4, 1.6], big: [3, 9] } as const;
  const catalog: NonNullable<Opts['catalog']> = [{ name: 'model-economy' }, ...Object.entries(prices).map(([name, [inputPerMTok, outputPerMTok]]) => ({ name, provider: 'p', id: `p/${name}`, price: { inputPerMTok, outputPerMTok } }))];
  const helpers = (...approvedModels: string[]) => [{ id: 'other-juror', approvedModels: ['eco-c'] }, { id: 'acme-juror', approvedModels }];
  const three = helpers('eco-a', 'eco-b', 'eco-c');
  const env = { PORTAL_FLEET_COMPANY: 'acme' };
  const jurors = async (opts: Opts, check: (item: Item & { jurors?: unknown[] }) => void, e: Record<string, string> = env) => run({ catalog, ...opts }, (r) => check(r.items.jurors!), e);
  const is = (state: string, detail: RegExp) => (item: Item) => { assert.equal(item.state, state, item.detail); assert.match(item.detail, detail); };

  await jurors({ helpers: three }, (item) => {
    is('ready', /Juror 2: eco-b, \$0\.2 in and \$0\.8 out for a million tokens/)(item);
    assert.deepEqual(item.jurors, ['eco-a', 'eco-b', 'eco-c'].map((model, i) => ({ juror: `juror-${i + 1}`, model, inputPerMTok: prices[model as 'eco-a'][0], outputPerMTok: prices[model as 'eco-a'][1] })));
  });
  // The helper goes with the Rev that was found, also when no company is set.
  await jurors({ helpers: three }, is('ready', /Juror 1: eco-a/), {});
  await jurors({ helpers: helpers('eco-a') }, is('not-ready', /Juror 3: the juror helper has no other model for it that the factory offers/));
  await jurors({ helpers: [{ id: 'acme-juror' }] }, is('not-ready', /Juror 1: the juror helper has no model for it/));
  // Votes take the models from the end, so a fourth one counts too.
  await jurors({ helpers: helpers('eco-a', 'eco-b', 'eco-c', 'eco-d') }, (item) => {
    is('ready', /Votes and replacements also use: eco-d, \$0\.4 in and \$1\.6 out/)(item);
    assert.equal(item.jurors!.length, 3);
  });
  await jurors({ helpers: helpers('big', 'eco-a', 'eco-b', 'eco-c') }, is('not-ready', /Juror 1: big, .*it is not an economy model/));

  // A person's own subscription under a granted name is nothing a helper may use, though an admin sees it in the list.
  const own = catalog.map((m) => ((m as { name: string }).name === 'eco-c' ? { ...(m as object), credentialMode: 'subscription', scope: 'personal' } : m)) as typeof catalog;
  await jurors({ catalog: own, helpers: three }, is('not-ready', /Juror 3: the juror helper has no other model for it/));

  // The models are fine, but Rev may not start the helper, or would not find it.
  await jurors({ helpers: three, revPolicy: { subagents: ['other-juror'], env: { SDLC_JUROR_ID: 'acme-juror' } } }, is('not-ready', /Rev \(acme-rev\) may not start acme-juror: its policy does not list it/));
  await jurors({ helpers: three, revPolicy: { currentModel: 'model-economy' } }, is('not-ready', /may not start acme-juror.*SDLC_JUROR_ID does not name acme-juror/));
  await jurors({ helpers: three, revPolicy: { subagents: ['acme-juror'], env: {} } }, is('not-ready', /SDLC_JUROR_ID does not name acme-juror/));
  await jurors({ helpers: three, revPolicyStatus: 403 }, is('not-checked', /Rev's policy could not be read, so it is not known whether Rev may start its jurors.*Juror 1: eco-a/));

  await jurors({ helpersStatus: 403 }, is('not-checked', /^Not checked: the factory's helper list could not be read/));
  await jurors({ helpers: [] }, is('not-ready', /^Not ready: the juror helper acme-juror is not on the factory/));
  await jurors({ catalogStatus: 500 }, is('not-checked', /^Not checked: the factory's model list could not be read/));
});

test('an agent with actions nobody approved is not Ready, and the person who can approve them is named', async () => {
  const view = (actions: Array<[string, string, boolean]>, over = {}) => ({ applies: true, systems: [{ system: 'github', allowed: true, actions: actions.map(([method, path, approved]) => ({ id: path, method, path, approved, hold: false })), ...over }] });
  const fine = view([['GET', '/repos/{owner}/{repo}', true]]);
  const all = (over: Record<string, unknown>) => ({ ...Object.fromEntries(ROLES.map((r) => [`acme-${r}`, fine])), ...over });
  await run({ actionGrants: all({}) }, (r) => assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail));
  await run({ actionGrants: all({ 'acme-cody': view([['GET', '/repos/{owner}/{repo}', true], ['POST', '/repos/{owner}/{repo}/pulls', false]]), 'acme-rev': view([]) }) }, (r) => {
    assert.equal(r.items.agents!.state, 'not-ready', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /Cody \(acme-cody\) attention: 1 action on github waits for approval, and the factory refuses it until then \(POST \/repos\/\{owner\}\/\{repo\}\/pulls\)/);
    assert.match(r.items.agents!.detail, /Rev \(acme-rev\) attention: the factory refuses everything it does on github, reading included/);
    assert.match(r.items.agents!.detail, /A factory admin who may set policy/);
  });
  // A system its policy does not allow is not asked for, and an answer that was refused is not a yes.
  await run({ actionGrants: all({ 'acme-cody': view([['POST', '/x', false]], { allowed: false }) }) }, (r) => assert.equal(r.items.agents!.state, 'ready', r.items.agents!.detail));
  await run({ actionGrants: all({ 'acme-cody': 403 }) }, (r) => {
    assert.equal(r.items.agents!.state, 'not-checked', r.items.agents!.detail);
    assert.match(r.items.agents!.detail, /could not read which of its actions are approved \(HTTP 403\)/);
  });
});

test('what agents cannot do on a factory yet is said for each of them, and does not make another item wait', async () => {
  await run({}, (r) => {
    const work = r.items['agent-work']!;
    assert.equal(work.state, 'not-ready');
    assert.match(work.detail, /Cody cannot build, test or push code, or open a pull request; Tessa cannot run browser or load checks; Thanos cannot run the deploy commands [^;]*; Flo and Archie have no tool yet for epics, stories, phase issues or cards, Rev none for the report on an epic, and Tessa and Thanos none for comments, statuses or tickets/);
    assert.match(work.detail, /a workspace for coding agents and a connector for CI jobs/);
    assert.equal(r.items.agents!.state, 'ready', 'what works is not held back');
    assert.equal(r.items.chat, undefined, 'no chat was chosen that does not work');
  });
  // When the factory cannot list its agents, nothing else is known, and this still is.
  await run({ listStatus: 500 }, (r) => assert.equal(r.items['agent-work']!.state, 'not-ready'));
});

test('a team that chose Slack or Teams is told that no agent answers there yet; Discord is not mentioned', async () => {
  const policy = (routes: string[]) => ({ routes, subagents: ['acme-juror'], env: { SDLC_JUROR_ID: 'acme-juror' } });
  await run({ revPolicy: policy(['github', 'models', 'discord', 'slack', 'teams']) }, (r) => {
    assert.equal(r.items.chat!.state, 'not-ready');
    assert.match(r.items.chat!.detail, /Slack and Microsoft Teams are not available yet: no fleet agent reads or answers there\. Your team's choice is kept/);
  });
  await run({ revPolicy: policy(['github', 'models', 'discord']) }, (r) => assert.equal(r.items.chat, undefined));
});
