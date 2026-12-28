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
import { resetModuleCache } from '../../harness/modules.ts';
import { startFleet } from '../../harness/fleet.ts';
import { InMemoryFactorySource, type RoleAgents } from '../../modules/cost/factory.ts';
import { InMemoryChargeLedger } from '../../modules/cost/charges.ts';
import { InMemoryBillingStore } from '../../modules/cost/billing.ts';
import { InMemoryEstimateStore } from '../../modules/cost/estimates.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat.po');

const product = {
  name: 'Widget Shop',
  repos: ['example-org/widget-shop'],
  techLead: 'tl.lee',
  pm: 'pat.po',
};

const roleAgents: RoleAgents = {
  chiefArchitect: 'example-archie',
  finops: 'example-finley',
  conductor: 'example-flow',
  coder: 'example-cody',
  reviewer: 'example-rev',
  qa: 'example-tessa',
};

function seedFactory(): InMemoryFactorySource {
  const factory = new InMemoryFactorySource();
  for (const [agentId, model] of [
    ['example-archie', 'model-architect'],
    ['example-finley', 'model-finops'],
    ['example-flow', 'model-flow'],
    ['example-cody', 'model-coder'],
    ['example-rev', 'model-rev'],
    ['example-tessa', 'model-rev'],
  ] as const) {
    factory.setAgent({ agentId, currentModel: model, approvedModels: [model] });
    factory.setCatalogPrice({ name: model, inputPerMTok: 1, outputPerMTok: 2, subscription: false });
  }
  factory.setJurorGrantModels(['model-rev']);
  return factory;
}

async function withPortal(
  fleet: Awaited<ReturnType<typeof startFleet>>,
  extra: Record<string, unknown>,
  fn: (base: string, cookie: string) => Promise<void>,
) {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    fleet,
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = await signIn(base);
  try { await fn(base, cookie); } finally { server.close(); }
}

test('module off: a product runs end to end with no estimate, billing approval or charge', async () => {
  resetModuleCache();
  const fleet = await startFleet({});
  assert.equal(fleet.costEnabled, false);
  assert.equal(fleet.modules.size, 0);

  await withPortal(fleet, {}, async (base, cookie) => {
    const html = await (await fetch(base + '/')).text();
    assert.doesNotMatch(html, /Cost center/);
    assert.doesNotMatch(html, /Biller/);

    const info = await (await fetch(base + '/api/fleet', { headers: { cookie } })).json() as {
      modules: string[];
      costEnabled: boolean;
      agents: Array<{ role: string }>;
    };
    assert.deepEqual(info.modules, []);
    assert.equal(info.costEnabled, false);
    assert.deepEqual(info.agents.map((a) => a.role), ['flow', 'cody', 'rev']);

    const registered = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(product) });
    assert.equal(registered.status, 201);
    const created = await registered.json() as { product: Record<string, unknown> };
    assert.equal('costCenter' in created.product, false);
    assert.equal('billing' in created.product, false);
    assert.equal('estimate' in created.product, false);

    const shown = await (await fetch(base + '/api/products/widget-shop')).json() as Record<string, unknown>;
    assert.equal(shown.productId, 'widget-shop');
    assert.equal('costCenter' in shown, false);
    assert.equal('billing' in shown, false);
    assert.equal('costs' in shown, false);
    assert.equal('estimate' in shown, false);
    assert.equal('work' in shown, false);

    const estimate = await fetch(base + '/api/products/widget-shop/estimates', {
      method: 'POST',
      body: JSON.stringify({ stories: 1 }),
    });
    assert.equal(estimate.status, 404);

    const billing = await fetch(base + '/api/products/widget-shop/billing/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    assert.equal(billing.status, 404);

    const activated = await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    assert.equal(activated.status, 200);
    const activatedBody = await activated.json() as { billing: unknown };
    assert.equal(activatedBody.billing, null);

    const started = await fetch(base + '/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-off-1', productId: 'widget-shop' }),
    });
    assert.equal(started.status, 200);

    const finished = await fetch(base + '/api/runs/finish', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-off-1', productId: 'widget-shop', costUsd: 2.5 }),
    });
    assert.equal(finished.status, 200);
    const finishedBody = await finished.json() as { charged: boolean; charge: unknown };
    assert.equal(finishedBody.charged, false);
    assert.equal(finishedBody.charge, null);

    const charges = await fetch(base + '/api/cost-centers/CC-100/charges');
    assert.equal(charges.status, 404);
    const costs = await fetch(base + '/api/products/widget-shop/costs');
    assert.equal(costs.status, 404);
  });
});

test('module on: estimate, billing approval and charge appear for the same product run', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const factory = seedFactory();
  await withPortal(fleet, {
    factory,
    roleAgents,
    charges: new InMemoryChargeLedger(),
    billing: new InMemoryBillingStore(),
    estimates: new InMemoryEstimateStore(),
  }, async (base, cookie) => {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /Cost center/);

    const info = await (await fetch(base + '/api/fleet', { headers: { cookie } })).json() as {
      costEnabled: boolean;
      agents: Array<{ role: string }>;
    };
    assert.equal(info.costEnabled, true);
    assert.equal(info.agents.some((a) => a.role === 'finops'), true);

    const registered = await fetch(base + '/api/products', {
      method: 'POST',
      body: JSON.stringify({ ...product, costCenter: 'CC-100', costCenterOwner: 'casey.owner' }),
    });
    assert.equal(registered.status, 201);

    const asked = await fetch(base + '/api/products/widget-shop/estimates', {
      method: 'POST',
      body: JSON.stringify({ stories: 1 }),
    });
    assert.equal(asked.status, 200);
    const estimate = await asked.json() as { estimateId: string; totalExpectedUsd: number };
    assert.ok(estimate.estimateId);
    assert.ok(estimate.totalExpectedUsd > 0);

    const blocked = await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    assert.equal(blocked.status, 409);

    const approved = await fetch(base + '/api/products/widget-shop/billing/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    assert.equal(approved.status, 200);

    const activated = await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    assert.equal(activated.status, 200);

    const started = await fetch(base + '/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-on-1', productId: 'widget-shop' }),
    });
    assert.equal(started.status, 200);

    const finished = await fetch(base + '/api/runs/finish', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-on-1', productId: 'widget-shop', costUsd: 2.5 }),
    });
    assert.equal(finished.status, 200);
    const finishedBody = await finished.json() as { charged: boolean; charge: { costCenter: string } };
    assert.equal(finishedBody.charged, true);
    assert.equal(finishedBody.charge.costCenter, 'CC-100');

    const costs = await (await fetch(base + '/api/products/widget-shop/costs')).json() as {
      billing: { status: string } | null;
      estimate: { estimateId: string } | null;
      costs: Array<{ runId: string; status: string }>;
    };
    assert.equal(costs.billing?.status, 'approved');
    assert.equal(costs.estimate?.estimateId, estimate.estimateId);
    assert.equal(costs.costs[0]?.runId, 'run-on-1');
    assert.equal(costs.costs[0]?.status, 'pending');
  });
});
