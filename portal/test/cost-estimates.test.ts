import { test } from 'node:test';

async function signIn(base: string, principal = 'pat.po') {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { COST_MODULE, finishRun, InMemoryChargeLedger } from '../../modules/cost/charges.ts';
import {
  activateProduct,
  approveBilling,
  approveCost,
  InMemoryBillingStore,
  noteChargeForApproval,
  startWork,
} from '../../modules/cost/billing.ts';
import { InMemoryFactorySource, type RoleAgents } from '../../modules/cost/factory.ts';
import { askFinleyEstimate, EstimateError, InMemoryEstimateStore } from '../../modules/cost/estimates.ts';
import { resetModuleCache } from '../../harness/modules.ts';
import { startFleet } from '../../harness/fleet.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat.po');

const core = {
  name: 'Widget Shop',
  repos: ['example-org/widget-shop'],
  techLead: 'tl.lee',
  pm: 'pat.po',
};
const extra = { costCenter: 'CC-100', costCenterOwner: 'casey.owner' };
const productInput = { ...core, ...extra };

async function registerCostProduct(registry: InMemoryProductRegistry) {
  return registry.register(core, 1, extra);
}

const roleAgents: RoleAgents = {
  chiefArchitect: 'example-archie',
  finops: 'example-finley',
  conductor: 'example-flow',
  coder: 'example-cody',
  reviewer: 'example-rev',
  qa: 'example-tessa',
  opsLeader: 'example-thanos',
};

function seedFactory(): InMemoryFactorySource {
  const factory = new InMemoryFactorySource();
  const agents: Array<[string, string]> = [
    ['example-archie', 'model-architect'],
    ['example-finley', 'model-finops'],
    ['example-flow', 'model-flow'],
    ['example-cody', 'model-coder'],
    ['example-rev', 'model-rev'],
    ['example-tessa', 'model-rev'],
    ['example-thanos', 'model-ops'],
  ];
  for (const [agentId, model] of agents) {
    factory.setAgent({ agentId, currentModel: model, approvedModels: [model] });
    factory.setLedgerModel(agentId, model);
  }
  factory.setCatalogPrice({ name: 'model-architect', inputPerMTok: 3, outputPerMTok: 15, subscription: false });
  factory.setCatalogPrice({ name: 'model-finops', inputPerMTok: 1, outputPerMTok: 5, subscription: false });
  factory.setCatalogPrice({ name: 'model-flow', inputPerMTok: 0.5, outputPerMTok: 1.2, subscription: false });
  factory.setCatalogPrice({ name: 'model-coder', inputPerMTok: 0.15, outputPerMTok: 0.6, subscription: false });
  factory.setCatalogPrice({ name: 'model-coder-premium', inputPerMTok: 3, outputPerMTok: 15, subscription: false });
  factory.setCatalogPrice({ name: 'model-rev', inputPerMTok: 1, outputPerMTok: 5, subscription: false });
  factory.setCatalogPrice({ name: 'model-ops', inputPerMTok: 1, outputPerMTok: 5, subscription: false });
  factory.setCatalogPrice({ name: 'model-juror-a', inputPerMTok: 1, outputPerMTok: 3.2, subscription: false });
  factory.setCatalogPrice({ name: 'model-juror-sub', inputPerMTok: 0, outputPerMTok: 0, subscription: true });
  factory.setCatalogPrice({ name: 'model-unpriced', inputPerMTok: 1, outputPerMTok: 1, subscription: false });
  factory.setJurorGrantModels(['model-juror-a', 'model-juror-sub', 'model-rev']);
  return factory;
}

function estimateDeps(registry: InMemoryProductRegistry, factory: InMemoryFactorySource, store = new InMemoryEstimateStore()) {
  return {
    registry,
    factory,
    roleAgents,
    store,
    modules: [COST_MODULE],
    now: () => '2026-12-20T00:00:00.000Z',
    nextId: () => 'est-1',
  };
}

