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
  requestBilling,
  startWork,
  withdrawBilling,
} from '../../modules/cost/billing.ts';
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

async function registerCostProduct(registry: InMemoryProductRegistry, owner = extra.costCenterOwner) {
  return registry.register(core, 1, { ...extra, costCenterOwner: owner });
}

function depsFor(registry: InMemoryProductRegistry, store: InMemoryBillingStore, modules: string[] = [COST_MODULE]) {
  return { registry, store, modules, now: () => '2026-12-20T00:00:00.000Z' };
}

test('module on: activation is refused until billing on the cost center is approved', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryBillingStore();
  const product = await registerCostProduct(registry);
  const deps = depsFor(registry, store);
  await requestBilling({ productId: product.productId, requestedBy: product.pm }, deps);
  await assert.rejects(activateProduct({ productId: product.productId }, deps), /billing_not_approved/);
  const refused = await store.getWork(product.productId);
  assert.equal(refused.active, false);
  assert.equal(refused.lastRefusal?.code, 'billing_not_approved');
  await approveBilling({ productId: product.productId, approvedBy: 'pat.po' }, deps);
  const activated = await activateProduct({ productId: product.productId }, deps);
  assert.equal(activated.work.active, true);
  assert.equal(activated.billing?.status, 'approved');
  assert.equal(activated.billing?.costCenter, 'CC-100');
});

test('module on: work starts only with approved billing, and withdrawn billing is reported on the product', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryBillingStore();
  const product = await registerCostProduct(registry);
  const deps = depsFor(registry, store);
  await requestBilling({ productId: product.productId, requestedBy: product.pm }, deps);
  await approveBilling({ productId: product.productId, approvedBy: product.pm }, deps);
  await activateProduct({ productId: product.productId }, deps);
  const started = await startWork({ runId: 'run-start-1', productId: product.productId }, deps);
  assert.equal(started.run.runId, 'run-start-1');
  await withdrawBilling({ productId: product.productId, withdrawnBy: 'casey.owner' }, deps);
  await assert.rejects(startWork({ runId: 'run-start-2', productId: product.productId }, deps), /billing_withdrawn/);
  const view = await store.getWork(product.productId);
  assert.equal(view.lastRefusal?.code, 'billing_withdrawn');
  assert.match(view.lastRefusal?.reason ?? '', /CC-100/);
});

test('product owner who is also the cost-center owner gets billing auto-approved', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryBillingStore();
  const product = await registerCostProduct(registry, 'pat.po');
  const deps = depsFor(registry, store);
  const billing = await requestBilling({ productId: product.productId, requestedBy: product.pm }, deps);
  assert.equal(billing?.status, 'approved');
  assert.equal(billing?.autoApproved, true);
  assert.equal(billing?.costCenter, 'CC-100');
  const activated = await activateProduct({ productId: product.productId }, deps);
  assert.equal(activated.work.active, true);
});

test('module off: a product activates and starts work with no billing step', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryBillingStore();
  const product = await registerCostProduct(registry);
  const deps = depsFor(registry, store, []);
  const billing = await requestBilling({ productId: product.productId, requestedBy: product.pm }, deps);
  assert.equal(billing, null);
  const activated = await activateProduct({ productId: product.productId }, deps);
  assert.equal(activated.work.active, true);
  const started = await startWork({ runId: 'run-off-1', productId: product.productId }, deps);
  assert.equal(started.run.productId, 'widget-shop');
  assert.equal(started.billing, null);
});

test('team approves a cost after the charge lands on the product cost center', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryBillingStore();
  const ledger = new InMemoryChargeLedger();
  const product = await registerCostProduct(registry);
  const deps = depsFor(registry, store);
  await approveBilling({ productId: product.productId, approvedBy: 'tl.lee' }, deps);
  await activateProduct({ productId: product.productId }, deps);
  await startWork({ runId: 'run-cost-1', productId: product.productId }, deps);
  const finished = await finishRun(
    { runId: 'run-cost-1', productId: product.productId, costUsd: 2.5 },
    { registry, ledger, modules: [COST_MODULE], now: () => '2026-12-20T00:00:00.000Z' },
  );
  assert.equal(finished.charge?.costCenter, 'CC-100');
  const pending = await noteChargeForApproval(finished.charge!, deps);
  assert.equal(pending?.status, 'pending');
  assert.equal(pending?.costCenter, 'CC-100');
  const approved = await approveCost({ productId: product.productId, runId: 'run-cost-1', approvedBy: 'pat.po' }, deps);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approvedBy, 'pat.po');
  assert.equal(approved.costUsd, 2.5);
});

