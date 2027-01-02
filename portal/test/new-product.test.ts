import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StandaloneTokenBroker } from '../../access/standalone-broker.ts';
import { FactoryRepoCreator, StandaloneRepoCreator } from '../../access/create-repo.ts';
import { FactoryFirstCommitWriter, StandaloneFirstCommitWriter } from '../../access/first-commit.ts';
import { StandaloneRepoVisibility } from '../../access/visibility.ts';
import type { GitHubFetch } from '../../access/http.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { confirmNewProduct, planNewProduct } from '../src/setup/new-product.ts';
import { buildSdlcYaml } from '../src/setup/sdlc-yaml.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat.po');

const defaults = {
  github_org: 'example-org',
  repo_name_rule: '{scope_id}',
  repo_visibility: 'private' as const,
  required_checks: ['ci'],
};
const input = { name: 'Widget Shop', pm: 'pat.po', techLead: 'tl.lee' };

function jsonRes(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function jwtIss(auth: string): string {
  const token = auth.replace(/^Bearer /, '');
  const payload = token.split('.')[1];
  if (!payload) return '';
  return String((JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { iss?: string }).iss ?? '');
}

/** In-memory GitHub: records every call and mints installation tokens, never accepting a pasted key. */
function fakeGitHub(opts: { revCanSee?: boolean } = {}) {
  const revCanSee = opts.revCanSee ?? true;
  const calls: Array<{ method: string; url: string; auth: string; body: unknown }> = [];
  const repos = new Map<string, { full_name: string; html_url: string; default_branch: string; private: boolean; node_id: string }>();
  const files = new Map<string, { path: string; content: string; sha: string; branch: string }>();
  const fetchFn: GitHubFetch = async (url, init) => {
    const method = init.method ?? 'GET';
    const auth = init.headers.authorization ?? '';
    const body = init.body ? JSON.parse(init.body) as unknown : null;
    calls.push({ method, url, auth, body });
    const path = new URL(url).pathname;
    const iss = auth.startsWith('Bearer eyJ') ? jwtIss(auth) : '';

    if (method === 'GET' && path === '/orgs/example-org/installation') {
      if (!iss) return jsonRes(401, { message: 'jwt required' });
      const id = iss === '11' ? 42 : iss === '22' ? 43 : iss === '33' ? 44 : 0;
      return id ? jsonRes(200, { id }) : jsonRes(404, { message: 'Not Found' });
    }
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      if (!iss) return jsonRes(401, { message: 'jwt required' });
      return jsonRes(201, { token: 'ghs_installation_token_for_create_only', expires_at: '2099-01-01T00:00:00Z' });
    }
    const installation = path.match(/^\/repos\/([^/]+\/[^/]+)\/installation$/);
    if (method === 'GET' && installation) {
      if (!iss) return jsonRes(401, { message: 'jwt required' });
      if (!repos.has(installation[1]!.toLowerCase())) return jsonRes(404, { message: 'Not Found' });
      if (iss === '33' && !revCanSee) return jsonRes(404, { message: 'Not Found' });
      if (iss === '22' || iss === '33' || iss === '11') return jsonRes(200, { id: 1 });
      return jsonRes(404, { message: 'Not Found' });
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
      const created = {
        full_name: full,
        html_url: `https://github.com/${full}`,
        default_branch: 'main',
        private: true,
        node_id: `R_${name}`,
      };
      repos.set(full.toLowerCase(), created);
      return jsonRes(201, created);
    }
    const contents = path.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/([^/]+)$/);
    if (method === 'PUT' && contents) {
      if (auth !== 'Bearer ghs_installation_token_for_create_only') return jsonRes(401, { message: 'installation token required' });
      const repo = contents[1]!;
      if (!repos.has(repo.toLowerCase())) return jsonRes(404, { message: 'Not Found' });
      const put = body as { content: string; branch?: string; message: string };
      const sha = `commit_${repo.replace('/', '_')}_${files.size + 1}`;
      files.set(`${repo.toLowerCase()}:${contents[2]}`, {
        path: contents[2]!,
        content: Buffer.from(put.content, 'base64').toString('utf8'),
        sha,
        branch: put.branch ?? 'main',
      });
      return jsonRes(201, { commit: { sha }, content: { path: contents[2] } });
    }
    return jsonRes(500, { message: `unexpected ${method} ${path}` });
  };
  return { fetchFn, calls, repos, files };
}