test('Finley estimate uses each agent live factory model and catalog prices, and names sources', async () => {
  const registry = new InMemoryProductRegistry();
  const product = await registerCostProduct(registry);
  const factory = seedFactory();
  const estimate = await askFinleyEstimate({ productId: product.productId, stories: 2 }, estimateDeps(registry, factory));

  const byRole = Object.fromEntries(estimate.roles.map((r) => [r.role, r]));
  assert.equal(byRole.chiefArchitect?.model, 'model-architect');
  assert.equal(byRole.finops?.model, 'model-finops');
  assert.equal(byRole.conductor?.model, 'model-flow');
  assert.equal(byRole.coder?.model, 'model-coder');
  assert.equal(byRole.reviewer?.model, 'model-rev');
  assert.equal(byRole['juror-1']?.model, 'model-juror-a');
  assert.equal(byRole['juror-2']?.model, 'model-juror-sub');
  assert.equal(byRole['juror-3']?.model, 'model-rev');

  for (const row of estimate.roles) {
    assert.match(row.sources.modelSource, /live factory configuration|juror models Rev picks/);
    assert.match(row.sources.priceSource, /factory model list/);
    assert.ok(row.sources.ledgerSource.length > 0);
  }
  assert.equal(byRole['juror-2']?.cost_usd, 0);
  assert.ok(estimate.totalExpectedUsd > 0);
  assert.match(estimate.summary, /expected/);
});

test('changing an agent configured model changes the estimate', async () => {
  const registry = new InMemoryProductRegistry();
  const product = await registerCostProduct(registry);
  const factory = seedFactory();
  const store = new InMemoryEstimateStore();
  const first = await askFinleyEstimate({ productId: product.productId, stories: 2 }, estimateDeps(registry, factory, store));
  factory.setAgentModel('example-cody', 'model-coder-premium');
  factory.setLedgerModel('example-cody', 'model-coder-premium');
  const deps = estimateDeps(registry, factory, store);
  deps.nextId = () => 'est-2';
  const second = await askFinleyEstimate({ productId: product.productId, stories: 2 }, deps);
  const firstCoder = first.roles.find((r) => r.role === 'coder');
  const secondCoder = second.roles.find((r) => r.role === 'coder');
  assert.equal(firstCoder?.model, 'model-coder');
  assert.equal(secondCoder?.model, 'model-coder-premium');
  assert.notEqual(first.totalExpectedUsd, second.totalExpectedUsd);
  assert.ok(second.totalExpectedUsd > first.totalExpectedUsd);
});

test('a model with no price fails the estimate and names the model', async () => {
  const registry = new InMemoryProductRegistry();
  const product = await registerCostProduct(registry);
  const factory = seedFactory();
  factory.setAgentModel('example-cody', 'model-unpriced');
  factory.removeCatalogPrice('model-unpriced');
  await assert.rejects(
    askFinleyEstimate({ productId: product.productId, stories: 1 }, estimateDeps(registry, factory)),
    (err: unknown) => {
      assert.ok(err instanceof EstimateError);
      assert.equal(err.code, 'model_unpriced');
      assert.equal(err.model, 'model-unpriced');
      assert.match(err.message, /model-unpriced/);
      return true;
    },
  );
});

test('subscription price of $0 counts as $0 and does not fail', async () => {
  const registry = new InMemoryProductRegistry();
  const product = await registerCostProduct(registry);
  const factory = seedFactory();
  factory.setAgentModel('example-cody', 'model-juror-sub');
  factory.setLedgerModel('example-cody', 'model-juror-sub');
  const estimate = await askFinleyEstimate({ productId: product.productId, stories: 1 }, estimateDeps(registry, factory));
  const coder = estimate.roles.find((r) => r.role === 'coder');
  assert.equal(coder?.model, 'model-juror-sub');
  assert.equal(coder?.cost_usd, 0);
});

test('estimates feed the cost approval the team signs off', async () => {
  const registry = new InMemoryProductRegistry();
  const billing = new InMemoryBillingStore();
  const ledger = new InMemoryChargeLedger();
  const estimates = new InMemoryEstimateStore();
  const factory = seedFactory();
  const product = await registerCostProduct(registry);
  const billDeps = { registry, store: billing, modules: [COST_MODULE], now: () => '2026-12-20T00:00:00.000Z' };
  await approveBilling({ productId: product.productId, approvedBy: 'pat.po' }, billDeps);
  await activateProduct({ productId: product.productId }, billDeps);
  const estimate = await askFinleyEstimate(
    { productId: product.productId, stories: 2 },
    estimateDeps(registry, factory, estimates),
  );
  await startWork({ runId: 'run-est-1', productId: product.productId }, billDeps);
  const finished = await finishRun(
    { runId: 'run-est-1', productId: product.productId, costUsd: 2.5 },
    { registry, ledger, modules: [COST_MODULE], now: () => '2026-12-20T00:00:00.000Z' },
  );
  const pending = await noteChargeForApproval(finished.charge!, {
    ...billDeps,
    estimate: { estimateId: estimate.estimateId, totalExpectedUsd: estimate.totalExpectedUsd },
  });
  assert.equal(pending?.estimateId, estimate.estimateId);
  assert.equal(pending?.estimateUsd, estimate.totalExpectedUsd);
  const approved = await approveCost(
    { productId: product.productId, runId: 'run-est-1', approvedBy: 'pat.po' },
    { ...billDeps, estimate: { estimateId: estimate.estimateId, totalExpectedUsd: estimate.totalExpectedUsd } },
  );
  assert.equal(approved.status, 'approved');
  assert.equal(approved.estimateId, 'est-1');
  assert.equal(approved.estimateUsd, estimate.totalExpectedUsd);
});

