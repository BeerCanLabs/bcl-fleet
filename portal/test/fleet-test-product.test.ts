// The fleet's test product (docs/guided-setup.md, "The fleet's test product"; #197). The fleet admin makes it from the
// saved new-product guidelines by the same path as any brand-new product; Thanos and Tessa readiness are checked
// against it, and product teams' lists leave it out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FileProductRegistry, InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { fillSettings } from '../src/admin/schema.ts';
import type { FlowRunner, StartFlowRunInput } from '../src/setup/flow-run.ts';

const complete = fillSettings({
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
  new_product: {
    github_org: 'example-org',
    repo_name_rule: '{scope_id}',
    repo_visibility: 'private',
    backlog_tool: 'github',
    board_title_rule: '{name} board',
    board_columns: ['Backlog', 'Done'],
  },
  draft: { answer: 'already-adopted', drafting_table: 'example-org/drafting-table' },
  thanos: { deploys: 'yes' },
});

const NOT_CREATED = "Not configured: the fleet's test product has not been created yet. Create it from the saved new-product guidelines.";
const NO_ENV = "Not configured: the fleet's test product fleet-test-product has no environment recorded yet: answer its cloud account and credential reference. Its cloud, region and environment come from the saved guidelines (aws / us-east-1 / devspace).";

async function withPortal(opts: { admin?: boolean; configured?: boolean; registry?: InMemoryProductRegistry; failFirst?: boolean; slowStart?: number } = {}) {
  const registry = opts.registry ?? new InMemoryProductRegistry();
  const settings = new InMemoryAdminSettingsStore();
  if (opts.configured ?? true) await settings.put(complete, 'user:admin');
  const started: StartFlowRunInput[] = [];
  let refreshed = 0;
  const flowRunner: FlowRunner = {
    async start(input) {
      started.push(input);
      if (opts.slowStart) await new Promise((r) => setTimeout(r, opts.slowStart));
      if (opts.failFirst && started.length === 1) {
        const failed = { runId: 'run-1', state: 'failed' as const, progress: '', failure: 'Flo could not create the repo.', startedBy: input.authorization.principal };
        await registry.recordFlowRun(input.product.productId, failed);
        return failed;
      }
      const run = { runId: 'run-' + started.length, state: 'running' as const, progress: 'Flo is creating the repo.', startedBy: input.authorization.principal };
      await registry.recordFlowRun(input.product.productId, run);
      return run;
    },
    async refreshRun(record) {
      refreshed += 1;
      return { ...record, state: 'succeeded', progress: 'done', result: 'Flo created the repo, the board and sdlc.yaml.' };
    },
  };
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', isAdmin: () => opts.admin ?? true, flowRunner,
    fleetStateDir: await mkdtemp(join(tmpdir(), 'fleet-state-')),
    thanosCredentialCheck: async () => ({ status: 'reachable' as const, detail: 'test cloud accepts the credential' }),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, base, registry, settings, started, refreshedCount: () => refreshed };
}

async function signIn(base: string, principal = 'user:admin') {
  const res = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }), redirect: 'manual',
  });
  assert.equal(res.status, 303);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

const post = (base: string, cookie: string | null, type = 'application/json') => fetch(base + '/portal-api/fleet-test-product', {
  method: 'POST', headers: { ...(cookie ? { cookie } : {}), 'content-type': type }, body: '{}',
});

test('a fleet admin who is not on its team renames the repo of the test product, and of no other product', async () => {
  const p = await withPortal({ failFirst: true });
  try {
    assert.equal((await post(p.base, await signIn(p.base))).status, 201);
    await p.registry.register({ name: 'Shop', productId: 'shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat' } as never);
    const cookie = await signIn(p.base, 'user:other-admin');
    const rename = (id: string, who = cookie, base = p.base) => fetch(`${base}/portal-api/products/${id}/repo`, { method: 'POST', headers: { cookie: who, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'rename', repoName: 'fleet-test-two' }) });
    const done = await rename('fleet-test-product');
    assert.equal(done.status, 200, await done.text());
    assert.equal((await p.registry.get('fleet-test-product'))!.repoName, 'fleet-test-two');
    assert.equal(p.started.length, 2);
    assert.equal((await rename('shop')).status, 404);
    assert.equal((await fetch(p.base + '/portal-api/products/fleet-test-product', { headers: { cookie } })).status, 404, 'nothing else of it opens');
    const member = await withPortal({ admin: false, registry: p.registry });
    try { assert.equal((await rename('fleet-test-product', await signIn(member.base, 'user:someone'), member.base)).status, 404); } finally { member.server.close(); }
  } finally { p.server.close(); }
});

