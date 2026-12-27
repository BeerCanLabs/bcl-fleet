import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { fillSettings } from '../src/admin/schema.ts';
import { LocalFlowRunner } from '../src/setup/flow-run.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat-owner');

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
});

async function signIn(base: string, principal = 'pat-owner') {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}

function fakeCreators(created: string[], boarded: string[], committed: string[]) {
  return {
    repoCreator: {
      async createOrgRepo(identity: string, spec: { org: string; name: string }) {
        assert.equal(identity, 'flow');
        created.push(`${spec.org}/${spec.name}`);
        return {
          fullName: `${spec.org}/${spec.name}`,
          htmlUrl: `https://github.com/${spec.org}/${spec.name}`,
          defaultBranch: 'main',
          private: true,
          nodeId: 'R_widget',
        };
      },
    },
    boardCreator: {
      async createLinkedBoard(identity: string, spec: { repo: string; title: string; columns?: string[] }) {
        assert.equal(identity, 'flow');
        boarded.push(spec.repo);
        return { board: 'example-org/projects/7', url: 'https://github.com/orgs/example-org/projects/7', number: 7, title: spec.title, columns: spec.columns ?? [] };
      },
    },
    firstCommit: {
      async writeFirstCommit(identity: string, spec: { repo: string; path: string }) {
        assert.equal(identity, 'flow');
        committed.push(spec.repo);
        return { repo: spec.repo, path: spec.path, sha: 'abc123', branch: 'main' };
      },
    },
    visibility: {
      async canSeeRepo(identity: 'cody' | 'rev', repo: string) {
        assert.equal(repo, 'example-org/widget-shop');
        return { identity, canSee: identity === 'cody' };
      },
    },
  };
}

async function withPortal(opts: { failWith?: string; settings?: InMemoryAdminSettingsStore } = {}) {
  const registry = new InMemoryProductRegistry();
  const settings = opts.settings ?? new InMemoryAdminSettingsStore();
  const created: string[] = [];
  const boarded: string[] = [];
  const committed: string[] = [];
  const creators = fakeCreators(created, boarded, committed);
  const runner = new LocalFlowRunner({ registry, ...creators, failWith: opts.failWith });
  const sessions = new MemorySessionStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    adminSettings: settings,
    sessions,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => true,
    flowRunner: runner,
    ...creators,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, registry, settings, runner, created, boarded, committed };
}

test('Save stores a brand-new product and the Flo run creates the repo and board from saved admin settings', async () => {
  const { server, base, settings, runner, created, boarded, committed } = await withPortal();
  try {
    await settings.put(complete, 'admin');
    const cookie = await signIn(base);
    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        productId: 'widget-shop',
        name: 'Widget Shop',
        purpose: 'our customers store',
        kind: 'new',
        repos: [],
        techLead: 'tl.lee',
        pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 201, await save.clone().text());
    const body = await save.json() as {
      product: { productId: string; repos: string[]; board?: string; sdlcCommit?: string; flowRun?: { state: string; startedBy: string; result?: string } };
      flowRun: { state: string; startedBy: string; result?: string };
    };
    assert.equal(body.product.productId, 'widget-shop');
    assert.deepEqual(body.product.repos, ['example-org/widget-shop']);
    assert.equal(body.product.board, 'example-org/projects/7');
    assert.equal(body.product.sdlcCommit, 'abc123');
    assert.equal(body.flowRun.state, 'succeeded');
    assert.equal(body.flowRun.startedBy, 'pat-owner');
    assert.match(body.flowRun.result ?? '', /example-org\/widget-shop/);
    assert.equal(runner.starts.length, 1);
    assert.equal(runner.starts[0]?.authorization.principal, 'pat-owner');
    assert.ok(runner.starts[0]?.authorization.sessionId);
    assert.equal(runner.starts[0]?.defaults.github_org, 'example-org');
    assert.equal(runner.starts[0]?.defaults.repo_name_rule, '{scope_id}');
    assert.deepEqual(created, ['example-org/widget-shop']);
    assert.deepEqual(boarded, ['example-org/widget-shop']);
    assert.deepEqual(committed, ['example-org/widget-shop']);

    const shown = await fetch(base + '/portal-api/products/widget-shop', { headers: { cookie, accept: 'application/json' } });
    assert.equal(shown.status, 200);
    const rec = await shown.json() as { product: { board: string }; flowRun: { state: string } };
    assert.equal(rec.product.board, 'example-org/projects/7');
    assert.equal(rec.flowRun.state, 'succeeded');
  } finally { server.close(); }
});

test('Save of a brand-new product names a missing admin setting and does not start Flo', async () => {
  const { server, base, settings, runner, created } = await withPortal();
  try {
    await settings.put({ ...complete, new_product: { ...complete.new_product, github_org: '' } }, 'admin');
    const cookie = await signIn(base);
    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        productId: 'widget-shop', name: 'Widget Shop', kind: 'new', repos: [], techLead: 'tl.lee', pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 409);
    const err = await save.json() as { error: string; errors: string[] };
    assert.equal(err.error, 'new_product_not_configured');
    assert.match(err.errors.join(), /GitHub organization for new repos/);
    assert.equal(runner.starts.length, 0);
    assert.deepEqual(created, []);
  } finally { server.close(); }
});

test('a Flo failure is stored on the product and shown plainly', async () => {
  const { server, base, settings } = await withPortal({ failWith: 'The factory refused to start Flo.' });
  try {
    await settings.put(complete, 'admin');
    const cookie = await signIn(base);
    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        productId: 'widget-shop', name: 'Widget Shop', kind: 'new', repos: [], techLead: 'tl.lee', pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 201);
    const body = await save.json() as { product: { productId: string }; flowRun: { state: string; failure?: string } };
    assert.equal(body.product.productId, 'widget-shop');
    assert.equal(body.flowRun.state, 'failed');
    assert.equal(body.flowRun.failure, 'The factory refused to start Flo.');
    const shown = await (await fetch(base + '/api/products/widget-shop')).json() as { product: { flowRun: { failure: string } } };
    assert.equal(shown.product.flowRun.failure, 'The factory refused to start Flo.');
  } finally { server.close(); }
});

test('Save of an existing product starts Flo without creating a repo', async () => {
  const { server, base, runner, created } = await withPortal();
  try {
    const cookie = await signIn(base);
    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        productId: 'file-store-shop', name: 'File Store Shop', kind: 'existing',
        repos: ['example-org/file-store-shop'], techLead: 'tl.lee', pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 201);
    const body = await save.json() as { flowRun: { state: string; startedBy: string; result?: string } };
    assert.equal(body.flowRun.state, 'succeeded');
    assert.equal(body.flowRun.startedBy, 'pat-owner');
    assert.match(body.flowRun.result ?? '', /example-org\/file-store-shop/);
    assert.equal(runner.starts[0]?.authorization.principal, 'pat-owner');
    assert.deepEqual(created, []);
  } finally { server.close(); }
});
