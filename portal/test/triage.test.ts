import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { ProductRegistry } from '../../access/interface.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemorySmallWorkStore } from '../src/triage/store.ts';
import { DEFAULT_FALLBACK_PRODUCT_ID, recordSizeCheck, resolveProductForRepo, submitSmallWork, SmallWorkError } from '../src/triage/triage.ts';
import { checkSize, fitsOneStory, sizeOf } from '../src/triage/size.ts';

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
  assert.equal(recorded.inBacklog, true);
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
    assert.equal((ownedBody as { inBacklog?: boolean }).inBacklog, true);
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

test('size table: S and M fit one story; L, XL, and a split suggestion do not', () => {
  assert.equal(sizeOf('single-change', 'hours', 'low'), 'S');
  assert.equal(sizeOf('single-change', 'days', 'low'), 'M');
  assert.equal(sizeOf('single-change', 'hours', 'high'), 'M');
  assert.equal(sizeOf('multi-change', 'hours', 'low'), 'L');
  assert.equal(sizeOf('single-change', 'weeks', 'low'), 'L');
  assert.equal(sizeOf('cross-repo', 'hours', 'low'), 'XL');
  assert.equal(fitsOneStory('S', false), true);
  assert.equal(fitsOneStory('M', false), true);
  assert.equal(fitsOneStory('L', false), false);
  assert.equal(fitsOneStory('XL', false), false);
  assert.equal(fitsOneStory('S', true), false);
  const one = checkSize({ scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one button label' });
  assert.equal(one.route, 'one-story');
  assert.equal(one.checkedBy, 'archie');
  const big = checkSize({ scope: 'multi-change', effort: 'weeks', risk: 'medium', rationale: 'checkout rewrite plus catalog' });
  assert.equal(big.route, 'grooming');
  assert.equal(big.fitsOneStory, false);
});

test('Archie size check: one story stays sized in the backlog; too big goes to grooming and stays in the backlog', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const small = await submitSmallWork(
    { registry, store, newId: () => 'req-small' },
    { repo: 'example-org/widget-shop', title: 'Fix the checkout button' },
  );
  const sized = await recordSizeCheck(store, small.id, {
    scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one label on one button',
  });
  assert.equal(sized.status, 'sized');
  assert.equal(sized.inBacklog, true);
  assert.equal(sized.sizeCheck?.route, 'one-story');
  assert.equal(sized.sizeCheck?.checkedBy, 'archie');
  assert.equal(sized.sizeCheck?.fitsOneStory, true);

  const big = await submitSmallWork(
    { registry, store, newId: () => 'req-big' },
    { repo: 'example-org/widget-shop', title: 'Rebuild checkout, catalog, and accounts' },
  );
  const grooming = await recordSizeCheck(store, big.id, {
    scope: 'multi-change', effort: 'weeks', risk: 'medium', rationale: 'three independent changes',
  });
  assert.equal(grooming.status, 'grooming');
  assert.equal(grooming.inBacklog, true);
  assert.equal(grooming.sizeCheck?.route, 'grooming');
  assert.equal(grooming.sizeCheck?.fitsOneStory, false);
  const backlog = await store.listBacklog();
  assert.equal(backlog.length, 2);
  assert.ok(backlog.some((r) => r.id === 'req-big' && r.status === 'grooming' && r.inBacklog));
});

test('a split suggestion sends an otherwise small request to grooming', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const recorded = await submitSmallWork(
    { registry, store, newId: () => 'req-split' },
    { repo: 'example-org/widget-shop', title: 'Fix checkout and add a report' },
  );
  const checked = await recordSizeCheck(store, recorded.id, {
    scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'two outcomes', splitSuggested: true,
  });
  assert.equal(checked.status, 'grooming');
  assert.equal(checked.inBacklog, true);
});