test('HTTP: ask Finley, change a model, then fail when a price is missing', async () => {
  const registry = new InMemoryProductRegistry();
  const factory = seedFactory();
  const estimates = new InMemoryEstimateStore();
  const billing = new InMemoryBillingStore();
  const ledger = new InMemoryChargeLedger();
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    fleet,
    charges: ledger,
    billing,
    estimates,
    factory,
    roleAgents,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = await signIn(base);
  try {
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(productInput) });
    assert.equal(reg.status, 201);

    const asked = await fetch(base + '/api/products/widget-shop/estimates', {
      method: 'POST',
      body: JSON.stringify({ stories: 2 }),
    });
    assert.equal(asked.status, 200);
    const first = (await asked.json()) as {
      estimateId: string;
      totalExpectedUsd: number;
      roles: Array<{ role: string; model: string; sources: { modelSource: string; priceSource: string } }>;
    };
    const coder = first.roles.find((r) => r.role === 'coder');
    assert.equal(coder?.model, 'model-coder');
    assert.match(coder?.sources.modelSource ?? '', /live factory configuration/);
    assert.match(coder?.sources.priceSource ?? '', /factory model list/);

    factory.setAgentModel('example-cody', 'model-coder-premium');
    factory.setLedgerModel('example-cody', 'model-coder-premium');
    const changed = await fetch(base + '/api/products/widget-shop/estimates', {
      method: 'POST',
      body: JSON.stringify({ stories: 2 }),
    });
    assert.equal(changed.status, 200);
    const second = (await changed.json()) as { totalExpectedUsd: number; roles: Array<{ role: string; model: string }> };
    assert.equal(second.roles.find((r) => r.role === 'coder')?.model, 'model-coder-premium');
    assert.notEqual(second.totalExpectedUsd, first.totalExpectedUsd);

    await fetch(base + '/api/products/widget-shop/billing/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    await fetch(base + '/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-est-1', productId: 'widget-shop' }),
    });
    await fetch(base + '/api/runs/finish', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-est-1', productId: 'widget-shop', costUsd: 3 }),
    });
    const costs = (await (await fetch(base + '/api/products/widget-shop/costs')).json()) as {
      estimate: { estimateId: string; totalExpectedUsd: number } | null;
      costs: Array<{ runId: string; estimateId: string | null; estimateUsd: number | null }>;
    };
    assert.equal(costs.estimate?.totalExpectedUsd, second.totalExpectedUsd);
    assert.equal(costs.costs[0]?.estimateUsd, second.totalExpectedUsd);

    const approved = await fetch(base + '/api/products/widget-shop/costs/run-http-est-1/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    assert.equal(approved.status, 200);
    const approvedBody = (await approved.json()) as { status: string; estimateUsd: number | null };
    assert.equal(approvedBody.status, 'approved');
    assert.equal(approvedBody.estimateUsd, second.totalExpectedUsd);

    factory.setAgentModel('example-cody', 'model-unpriced');
    factory.removeCatalogPrice('model-unpriced');
    const failed = await fetch(base + '/api/products/widget-shop/estimates', {
      method: 'POST',
      body: JSON.stringify({ stories: 2 }),
    });
    assert.equal(failed.status, 400);
    const failBody = (await failed.json()) as { error: string; errors: string[] };
    assert.equal(failBody.error, 'model_unpriced');
    assert.match(failBody.errors.join(' '), /model-unpriced/);
  } finally {
    server.close();
  }
});
