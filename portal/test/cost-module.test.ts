import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { resetModuleCache } from '../../harness/modules.ts';
import { presentProduct, startFleet } from '../../harness/fleet.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat.po');

const product = { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl', pm: 'pm' };

// GET /api/fleet needs a signed-in session.
async function signedInFleet(base: string): Promise<Response> {
  const login = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal: 'pat.po', returnTo: '/ui/setup' }), redirect: 'manual',
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  return fetch(base + '/api/fleet', { headers: { cookie } });
}

async function withPortal(fleet: Awaited<ReturnType<typeof startFleet>>, fn: (base: string) => Promise<void>) {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    fleet,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await fn(base); } finally { server.close(); }
}

test('given the cost module not listed, when the fleet starts, no cost code loads and product fields stay absent', async () => {
  resetModuleCache();
  const fleet = await startFleet({});
  assert.equal(fleet.costEnabled, false);
  assert.equal(fleet.modules.has('cost'), false);
  await withPortal(fleet, async (base) => {
    const html = await (await fetch(base + '/')).text();
    assert.doesNotMatch(html, /Cost center/);
    assert.doesNotMatch(html, /Biller/);
    const fleetInfo = await (await signedInFleet(base)).json() as { modules: string[]; costEnabled: boolean; agents: Array<{ role: string }> };
    assert.deepEqual(fleetInfo.modules, []);
    assert.equal(fleetInfo.costEnabled, false);
    assert.equal(fleetInfo.agents.some((a) => a.role === 'finops'), false);
    const refused = await fetch(base + '/api/products', {
      method: 'POST',
      body: JSON.stringify({ ...product, costCenter: 'CC-1', biller: 'widget-shop' }),
    });
    assert.equal(refused.status, 400);
    const refusedBody = await refused.json() as { errors: string[] };
    assert.match(refusedBody.errors.join('\n'), /cost module/);
    const saved = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify(product) });
    assert.equal(saved.status, 201);
    const created = await saved.json() as { product: Record<string, unknown> };
    assert.equal('costCenter' in created.product, false);
    assert.equal('biller' in created.product, false);
    const shown = await (await fetch(base + '/api/products/widget-shop')).json() as Record<string, unknown>;
    assert.equal('costCenter' in shown, false);
    assert.equal('biller' in shown, false);
  });
});

test('given the cost module listed, when the portal shows a product, it has cost center and biller fields', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  assert.equal(fleet.costEnabled, true);
  assert.equal(fleet.modules.get('cost')?.name, 'cost');
  await withPortal(fleet, async (base) => {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /Cost center/);
    assert.match(html, /Biller/);
    assert.equal(html.split(`name="costCenterOwner"`).length - 1, 1, "cost center owner input appears once");
    assert.equal(html.split(`name="costCenter"`).length - 1, 1);
    assert.equal(html.split(`name="biller"`).length - 1, 1);
    const saved = await fetch(base + '/api/products', {
      method: 'POST',
      body: JSON.stringify({ ...product, costCenter: 'CC-100', biller: 'widget-shop' }),
    });
    assert.equal(saved.status, 201);
    const created = await saved.json() as { product: { costCenter: string; biller: string } };
    assert.equal(created.product.costCenter, 'CC-100');
    assert.equal(created.product.biller, 'widget-shop');
    const shown = await (await fetch(base + '/api/products/widget-shop')).json() as { costCenter: string; biller: string };
    assert.equal(shown.costCenter, 'CC-100');
    assert.equal(shown.biller, 'widget-shop');
  });
});

test('with the module on, omitted cost fields still appear on the product record', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const registry = new InMemoryProductRegistry();
  const stored = await registry.register(product);
  const shown = presentProduct(fleet, stored as unknown as Record<string, unknown>);
  assert.equal(shown.costCenter, null);
  assert.equal(shown.biller, null);
});
