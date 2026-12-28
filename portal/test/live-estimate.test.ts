// An estimate asked for in the running portal uses the models and prices of the factory it is pointed at
// (modules/cost/README.md, "Where the models and prices come from"). The stand-in answers in the shapes of
// agent-factory's own routes; no model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { factoryPrices, roleAgentsFrom } from '../src/setup/factory-prices.ts';
import { startFleet } from '../../harness/fleet.ts';

const COMPANY = { PORTAL_FLEET_COMPANY: 'acme' };

type Routes = Record<string, { status?: number; body?: unknown }>;
const routes = (): Routes => ({
  '/api/v1/models': { body: { models: [
    { name: 'standard', provider: 'p', id: 'p/standard', credentialMode: 'api-key', subscription: false, price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.2 } },
    { name: 'eco', provider: 'p', id: 'p/eco', credentialMode: 'api-key', subscription: false, price: { inputPerMTok: 0.5, outputPerMTok: 2 } },
    { name: 'unpriced', provider: 'p', id: 'p/unpriced' },
  ], offered: [], staged: [], default: 'standard', templates: [] } },
  '/api/v1/registry/subagents': { body: [{ id: 'acme-juror', kind: 'subagent', approvedModels: ['gone', 'eco'] }, { id: 'other-juror', approvedModels: ['standard'] }] },
  ...Object.fromEntries(['acme-archie', 'finley', 'acme-flow', 'acme-cody', 'acme-rev', 'acme-tessa', 'acme-thanos'].map((id) => [`/api/v1/agents/${id}/models`, { body: { agentId: id, currentModel: 'standard', approvedModels: ['standard'], models: [], defaultModel: 'standard' } }])),
});

async function withPortal(answers: Routes, work: (p: { ask: (as: 'person' | 'no-grant') => Promise<{ status: number; body: any }>; tokens: Set<string>; asked: string[] }) => Promise<void>) {
  const [tokens, asked] = [new Set<string>(), [] as string[]];
  const factory = createServer((req, res) => {
    const path = new URL(req.url!, 'http://f').pathname;
    tokens.add(String(req.headers.authorization));
    asked.push(`${req.method} ${path}`);
    const a = answers[path] ?? { status: 404, body: { error: 'not_found' } };
    res.writeHead(a.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(a.body ?? {}));
  });
  await new Promise<void>((r) => factory.listen(0, '127.0.0.1', r));
  const factoryUrl = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;
  const sessions = new MemorySessionStore();
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Shop', productId: 'shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po' });
  const app = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', sessions, factoryUrl, isAdmin: () => false,
    fleet: await startFleet({ modules: ['cost'] }), roleAgents: roleAgentsFrom(COMPANY),
  } as PortalDeps);
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const cookie = (grant: boolean) => `portal_session=${sessions.create('pat.po', grant ? { accessToken: 'pat', clientId: 'c', tokenEndpoint: `${factoryUrl}/token`, resource: `${factoryUrl}/api` } : undefined).id}`;
  const ask = async (as: 'person' | 'no-grant') => {
    const r = await fetch(`${base}/api/products/shop/estimates`, {
      method: 'POST', body: JSON.stringify({ stories: 1, phase: 7 }),
      headers: { 'content-type': 'application/json', cookie: cookie(as === 'person') },
    });
    return { status: r.status, body: await r.json() };
  };
  try { await work({ ask, tokens, asked }); } finally {
    for (const s of [app, factory]) { s.closeAllConnections(); s.close(); }
  }
}