test('HTTP: activate and start only after billing approval; team approves the landed cost', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  const billing = new InMemoryBillingStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    fleet,
    charges: ledger,
    billing,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = await signIn(base);
  try {
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(productInput) });
    assert.equal(reg.status, 201);

    const blocked = await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    assert.equal(blocked.status, 409);
    const blockedBody = (await blocked.json()) as { error: string; report: { code: string } };
    assert.equal(blockedBody.error, 'billing_not_approved');
    assert.equal(blockedBody.report.code, 'billing_not_approved');

    const approved = await fetch(base + '/api/products/widget-shop/billing/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    assert.equal(approved.status, 200);
    const billingBody = (await approved.json()) as { status: string; costCenter: string };
    assert.equal(billingBody.status, 'approved');
    assert.equal(billingBody.costCenter, 'CC-100');

    const activated = await fetch(base + '/api/products/widget-shop/activate', { method: 'POST', body: '{}' });
    assert.equal(activated.status, 200);

    const started = await fetch(base + '/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-bill-1', productId: 'widget-shop' }),
    });
    assert.equal(started.status, 200);

    const finished = await fetch(base + '/api/runs/finish', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-bill-1', productId: 'widget-shop', costUsd: 4 }),
    });
    assert.equal(finished.status, 200);
    const listed = await fetch(base + '/api/cost-centers/' + encodeURIComponent('CC-100') + '/charges');
    const charges = (await listed.json()) as { charges: Array<{ runId: string; costCenter: string; costUsd: number }> };
    assert.equal(charges.charges[0]?.runId, 'run-http-bill-1');
    assert.equal(charges.charges[0]?.costCenter, 'CC-100');
    assert.equal(charges.charges[0]?.costUsd, 4);

    const costs = (await (await fetch(base + '/api/products/widget-shop/costs')).json()) as {
      costs: Array<{ runId: string; status: string; costCenter: string }>;
    };
    assert.equal(costs.costs[0]?.status, 'pending');
    assert.equal(costs.costs[0]?.costCenter, 'CC-100');

    const costApproved = await fetch(base + '/api/products/widget-shop/costs/run-http-bill-1/approve', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ approvedBy: 'pat.po' }),
    });
    assert.equal(costApproved.status, 200);
    const costBody = (await costApproved.json()) as { status: string; approvedBy: string };
    assert.equal(costBody.status, 'approved');
    assert.equal(costBody.approvedBy, 'pat.po');

    const withdrawn = await fetch(base + '/api/products/widget-shop/billing/withdraw', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ withdrawnBy: 'casey.owner' }),
    });
    assert.equal(withdrawn.status, 200);
    const startBlocked = await fetch(base + '/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-bill-2', productId: 'widget-shop' }),
    });
    assert.equal(startBlocked.status, 409);
    const startBody = (await startBlocked.json()) as { error: string; report: { productId: string; code: string } };
    assert.equal(startBody.error, 'billing_withdrawn');
    assert.equal(startBody.report.productId, 'widget-shop');
    const productView = (await (await fetch(base + '/api/products/widget-shop')).json()) as {
      work: { lastRefusal: { code: string } | null };
    };
    assert.equal(productView.work.lastRefusal?.code, 'billing_withdrawn');
  } finally {
    server.close();
  }
});

test('HTTP: billing and cost approvals need a signed-in session and record the signed-in person, not a name in the body', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    fleet,
    charges: new InMemoryChargeLedger(),
    billing: new InMemoryBillingStore(),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(productInput) });
    assert.equal(reg.status, 201);
    for (const path of ['/api/products/widget-shop/billing/approve', '/api/products/widget-shop/billing/withdraw', '/api/products/widget-shop/costs/run-x/approve']) {
      const anon = await globalThis.fetch(base + path, { method: 'POST', body: JSON.stringify({ approvedBy: 'someone.else', withdrawnBy: 'someone.else' }) });
      assert.equal(anon.status, 401, path);
    }
    const cookie = await signIn(base, 'casey.owner');
    const approved = await fetch(base + '/api/products/widget-shop/billing/approve', {
      method: 'POST', headers: { cookie }, body: JSON.stringify({ approvedBy: 'someone.else' }),
    });
    assert.equal(approved.status, 200);
    const body = (await approved.json()) as { status: string; approvedBy: string };
    assert.equal(body.status, 'approved');
    assert.equal(body.approvedBy, 'casey.owner');
  } finally {
    server.close();
  }
});