async function readiness(base: string, cookie: string) {
  const ctx = await (await fetch(base + '/portal-api/guided-setup', { headers: { cookie } })).json() as { readiness: { id: string; state: string; detail: string }[] };
  return Object.fromEntries(ctx.readiness.map((r) => [r.id, r]));
}

test('only a signed-in fleet admin may see or create the fleet\'s test product, with a JSON body', async () => {
  const p = await withPortal({ admin: false });
  try {
    assert.equal((await post(p.base, null)).status, 401);
    assert.equal((await fetch(p.base + '/portal-api/fleet-test-product')).status, 401);
    const cookie = await signIn(p.base, 'user:member');
    assert.equal((await post(p.base, cookie)).status, 403);
    assert.equal((await fetch(p.base + '/portal-api/fleet-test-product', { headers: { cookie } })).status, 403);
    assert.equal(p.started.length, 0);
    assert.equal(await p.registry.get('fleet-test-product'), null);
  } finally { p.server.close(); }
  const a = await withPortal();
  try {
    const cookie = await signIn(a.base);
    assert.equal((await post(a.base, cookie, 'application/x-www-form-urlencoded')).status, 415);
    assert.equal((await post(a.base, cookie, 'text/plain')).status, 415);
    assert.equal(a.started.length, 0, 'nothing is made from a form post');
  } finally { a.server.close(); }
});

test('the fleet admin creates the test product from the saved guidelines, and Flo starts with the same defaults', async () => {
  const p = await withPortal();
  try {
    const cookie = await signIn(p.base);
    const before = await (await fetch(p.base + '/portal-api/fleet-test-product', { headers: { cookie } })).json() as { product: unknown; plan: { configured: boolean; repo: string; title: string } };
    assert.equal(before.product, null);
    assert.equal(before.plan.configured, true);
    assert.equal(before.plan.repo, 'example-org/fleet-test-product');
    assert.equal(before.plan.title, 'Fleet test product board');

    const res = await post(p.base, cookie);
    assert.equal(res.status, 201);
    const body = await res.json() as { product: Record<string, unknown>; flowRun: { state: string }; prefill: unknown; environment: { recorded: boolean } };
    assert.equal(body.product.productId, 'fleet-test-product');
    assert.equal(body.product.name, 'Fleet test product');
    assert.equal(body.product.kind, 'new');
    assert.equal(body.product.fleetTest, true);
    assert.equal(body.product.pm, 'user:admin');
    assert.equal(body.product.techLead, 'user:admin');
    assert.equal(body.product.owner, 'user:admin');
    assert.match(String(body.product.purpose), /fleet's test product.*Thanos's environment and Tessa's tests/);
    assert.equal(body.flowRun.state, 'running');
    assert.equal(body.environment.recorded, false);
    // Account and credential reference are not in the guidelines, so only cloud, region and environment are offered.
    assert.deepEqual(body.prefill, { cloud: 'aws', region: 'us-east-1', environment: 'devspace' });

    assert.equal(p.started.length, 1);
    const run = p.started[0]!;
    assert.equal(run.product.productId, 'fleet-test-product');
    assert.deepEqual(run.authorization.principal, 'user:admin');
    assert.equal(run.defaults.github_org, 'example-org');
    assert.equal(run.defaults.repo_name_rule, '{scope_id}');
    assert.equal(run.defaults.board_title_rule, '{name} board');
    assert.deepEqual(run.defaults.board_columns, ['Backlog', 'Done']);
  } finally { p.server.close(); }
});

test('a second POST returns the test product it already made, with its Flo run refreshed, and makes no second one', async () => {
  const p = await withPortal();
  try {
    const cookie = await signIn(p.base);
    assert.equal((await post(p.base, cookie)).status, 201);
    const again = await post(p.base, cookie);
    assert.equal(again.status, 200);
    const body = await again.json() as { product: { productId: string }; flowRun: { state: string; result: string } };
    assert.equal(body.product.productId, 'fleet-test-product');
    assert.equal(body.flowRun.state, 'succeeded');
    assert.equal(p.refreshedCount(), 1);
    assert.equal(p.started.length, 1, 'Flo is started once');
    assert.equal((await p.registry.list()).length, 1);
    const view = await (await fetch(p.base + '/portal-api/fleet-test-product', { headers: { cookie } })).json() as { product: { flowRun: { state: string } } };
    assert.equal(view.product.flowRun.state, 'succeeded');
  } finally { p.server.close(); }
});

test('with the new-product guidelines incomplete, the POST answers 409 new_product_not_configured as the products route does', async () => {
  const p = await withPortal({ configured: false });
  try {
    const cookie = await signIn(p.base);
    const res = await post(p.base, cookie);
    assert.equal(res.status, 409);
    const body = await res.json() as { error: string; missing: { key: string }[] };
    assert.equal(body.error, 'new_product_not_configured');
    assert.ok(body.missing.some((m) => m.key === 'new_product.github_org'), JSON.stringify(body.missing));
    const products = await fetch(p.base + '/portal-api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'new', name: 'Widget Shop', productId: 'widget-shop', techLead: 'user:admin' }),
    });
    assert.equal(products.status, 409);
    assert.equal((await products.json() as { error: string }).error, 'new_product_not_configured');
    assert.equal(p.started.length, 0);
    assert.equal(await p.registry.get('fleet-test-product'), null);
  } finally { p.server.close(); }
});

