import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { ProductRegistry } from '../../access/interface.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemorySmallWorkStore } from '../src/triage/store.ts';
import { DEFAULT_FALLBACK_PRODUCT_ID, resolveProductForRepo, submitSmallWork, SmallWorkError } from '../src/triage/triage.ts';

const product = { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po' };

test('triage records the product that owns the repo', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const recorded = await submitSmallWork(
    { registry, store, newId: () => 'req-1' },
    { repo: 'Example-Org/Widget-Shop', title: 'Fix the checkout button' },
  );
  assert.equal(recorded.productId, 'widget-shop');
  assert.equal(recorded.productSource, 'registered');
  assert.equal(recorded.status, 'triaged');
  assert.deepEqual(await store.get('req-1'), recorded);
});

test('a repo in no registered product resolves to the fallback product', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const recorded = await submitSmallWork(
    { registry, store, newId: () => 'req-2' },
    { repo: 'example-org/unclaimed', title: 'Fix a typo' },
  );
  assert.equal(recorded.productId, DEFAULT_FALLBACK_PRODUCT_ID);
  assert.equal(recorded.productSource, 'fallback');
});

test('an unavailable lookup records nothing', async () => {
  const registry: ProductRegistry = {
    productForRepo: async () => { throw new Error('registry down'); },
  };
  const store = new InMemorySmallWorkStore();
  await assert.rejects(
    () => submitSmallWork({ registry, store }, { repo: 'example-org/widget-shop', title: 'Fix it' }),
    (err: unknown) => err instanceof SmallWorkError && err.code === 'lookup_unavailable',
  );
  assert.equal((await store.list()).length, 0);
  await assert.rejects(
    () => resolveProductForRepo(registry, 'example-org/widget-shop'),
    (err: unknown) => err instanceof SmallWorkError && err.code === 'lookup_unavailable',
  );
});

test('submit rejects a missing repo or title and secret-shaped text', async () => {
  const registry = new InMemoryProductRegistry();
  const store = new InMemorySmallWorkStore();
  await assert.rejects(
    () => submitSmallWork({ registry, store }, { title: 'No repo' }),
    /request_invalid/,
  );
  await assert.rejects(
    () => submitSmallWork({ registry, store }, { repo: 'example-org/widget-shop', title: 'x', body: 'AKIA' + 'A'.repeat(16) }),
    /secret_rejected/,
  );
  assert.equal((await store.list()).length, 0);
});

test('HTTP: one-story request enters triage and the recorded product can be read back', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    smallWork: store,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const owned = await fetch(base + '/api/small-work', {
      method: 'POST',
      body: JSON.stringify({ repo: 'example-org/widget-shop', title: 'Fix the checkout button' }),
    });
    assert.equal(owned.status, 201);
    const ownedBody = (await owned.json()) as { id: string; productId: string; productSource: string; status: string };
    assert.equal(ownedBody.productId, 'widget-shop');
    assert.equal(ownedBody.productSource, 'registered');
    assert.equal(ownedBody.status, 'triaged');
    const read = await fetch(base + '/api/small-work/' + ownedBody.id);
    assert.equal(read.status, 200);
    const readBody = (await read.json()) as { productId: string };
    assert.equal(readBody.productId, 'widget-shop');

    const fallback = await fetch(base + '/api/small-work', {
      method: 'POST',
      body: JSON.stringify({ repo: 'example-org/orphan-repo', title: 'Fix a typo' }),
    });
    assert.equal(fallback.status, 201);
    const fallbackBody = (await fallback.json()) as { productId: string; productSource: string };
    assert.equal(fallbackBody.productId, 'fallback');
    assert.equal(fallbackBody.productSource, 'fallback');
  } finally {
    server.close();
  }
});

test('HTTP: lookup unavailable returns 503 and records nothing', async () => {
  const registry = new InMemoryProductRegistry();
  const down: ProductRegistry = {
    productForRepo: async () => { throw new Error('registry down'); },
  };
  const store = new InMemorySmallWorkStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    smallWork: store,
    productLookup: down,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await fetch(base + '/api/small-work', {
      method: 'POST',
      body: JSON.stringify({ repo: 'example-org/widget-shop', title: 'Fix it' }),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'lookup_unavailable');
    assert.equal((await store.list()).length, 0);
  } finally {
    server.close();
  }
});