test('an estimate uses each agent\'s model and the prices of the factory, read as the person who asks', async () => {
  await withPortal(routes(), async ({ ask, tokens, asked }) => {
    const { status, body } = await ask('person');
    assert.equal(status, 200, JSON.stringify(body));
    const role = (name: string) => body.roles.find((r: { role: string }) => r.role === name);
    assert.deepEqual([role('coder').agentId, role('coder').model, role('coder').cost_usd], ['acme-cody', 'standard', 0.932]); // 0.19 x $2 + 0.76 x $0.20 + 0.04 x $10
    assert.deepEqual([role('juror-1').model, role('juror-3').model], ['eco', 'eco'], 'the grant, without the model the factory no longer offers');
    assert.match(role('juror-1').sources.priceSource, /names no price for cached input/);
    assert.deepEqual([role('coder').sources.ledgerModel, role('coder').sources.ledgerSource], [null, 'the factory ledger was not asked']);
    assert.deepEqual([...tokens], ['Bearer pat']);
    assert.ok(asked.every((a) => a.startsWith('GET ')), 'it only reads');
    assert.equal(asked.filter((a) => a === 'GET /api/v1/models').length, 1, 'the model list is read once');
  });
});

test('without the person\'s own factory authorization there is no estimate, and none is made up', async () => {
  await withPortal(routes(), async ({ ask, asked }) => {
    const { status, body } = await ask('no-grant');
    assert.ok(status >= 400, String(status));
    assert.match(body.errors[0], /no factory authorization for you, so no models or prices could be read and no estimate was made; sign in with the Agent Factory/);
    assert.deepEqual(asked, []);
  });
});

test('what the factory does not say is named, and no figure is shown', async () => {
  const cases: Array<[string, Routes[string], RegExp]> = [
    ['/api/v1/models', { status: 503 }, /the model list could not be read from the factory \(HTTP 503\)/],
    ['/api/v1/models', { body: { nothing: true } }, /the model list could not be read/],
    ['/api/v1/agents/acme-tessa/models', { status: 403 }, /the model of acme-tessa could not be read from the factory \(HTTP 403, it was refused\)/],
    ['/api/v1/registry/subagents', { status: 500 }, /the helper list could not be read/],
    ['/api/v1/registry/subagents', { body: [] }, /no juror models to price/],
    ['/api/v1/agents/acme-cody/models', { body: { currentModel: 'unpriced' } }, /model unpriced has no price/],
    ['/api/v1/agents/acme-cody/models', { body: { currentModel: null } }, /acme-cody has no current model/],
  ];
  for (const [path, answer, says] of cases) {
    await withPortal({ ...routes(), [path]: answer }, async ({ ask }) => {
      const { status, body } = await ask('person');
      assert.ok(status >= 400, `${path}: ${status}`);
      assert.match(body.errors.join(' '), says, path);
      assert.equal(body.totalExpectedUsd, undefined);
    });
  }
});

test('jurors are priced from the company\'s helper whatever Rev is called, and never on a person\'s own subscription', async () => {
  const mine = { name: 'eco', credentialMode: 'subscription', scope: 'personal', price: { inputPerMTok: 0, outputPerMTok: 0 } };
  const prices = (models: unknown[]) => factoryPrices(async (path) => ({ status: 200, body: path.endsWith('/subagents') ? [{ id: 'acme-juror', approvedModels: ['eco', 'std'] }] : { models } }), COMPANY);
  assert.deepEqual(await prices([{ name: 'std' }, { name: 'eco' }]).jurorGrantModels('acme-pr-reviewer'), ['eco', 'std']);
  assert.deepEqual(await prices([{ name: 'std' }, mine]).jurorGrantModels('acme-rev'), ['std']);
  assert.deepEqual(await prices([{ name: 'std' }, { ...mine, scope: 'factory' }]).jurorGrantModels('acme-rev'), ['eco', 'std']);
});

test('the agents\' ids come from the company the install names', () => {
  assert.equal(roleAgentsFrom({}), null);
  assert.deepEqual(roleAgentsFrom({ ...COMPANY, PORTAL_CODY_AGENT_ID: 'my-coder' }), {
    chiefArchitect: 'acme-archie', finops: 'finley', conductor: 'acme-flow', coder: 'my-coder', reviewer: 'acme-rev', qa: 'acme-tessa', opsLeader: 'acme-thanos',
  });
});
