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
      const o = opts.models?.[decodeURIComponent(m[1]!)];
      return json(200, o?.policyModel ? { currentModel: o.policyModel } : {});
    }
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

test('the setup data has each juror\'s model and price, read from the factory', async () => {
  const prices = { 'eco-a': [0.1, 0.5], 'eco-b': [0.2, 0.8], 'eco-c': [0.3, 1.2] } as const;
  const catalog = [{ id: 'model-economy', approved: true }, ...Object.entries(prices).map(([name, [inputPerMTok, outputPerMTok]]) => ({ name, tier: 'economy', approved: true, price: { inputPerMTok, outputPerMTok } }))];
  const helpers = (...approvedModels: string[]) => [{ id: 'other-juror', approvedModels: ['eco-c'] }, { id: 'acme-juror', approvedModels }];
  const env = { PORTAL_FLEET_COMPANY: 'acme' };
  // What Rev itself may run on says nothing about its jurors.
  const models = { 'acme-rev': { currentModel: 'model-economy', allowed: ['model-economy'] } };
  await run({ catalog, models, helpers: helpers('eco-a', 'eco-b', 'eco-c') }, (r) => {
    const item = r.items.jurors as Item & { jurors: unknown[] };
    assert.equal(item.state, 'ready', item.detail);
    assert.deepEqual(item.jurors, Object.entries(prices).map(([model, [inputPerMTok, outputPerMTok]], i) => ({ juror: `juror-${i + 1}`, model, tier: 'economy', inputPerMTok, outputPerMTok })));
    assert.match(item.detail, /Juror 2: eco-b, \$0\.2 in and \$0\.8 out for a million tokens/);
  }, { PORTAL_FLEET_COMPANY: 'acme' });
  await run({ catalog, models, helpers: helpers('eco-a') }, (r) => {
    assert.equal(r.items.jurors!.state, 'not-ready');
    assert.match(r.items.jurors!.detail, /Juror 3: the juror helper has no other approved model for it/);
  }, { PORTAL_FLEET_COMPANY: 'acme' });
  // A model the jurors would run on is named with what is wrong with it, not passed over.
  const odd = [...catalog, { name: 'big', tier: 'premium', approved: true, price: { inputPerMTok: 3, outputPerMTok: 9 } }, { name: 'free', tier: 'economy', approved: true }];
  await run({ catalog: odd, helpers: helpers('big', 'free', 'gone') }, (r) => {
    assert.equal(r.items.jurors!.state, 'not-ready');
    assert.match(r.items.jurors!.detail, /Juror 1: big, .*does not name it as economy; Juror 2: free, .*no full price for it; Juror 3: gone, it is not in the factory's model list/);
  }, env);
  // Votes take the models from the end, so a fourth one counts too.
  await run({ catalog: odd, helpers: helpers('eco-a', 'eco-b', 'eco-c', 'big') }, (r) => {
    const item = r.items.jurors as Item & { jurors: unknown[] };
    assert.equal(item.state, 'not-ready');
    assert.equal(item.jurors.length, 3);
    assert.match(item.detail, /Votes and replacements also use: big, .*does not name it as economy/);
  }, env);
  const fourth = { name: 'eco-d', tier: 'economy', approved: true, price: { inputPerMTok: 0.4, outputPerMTok: 1.6 } };
  await run({ catalog: [...catalog, fourth], helpers: helpers('eco-a', 'eco-b', 'eco-c', 'eco-d') }, (r) => {
    assert.equal(r.items.jurors!.state, 'ready', r.items.jurors!.detail);
    assert.match(r.items.jurors!.detail, /Votes and replacements also use: eco-d, \$0\.4 in and \$1\.6 out/);
  }, env);
  // The helper goes with the Rev that was found, also when no company is set.
  await run({ catalog, helpers: helpers('eco-a', 'eco-b', 'eco-c') }, (r) => assert.equal(r.items.jurors!.state, 'ready', r.items.jurors!.detail));
  await run({ catalog, helpersStatus: 403 }, (r) => assert.match(r.items.jurors!.detail, /^Not checked: the factory's helper list could not be read/), env);
  await run({ catalog, helpers: [] }, (r) => assert.match(r.items.jurors!.detail, /^Not ready: the juror helper acme-juror is not on the factory/), env);
  await run({ catalog, helpers: [{ id: 'acme-juror' }] }, (r) => assert.match(r.items.jurors!.detail, /^Not checked: .*does not say which models acme-juror may use/), env);
  await run({ catalogStatus: 500 }, (r) => assert.match(r.items.jurors!.detail, /^Not checked: the factory's model list could not be read/), { PORTAL_FLEET_COMPANY: 'acme' });
});