test('the id fleet-test-product is kept for the fleet\'s test product: nobody else can take it first', async () => {
  const p = await withPortal();
  try {
    const cookie = await signIn(p.base, 'user:pat');
    await assert.rejects(
      p.registry.register({ name: 'Fleet test product', repos: ['acme/other'], techLead: 'user:pat', pm: 'user:pat' }, 1),
      /the product id fleet-test-product is kept for the fleet's test product; choose another id or name/,
    );
    const viaRoute = await fetch(p.base + '/portal-api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'existing', name: 'Fleet test product', repos: ['acme/other'], techLead: 'user:pat' }),
    });
    assert.equal(viaRoute.status, 400);
    assert.match(await viaRoute.text(), /kept for the fleet's test product/);
    assert.equal(await p.registry.get('fleet-test-product'), null);
    const scope = await (await fetch(p.base + '/portal-api/scope-available?id=fleet-test-product', { headers: { cookie } })).json();
    assert.deepEqual(scope, { id: 'fleet-test-product', available: false, reason: 'reserved' });
    assert.equal(p.started.length, 0);
  } finally { p.server.close(); }
});

test('a product team\'s product that already holds the id (from an older products file) is not taken over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-registry-'));
  await writeFile(join(dir, 'products.json'), JSON.stringify({ version: 1, products: [
    { productId: 'fleet-test-product', name: 'Fleet test product', repos: ['acme/other'], techLead: 'user:pat', pm: 'user:pat', createdAt: '2026-12-01T00:00:00.000Z' },
  ] }));
  const p = await withPortal({ registry: new FileProductRegistry(dir) });
  try {
    const cookie = await signIn(p.base);
    const res = await post(p.base, cookie);
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { error: string }).error, 'fleet_test_product_id_taken');
    assert.equal(p.started.length, 0);
  } finally { p.server.close(); }
});

test('when Flo\'s run for the test product failed, the next POST starts Flo again with the same defaults', async () => {
  const p = await withPortal({ failFirst: true });
  try {
    const cookie = await signIn(p.base);
    const first = await post(p.base, cookie);
    assert.equal(first.status, 201);
    assert.equal((await first.json() as { flowRun: { state: string } }).flowRun.state, 'failed');
    const again = await post(p.base, cookie);
    assert.equal(again.status, 200);
    const body = await again.json() as { flowRun: { runId: string; state: string }; product: { flowRun: { runId: string } } };
    assert.equal(body.flowRun.state, 'running');
    assert.equal(body.flowRun.runId, 'run-2');
    assert.equal((await p.registry.get('fleet-test-product'))!.flowRun!.runId, 'run-2', 'the new run is recorded');
    assert.equal(p.started.length, 2);
    assert.deepEqual(p.started[1]!.defaults, p.started[0]!.defaults);
    assert.equal(p.started[1]!.product.productId, 'fleet-test-product');
    assert.equal((await p.registry.list()).length, 1);
  } finally { p.server.close(); }
});