function pemPair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function adapters(gh: ReturnType<typeof fakeGitHub>, registry: InMemoryProductRegistry, pem: string) {
  const secrets = {
    async get(name: string) {
      assert.match(name, /app-private-key$/);
      return pem;
    },
  };
  const broker = new StandaloneTokenBroker(
    { flow: { appId: '11', privateKeySecret: 'flow-app-private-key' } },
    secrets,
    registry,
    gh.fetchFn,
    'https://api.github.test',
  );
  return {
    repoCreator: new StandaloneRepoCreator(broker, gh.fetchFn, 'https://api.github.test'),
    firstCommit: new StandaloneFirstCommitWriter(broker, gh.fetchFn, 'https://api.github.test'),
    visibility: new StandaloneRepoVisibility(
      {
        cody: { appId: '22', privateKeySecret: 'cody-app-private-key' },
        rev: { appId: '33', privateKeySecret: 'rev-app-private-key' },
      },
      secrets,
      gh.fetchFn,
      'https://api.github.test',
    ),
  };
}

test('plan names missing admin settings instead of inventing an org', () => {
  const plan = planNewProduct({}, { name: 'Widget Shop', scope_id: 'widget-shop' });
  assert.equal(plan.configured, false);
  assert.deepEqual(plan.missing, ['github_org', 'repo_name_rule']);
});

test('sdlc.yaml is built from admin defaults and the product answers', () => {
  const yaml = buildSdlcYaml({
    repo: 'example-org/widget-shop',
    baseBranch: 'main',
    requiredChecks: ['ci'],
    scopeId: 'widget-shop',
    name: 'Widget Shop',
    pm: 'pat.po',
    techLead: 'tl.lee',
    purpose: 'Sell widgets',
  });
  assert.match(yaml, /repo: example-org\/widget-shop/);
  assert.doesNotMatch(yaml, /backlog:/);
  assert.match(yaml, /tech_lead: tl.lee/);
  assert.match(yaml, /purpose: Sell widgets/);
  assert.doesNotMatch(yaml, /ghs_|BEGIN /);
});

test('confirm writes sdlc.yaml in the new repo and records Cody and Rev visibility', async () => {
  const pem = pemPair();
  const gh = fakeGitHub({ revCanSee: false });
  const registry = new InMemoryProductRegistry();
  const out = await confirmNewProduct({ registry, ...adapters(gh, registry, pem), defaults, input });
  assert.equal(out.repo, 'example-org/widget-shop');
  assert.equal(out.sdlcCommit, 'commit_example-org_widget-shop_1');
  assert.deepEqual(out.appVisibility, { cody: true, rev: false });
  assert.deepEqual(out.product.repos, ['example-org/widget-shop']);
  assert.equal(out.product.sdlcCommit, out.sdlcCommit);
  assert.deepEqual(out.product.appVisibility, { cody: true, rev: false });

  const stored = await registry.get('widget-shop');
  assert.deepEqual(stored?.appVisibility, { cody: true, rev: false });

  const file = gh.files.get('example-org/widget-shop:sdlc.yaml');
  assert.ok(file);
  assert.equal(file!.branch, 'main');
  assert.match(file!.content, /repo: example-org\/widget-shop/);
  assert.equal([...gh.files.keys()].every((k) => k.startsWith('example-org/widget-shop:')), true);

  const mint = gh.calls.find((c) => c.url.endsWith('/access_tokens'));
  assert.ok(mint);
  assert.match(mint!.auth, /^Bearer eyJ/);
  const create = gh.calls.find((c) => c.method === 'POST' && c.url.endsWith('/orgs/example-org/repos'));
  assert.ok(create);
  assert.equal(create!.auth, 'Bearer ghs_installation_token_for_create_only');
  assert.equal((create!.body as { auto_init: boolean }).auto_init, false);
  const put = gh.calls.find((c) => c.method === 'PUT' && c.url.includes('/contents/sdlc.yaml'));
  assert.ok(put);
  assert.match(put!.url, /\/repos\/example-org\/widget-shop\/contents\/sdlc.yaml/);
  assert.equal(put!.auth, 'Bearer ghs_installation_token_for_create_only');
  const dumped = JSON.stringify({ out, calls: gh.calls.map((c) => ({ ...c, auth: c.auth.startsWith('Bearer eyJ') ? 'Bearer <jwt>' : c.auth })) });
  assert.ok(!dumped.includes(pem));
  assert.ok(!JSON.stringify(out).includes('ghs_'));
});

