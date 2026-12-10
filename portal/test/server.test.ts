import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';

test('register, configure, links and checks over HTTP', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /Cost center/);
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl', pm: 'pm' }) });
    assert.equal(reg.status, 201);
    const out = (await reg.json()) as { installLinks: Array<{ url: string }> };
    assert.equal(out.installLinks.length, 3);
    const bad = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'x' }) });
    assert.equal(bad.status, 400);
    const put = await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', body: JSON.stringify({ review: { juror_count: 0 } }) });
    assert.equal(put.status, 200);
    const cfg = (await (await fetch(base + '/api/products/widget-shop/config')).json()) as { version: number; resolved: { review: { juror_count: number } } };
    assert.equal(cfg.version, 1);
    assert.equal(cfg.resolved.review.juror_count, 0);
    const secret = await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', body: JSON.stringify({ dor: { template: 'AKIA' + 'A'.repeat(16) } }) });
    assert.equal(secret.status, 400);
    const checks = (await (await fetch(base + '/api/products/widget-shop/checks')).json()) as Array<{ allGreen: boolean }>;
    assert.equal(checks[0]?.allGreen, false);

    const mapOk = await fetch(base + '/api/products/widget-shop/epic-map', {
      method: 'POST',
      body: JSON.stringify({
        epic: {
          title: 'Order tracking',
          stories: ['#1', '#2', '#3'],
          slices: [
            { id: 'S1', title: 'Core API', demo: 'GET /orders returns 200 with order list.', stories: ['#1'] },
            { id: 'S2', title: 'Filter UI', demo: 'Customer selects status on /account and sees filtered rows.', stories: ['#2'] },
            { id: 'S3', title: 'Track page', demo: 'Customer opens /track and sees carrier checkpoints.', stories: ['#3'] },
          ],
        },
        stories: [
          { id: '#1', size_hours: 2, status: 'planned' },
          { id: '#2', size_hours: 2, dependencies: ['#1'], status: 'planned' },
          { id: '#3', size_hours: 2, status: 'planned' },
        ],
      }),
    });
    assert.equal(mapOk.status, 200);
    const mapBody = (await mapOk.json()) as { min_sprints: number; markdown: string };
    assert.equal(mapBody.min_sprints, 2);
    assert.match(mapBody.markdown, /<!-- fleet-epic-map:start -->/);

    const mapCycle = await fetch(base + '/api/products/widget-shop/epic-map', {
      method: 'POST',
      body: JSON.stringify({
        epic: {
          title: 'Cycle',
          stories: ['#1', '#2'],
          slices: [
            { id: 'S1', title: 'One', demo: 'Page shows #1 items.', stories: ['#1'], depends_on: ['S2'] },
            { id: 'S2', title: 'Two', demo: 'Page shows #2 items.', stories: ['#2'], depends_on: ['S1'] },
          ],
        },
      }),
    });
    assert.equal(mapCycle.status, 400);

    const mapSecret = await fetch(base + '/api/products/widget-shop/epic-map', {
      method: 'POST',
      body: JSON.stringify({
        epic: {
          title: 'Secret',
          stories: ['#1'],
          slices: [{ id: 'S1', title: 'Leak', demo: `Displays AKIA${'A'.repeat(16)} on /home`, stories: ['#1'] }],
        },
      }),
    });
    assert.equal(mapSecret.status, 400);
  } finally { server.close(); }
});
