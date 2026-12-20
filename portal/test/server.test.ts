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
    const byRepo = await fetch(base + '/api/repos/example-org/widget-shop');
    assert.equal(byRepo.status, 200);
    const settings = (await byRepo.json()) as { productId: string; version: number; resolved: { review: { juror_count: number } } };
    assert.equal(settings.productId, 'widget-shop');
    assert.equal(settings.version, 1);
    assert.equal(settings.resolved.review.juror_count, 0);
    const missing = await fetch(base + '/api/repos/example-org/other');
    assert.equal(missing.status, 404);
  } finally { server.close(); }
});