test('confirm refuses a pasted key and an existing repo', async () => {
  const registry = new InMemoryProductRegistry();
  const creator = new FactoryRepoCreator({
    async createOrgRepo() { throw new Error('must not create'); },
  });
  const unused = {
    firstCommit: new FactoryFirstCommitWriter({ async writeFirstCommit() { throw new Error('must not commit'); } }),
    visibility: { async canSeeRepo(identity: 'cody' | 'rev') { return { identity, canSee: false }; } },
  };
  await assert.rejects(
    confirmNewProduct({ registry, repoCreator: creator, ...unused, defaults, input: { ...input, token: 'pasted-key' } as never }),
    /secret_rejected/,
  );

  const gh = fakeGitHub();
  gh.repos.set('example-org/widget-shop', {
    full_name: 'example-org/widget-shop', html_url: '', default_branch: 'main', private: true, node_id: 'R_widget',
  });
  const pem = pemPair();
  await assert.rejects(
    confirmNewProduct({ registry, ...adapters(gh, registry, pem), defaults, input }),
    /already exists/,
  );
});

test('HTTP confirm no longer creates a repo from the portal', async () => {
  const created: string[] = [];
  const committed: string[] = [];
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
        return {
          fullName: `${spec.org}/${spec.name}`,
          htmlUrl: `https://github.com/${spec.org}/${spec.name}`,
          defaultBranch: 'main',
          private: true,
          nodeId: 'R_widget',
        };
      },
    },
    firstCommit: {
      async writeFirstCommit(identity, spec) {
        assert.equal(identity, 'flow');
        assert.equal(spec.repo, 'example-org/widget-shop');
        assert.equal(spec.path, 'sdlc.yaml');
        committed.push(spec.repo);
        return { repo: spec.repo, path: spec.path, sha: 'abc123', branch: 'main' };
      },
    },
    visibility: {
      async canSeeRepo(identity, repo) {
        assert.equal(repo, 'example-org/widget-shop');
        return { identity, canSee: identity === 'cody' };
      },
    },
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const refused = await fetch(base + '/api/setup/new-product/confirm', {
      method: 'POST', body: JSON.stringify(input),
    });
    assert.equal(refused.status, 409);
    const err = await refused.json() as { error: string; errors: string[] };
    assert.equal(err.error, 'save_starts_flow');
    assert.match(err.errors.join(), /Flo run/);
    assert.deepEqual(created, []);
    assert.deepEqual(committed, []);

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
      // The fleet defaults fill the repo naming rule, so only the GitHub organization is missing.
      assert.deepEqual(plan.missing, ['github_org']);
    } finally { bare.close(); }
  } finally { server.close(); }
});

test('factory creator delegates repo creation and never returns a token', async () => {
  const creator = new FactoryRepoCreator({
    async createOrgRepo(identity, spec) {
      assert.equal(identity, 'flow');
      assert.equal(spec.org, 'example-org');
      return {
        fullName: 'example-org/widget-shop',
        htmlUrl: 'https://github.com/example-org/widget-shop',
        defaultBranch: 'main',
        private: true,
        nodeId: 'R_widget',
      };
    },
  });
  const registry = new InMemoryProductRegistry();
  const out = await confirmNewProduct({
    registry,
    repoCreator: creator,
    firstCommit: new FactoryFirstCommitWriter({
      async writeFirstCommit(_identity, spec) {
        assert.equal(spec.repo, 'example-org/widget-shop');
        return { repo: spec.repo, path: spec.path, sha: 'def456', branch: 'main' };
      },
    }),
    visibility: { async canSeeRepo(identity) { return { identity, canSee: true }; } },
    defaults,
    input,
  });
  assert.equal(out.product.repos[0], 'example-org/widget-shop');
  assert.ok(!JSON.stringify(out).toLowerCase().includes('token'));
});