test('two POSTs at once get the same answer and make one test product', async () => {
  const p = await withPortal({ slowStart: 50 });
  try {
    const cookie = await signIn(p.base);
    const [a, b] = await Promise.all([post(p.base, cookie), post(p.base, cookie)]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const [ja, jb] = await Promise.all([a.json(), b.json()]) as [{ product: { productId: string } }, { product: { productId: string } }];
    assert.equal(ja.product.productId, 'fleet-test-product');
    assert.deepEqual(jb, ja);
    assert.equal(p.started.length, 1);
  } finally { p.server.close(); }
});

test('Thanos and Tessa readiness are checked against the fleet\'s test product and name it', async () => {
  const p = await withPortal();
  try {
    const cookie = await signIn(p.base);
    // A product team's product does not stand in for the test product.
    await p.registry.register({ name: 'Widget Shop', repos: ['acme/widget-shop'], techLead: 'user:admin', pm: 'user:admin', productId: 'widget-shop' }, 1);
    let r = await readiness(p.base, cookie);
    assert.equal(r.thanos!.state, 'not-configured');
    assert.equal(r.thanos!.detail, NOT_CREATED);
    assert.match(r.tessa!.detail, /The fleet's test product has not been created yet, so no test environment can be checked\.$/);

    assert.equal((await post(p.base, cookie)).status, 201);
    r = await readiness(p.base, cookie);
    assert.equal(r.thanos!.state, 'not-configured');
    assert.equal(r.thanos!.detail, NO_ENV);
    assert.match(r.tessa!.detail, /No environment is recorded for the fleet's test product fleet-test-product\.$/);
    assert.doesNotMatch(r.thanos!.detail + r.tessa!.detail, /widget-shop/);

    const save = (more: object) => fetch(p.base + '/portal-api/thanos-environments/fleet-test-product', {
      method: 'PUT', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'devspace', credentialRef: 'aws-default', ...more }),
    });
    const first = await save({});
    assert.equal(first.status, 200);
    assert.match((await first.json() as { saved: { needs: string } }).saved.needs, /no addresses may reach/);
    r = await readiness(p.base, cookie);
    assert.equal(r.thanos!.state, 'not-configured');
    assert.match(r.thanos!.detail, /no addresses may reach fleet-test-product\/devspace yet/);

    assert.equal((await save({ allowedFrom: ['203.0.113.7'] })).status, 200);
    assert.equal((await save({})).status, 200, 'saving again without the addresses keeps them');
    r = await readiness(p.base, cookie);
    assert.equal(r.thanos!.state, 'ready');
    assert.match(r.thanos!.detail, /^Ready: the fleet's test product fleet-test-product: Ready: aws 123456789012 \/ us-east-1 \/ environment devspace/);
    assert.match(r.tessa!.detail, /No test environment deployed by Thanos is recorded for the fleet's test product fleet-test-product\.$/);
  } finally { p.server.close(); }
});

test('product teams\' lists leave the test product out, and its repo claim still counts', async () => {
  const p = await withPortal();
  try {
    const cookie = await signIn(p.base);
    await p.registry.register({ name: 'Widget Shop', repos: ['acme/widget-shop'], techLead: 'user:admin', pm: 'user:admin', productId: 'widget-shop' }, 1);
    assert.equal((await post(p.base, cookie)).status, 201);
    // Flo claims the repo it creates for the test product.
    await p.registry.claimRepo('fleet-test-product', 'example-org/fleet-test-product');

    const mine = await (await fetch(p.base + '/portal-api/products', { headers: { cookie } })).json() as { products: { productId: string }[] };
    assert.deepEqual(mine.products.map((x) => x.productId), ['widget-shop']);
    const all = await (await fetch(p.base + '/api/products', { headers: { cookie } })).json() as { productId: string }[];
    assert.deepEqual(all.map((x) => x.productId), ['widget-shop']);
    const pageText = await (await fetch(p.base + '/ui/products', { headers: { cookie } })).text();
    assert.match(pageText, /Widget Shop/);
    assert.doesNotMatch(pageText, /fleet-test-product|Fleet test product/);
    const ctx = await (await fetch(p.base + '/portal-api/guided-setup', { headers: { cookie } })).json() as { productCount: number; fleetTestProduct: { productId: string } | null; choices: { repos: string[] } };
    assert.equal(ctx.productCount, 1);
    assert.deepEqual(ctx.fleetTestProduct, { productId: 'fleet-test-product', name: 'Fleet test product', ready: true });
    assert.ok(!ctx.choices.repos.includes('example-org/fleet-test-product'));

    await assert.rejects(
      p.registry.register({ name: 'Copycat', repos: ['example-org/fleet-test-product'], techLead: 'user:pat', pm: 'user:pat' }, 1),
      /already claimed by fleet-test-product/,
    );
  } finally { p.server.close(); }
});

test('the products file keeps the fleetTest mark across a restart, and refuses a mark that is not true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-registry-'));
  const first = new FileProductRegistry(dir);
  await first.register({ name: 'Fleet test product', repos: [], techLead: 'user:admin', pm: 'user:admin', productId: 'fleet-test-product', kind: 'new', fleetTest: true }, 1);
  const again = new FileProductRegistry(dir);
  assert.equal((await again.get('fleet-test-product'))!.fleetTest, true);
  await assert.rejects(new InMemoryProductRegistry().register({ name: 'Bad', repos: ['a/b'], techLead: 'x', pm: 'x', fleetTest: 'yes' as unknown as true }, 1), /fleetTest must be true/);
});
