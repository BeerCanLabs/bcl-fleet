import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StandaloneTokenBroker } from '../../access/standalone-broker.ts';
import { FactoryRepoCreator, StandaloneRepoCreator } from '../../access/create-repo.ts';
import type { GitHubFetch } from '../../access/http.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { confirmNewProduct, planNewProduct } from '../src/setup/new-product.ts';

const defaults = { github_org: 'example-org', repo_name_rule: '{scope_id}', repo_visibility: 'private' as const };
const input = { name: 'Widget Shop', pm: 'pat.po', techLead: 'tl.lee' };

function jsonRes(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** In-memory GitHub: records every call and mints installation tokens, never accepting a pasted key. */
function fakeGitHub() {
  const calls: Array<{ method: string; url: string; auth: string; body: unknown }> = [];
  const repos = new Map<string, { full_name: string; html_url: string; default_branch: string; private: boolean }>();
  const fetchFn: GitHubFetch = async (url, init) => {
    const method = init.method ?? 'GET';
    const auth = init.headers.authorization ?? '';
    const body = init.body ? JSON.parse(init.body) as unknown : null;
    calls.push({ method, url, auth, body });
    const path = new URL(url).pathname;
    if (method === 'GET' && path === '/orgs/example-org/installation') {
      if (!auth.startsWith('Bearer eyJ')) return jsonRes(401, { message: 'jwt required' });
      return jsonRes(200, { id: 42 });
    }
    if (method === 'POST' && path === '/app/installations/42/access_tokens') {
      if (!auth.startsWith('Bearer eyJ')) return jsonRes(401, { message: 'jwt required' });
      return jsonRes(201, { token: 'ghs_installation_token_for_create_only', expires_at: '2099-01-01T00:00:00Z' });
    }
    const repoGet = path.match(/^\/repos\/([^/]+\/[^/]+)$/);
    if (method === 'GET' && repoGet) {
      if (auth !== 'Bearer ghs_installation_token_for_create_only') return jsonRes(401, { message: 'installation token required' });
      const hit = repos.get(repoGet[1]!.toLowerCase());
      return hit ? jsonRes(200, hit) : jsonRes(404, { message: 'Not Found' });
    }
    if (method === 'POST' && path === '/orgs/example-org/repos') {
      if (auth !== 'Bearer ghs_installation_token_for_create_only') return jsonRes(401, { message: 'installation token required' });
      const name = (body as { name: string }).name;
      const full = `example-org/${name}`;
      if (repos.has(full.toLowerCase())) return jsonRes(422, { message: 'name already exists' });
      const created = { full_name: full, html_url: `https://github.com/${full}`, default_branch: 'main', private: true };
      repos.set(full.toLowerCase(), created);
      return jsonRes(201, created);
    }
    return jsonRes(500, { message: `unexpected ${method} ${path}` });
  };
  return { fetchFn, calls, repos };
}

function pemPair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

test('plan names missing admin settings instead of inventing an org', () => {
  const plan = planNewProduct({}, { name: 'Widget Shop', scope_id: 'widget-shop' });
  assert.equal(plan.configured, false);
  assert.deepEqual(plan.missing, ['github_org', 'repo_name_rule']);
});

test('confirm creates the repo with an installation token and records it on the product', async () => {
  const pem = pemPair();
  const gh = fakeGitHub();
  const registry = new InMemoryProductRegistry();
  const secrets = { async get(name: string) { assert.equal(name, 'flow-app-private-key'); return pem; } };
  const broker = new StandaloneTokenBroker(
    { flow: { appId: '11', privateKeySecret: 'flow-app-private-key' } },
    secrets,
    registry,
    gh.fetchFn,
    'https://api.github.test',
  );
  const creator = new StandaloneRepoCreator(broker, gh.fetchFn, 'https://api.github.test');
  const out = await confirmNewProduct({ registry, repoCreator: creator, defaults, input });
  assert.equal(out.repo, 'example-org/widget-shop');
  assert.deepEqual(out.product.repos, ['example-org/widget-shop']);
  assert.equal((await registry.get('widget-shop'))?.repos[0], 'example-org/widget-shop');

  const mint = gh.calls.find((c) => c.url.endsWith('/access_tokens'));
  assert.ok(mint);
  assert.match(mint!.auth, /^Bearer eyJ/);
  const create = gh.calls.find((c) => c.method === 'POST' && c.url.endsWith('/orgs/example-org/repos'));
  assert.ok(create);
  assert.equal(create!.auth, 'Bearer ghs_installation_token_for_create_only');
  assert.equal((create!.body as { auto_init: boolean }).auto_init, false);
  assert.ok(!gh.calls.some((c) => /projects|sdlc\.yaml|\/contents\//.test(c.url)));
  const dumped = JSON.stringify({ out, calls: gh.calls.map((c) => ({ ...c, auth: c.auth.startsWith('Bearer eyJ') ? 'Bearer <jwt>' : c.auth })) });
  assert.ok(!dumped.includes(pem));
  assert.ok(!JSON.stringify(out).includes('ghs_'));
});

test('confirm refuses a pasted key and an existing repo', async () => {
  const registry = new InMemoryProductRegistry();
  const creator = new FactoryRepoCreator({
    async createOrgRepo() { throw new Error('must not create'); },
  });
  await assert.rejects(
    confirmNewProduct({ registry, repoCreator: creator, defaults, input: { ...input, token: 'pasted-key' } as never }),
    /secret_rejected/,
  );

  const gh = fakeGitHub();
  gh.repos.set('example-org/widget-shop', { full_name: 'example-org/widget-shop', html_url: '', default_branch: 'main', private: true });
  const pem = pemPair();
  const broker = new StandaloneTokenBroker(
    { flow: { appId: '11', privateKeySecret: 'k' } },
    { get: async () => pem },
    registry,
    gh.fetchFn,
    'https://api.github.test',
  );
  await assert.rejects(
    confirmNewProduct({ registry, repoCreator: new StandaloneRepoCreator(broker, gh.fetchFn, 'https://api.github.test'), defaults, input }),
    /already exists/,
  );
});

test('HTTP confirm then GET product shows the created repo', async () => {
  const created: string[] = [];
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    newProductDefaults: () => defaults,
    repoCreator: {
      async createOrgRepo(identity, spec) {
        assert.equal(identity, 'flow');
        created.push(`${spec.org}/${spec.name}`);
        return { fullName: `${spec.org}/${spec.name}`, htmlUrl: `https://github.com/${spec.org}/${spec.name}`, defaultBranch: 'main', private: true };
      },
    },
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const missing = await fetch(base + '/api/setup/new-product/confirm', {
      method: 'POST', body: JSON.stringify(input),
    });
    // defaults are configured on this server
    assert.equal(missing.status, 201);
    const body = await missing.json() as { product: { repos: string[] }; repo: string };
    assert.equal(body.repo, 'example-org/widget-shop');
    const rec = await (await fetch(base + '/api/products/widget-shop')).json() as { product: { repos: string[] } };
    assert.deepEqual(rec.product.repos, ['example-org/widget-shop']);
    assert.deepEqual(created, ['example-org/widget-shop']);

    const bare = createPortal({
      registry: new InMemoryProductRegistry(),
      configs: new InMemoryConfigStore(),
      apps: [],
      inspector: unconfiguredInspector,
      actor: () => 'tester',
    });
    await new Promise<void>((r) => bare.listen(0, r));
    const bareBase = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
    try {
      const plan = await (await fetch(bareBase + '/api/setup/new-product/plan?name=Widget%20Shop')).json() as { missing: string[] };
      assert.deepEqual(plan.missing, ['github_org', 'repo_name_rule']);
      const refused = await fetch(bareBase + '/api/setup/new-product/confirm', { method: 'POST', body: JSON.stringify(input) });
      assert.equal(refused.status, 409);
      const err = await refused.json() as { error: string; errors: string[] };
      assert.equal(err.error, 'new_product_not_configured');
      assert.match(err.errors.join(), /github_org/);
    } finally { bare.close(); }
  } finally { server.close(); }
});

test('factory creator delegates repo creation and never returns a token', async () => {
  const creator = new FactoryRepoCreator({
    async createOrgRepo(identity, spec) {
      assert.equal(identity, 'flow');
      assert.equal(spec.org, 'example-org');
      return { fullName: 'example-org/widget-shop', htmlUrl: 'https://github.com/example-org/widget-shop', defaultBranch: 'main', private: true };
    },
  });
  const registry = new InMemoryProductRegistry();
  const out = await confirmNewProduct({ registry, repoCreator: creator, defaults, input });
  assert.equal(out.product.repos[0], 'example-org/widget-shop');
  assert.ok(!JSON.stringify(out).toLowerCase().includes('token'));
});