test('size check is idempotent and an invalid assessment leaves the request triaged', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  const recorded = await submitSmallWork(
    { registry, store, newId: () => 'req-idemp' },
    { repo: 'example-org/widget-shop', title: 'Fix the checkout button' },
  );
  const first = await recordSizeCheck(store, recorded.id, {
    scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one label',
  });
  const second = await recordSizeCheck(store, recorded.id, {
    scope: 'multi-change', effort: 'weeks', risk: 'high', rationale: 'would have been grooming',
  });
  assert.deepEqual(second, first);
  assert.equal(second.status, 'sized');

  const pending = await submitSmallWork(
    { registry, store, newId: () => 'req-bad' },
    { repo: 'example-org/widget-shop', title: 'Fix a typo' },
  );
  await assert.rejects(
    () => recordSizeCheck(store, pending.id, { scope: 'single-change', effort: 'hours', risk: 'low' }),
    (err: unknown) => err instanceof SmallWorkError && err.code === 'size_invalid',
  );
  const still = await store.get('req-bad');
  assert.equal(still?.status, 'triaged');
  assert.equal(still?.inBacklog, true);
  assert.equal(still?.sizeCheck, undefined);
});

test('many single-story requests are not capped', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register(product);
  const store = new InMemorySmallWorkStore();
  for (let i = 0; i < 5; i++) {
    const recorded = await submitSmallWork(
      { registry, store, newId: () => `req-n${i}` },
      { repo: 'example-org/widget-shop', title: `Fix item ${i}` },
    );
    const sized = await recordSizeCheck(store, recorded.id, {
      scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one change',
    });
    assert.equal(sized.status, 'sized');
    assert.equal(sized.inBacklog, true);
  }
  assert.equal((await store.listBacklog()).length, 5);
});

test('HTTP: Archie checks the size; a too-big request is sent to grooming and stays in the backlog', async () => {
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
    const smallRes = await fetch(base + '/api/small-work', {
      method: 'POST',
      body: JSON.stringify({ repo: 'example-org/widget-shop', title: 'Fix the checkout button' }),
    });
    const small = (await smallRes.json()) as { id: string };
    const sizedRes = await fetch(base + '/api/small-work/' + small.id + '/size-check', {
      method: 'POST',
      body: JSON.stringify({ scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one button label' }),
    });
    assert.equal(sizedRes.status, 200);
    const sized = (await sizedRes.json()) as { status: string; inBacklog: boolean; sizeCheck: { checkedBy: string; route: string } };
    assert.equal(sized.status, 'sized');
    assert.equal(sized.inBacklog, true);
    assert.equal(sized.sizeCheck.checkedBy, 'archie');
    assert.equal(sized.sizeCheck.route, 'one-story');

    const bigRes = await fetch(base + '/api/small-work', {
      method: 'POST',
      body: JSON.stringify({ repo: 'example-org/widget-shop', title: 'Rebuild checkout, catalog, and accounts' }),
    });
    const big = (await bigRes.json()) as { id: string };
    const groomRes = await fetch(base + '/api/small-work/' + big.id + '/size-check', {
      method: 'POST',
      body: JSON.stringify({ scope: 'multi-change', effort: 'weeks', risk: 'medium', rationale: 'three independent changes' }),
    });
    assert.equal(groomRes.status, 200);
    const groomed = (await groomRes.json()) as { status: string; inBacklog: boolean; sizeCheck: { route: string; fitsOneStory: boolean } };
    assert.equal(groomed.status, 'grooming');
    assert.equal(groomed.inBacklog, true);
    assert.equal(groomed.sizeCheck.route, 'grooming');
    assert.equal(groomed.sizeCheck.fitsOneStory, false);

    const read = await fetch(base + '/api/small-work/' + big.id);
    const readBody = (await read.json()) as { status: string; inBacklog: boolean };
    assert.equal(readBody.status, 'grooming');
    assert.equal(readBody.inBacklog, true);

    const backlog = (await (await fetch(base + '/api/small-work?backlog=true')).json()) as Array<{ id: string; status: string }>;
    assert.equal(backlog.length, 2);
    assert.ok(backlog.some((r) => r.id === big.id && r.status === 'grooming'));

    const missing = await fetch(base + '/api/small-work/no-such/size-check', {
      method: 'POST',
      body: JSON.stringify({ scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'n/a' }),
    });
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});
