import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { COST_MODULE, finishRun, InMemoryChargeLedger } from '../../modules/cost/charges.ts';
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
const extra = { costCenter: 'CC-100' };
const productInput = { ...core, ...extra };

test('module on: a finished run is charged to the product cost center', async () => {
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  const product = await registry.register(core, 1, extra);
  const result = await finishRun(
    { runId: 'run-1', productId: product.productId, costUsd: 1.25 },
    { registry, ledger, modules: [COST_MODULE], now: () => '2026-12-20T00:00:00.000Z' },
  );
  assert.equal(result.charged, true);
  assert.equal(result.charge?.costCenter, 'CC-100');
  assert.equal(result.charge?.productId, 'widget-shop');
  assert.equal(result.charge?.costUsd, 1.25);
  assert.equal(result.charge?.biller, 'widget-shop');
  const charges = await ledger.listByCostCenter('CC-100');
  assert.equal(charges.length, 1);
  assert.equal(charges[0]?.runId, 'run-1');
  assert.equal(charges[0]?.costUsd, 1.25);
});

test('module off: a finished run is not charged', async () => {
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  const product = await registry.register(core, 1, extra);
  const result = await finishRun(
    { runId: 'run-2', productId: product.productId, costUsd: 4 },
    { registry, ledger, modules: [] },
  );
  assert.equal(result.charged, false);
  assert.equal(result.charge, null);
  assert.deepEqual(await ledger.listByCostCenter('CC-100'), []);
});

test('the same finished run is charged once', async () => {
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  const product = await registry.register(core, 1, extra);
  const deps = { registry, ledger, modules: [COST_MODULE] };
  await finishRun({ runId: 'run-3', productId: product.productId, costUsd: 2 }, deps);
  await finishRun({ runId: 'run-3', productId: product.productId, costUsd: 2 }, deps);
  assert.equal((await ledger.listByCostCenter('CC-100')).length, 1);
});

test('two products on one cost center keep separate charges by product and biller', async () => {
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  await registry.register(core, 1, extra);
  await registry.register({ ...core, name: 'Gadget Shop', repos: ['example-org/gadget-shop'] }, 1, extra);
  const deps = { registry, ledger, modules: [COST_MODULE] };
  await finishRun({ runId: 'run-a', productId: 'widget-shop', costUsd: 1 }, deps);
  await finishRun({ runId: 'run-b', productId: 'gadget-shop', costUsd: 3 }, deps);
  const charges = await ledger.listByCostCenter('CC-100');
  assert.equal(charges.length, 2);
  assert.deepEqual(charges.map((c) => [c.productId, c.biller, c.costUsd]), [
    ['widget-shop', 'widget-shop', 1],
    ['gadget-shop', 'gadget-shop', 3],
  ]);
});

test('HTTP: finish a run and read the cost center charges', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const registry = new InMemoryProductRegistry();
  const ledger = new InMemoryChargeLedger();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    fleet,
    charges: ledger,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(productInput) });
    assert.equal(reg.status, 201);
    const finished = await fetch(base + '/api/runs/finish', {
      method: 'POST',
      body: JSON.stringify({ runId: 'run-http-1', productId: 'widget-shop', costUsd: 2.5 }),
    });
    assert.equal(finished.status, 200);
    const body = (await finished.json()) as { charged: boolean; charge: { costCenter: string; costUsd: number; productId: string } };
    assert.equal(body.charged, true);
    assert.equal(body.charge.costCenter, 'CC-100');
    assert.equal(body.charge.productId, 'widget-shop');
    assert.equal(body.charge.costUsd, 2.5);
    const listed = await fetch(base + '/api/cost-centers/' + encodeURIComponent('CC-100') + '/charges');
    assert.equal(listed.status, 200);
    const charges = (await listed.json()) as { costCenter: string; charges: Array<{ runId: string; costUsd: number; productId: string }> };
    assert.equal(charges.costCenter, 'CC-100');
    assert.equal(charges.charges.length, 1);
    assert.equal(charges.charges[0]?.runId, 'run-http-1');
    assert.equal(charges.charges[0]?.costUsd, 2.5);
    assert.equal(charges.charges[0]?.productId, 'widget-shop');
  } finally {
    server.close();
  }
});
