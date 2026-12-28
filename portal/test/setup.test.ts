import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { FileConfigStore, InMemoryConfigStore } from '../src/config/store.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { fillSettings } from '../src/admin/schema.ts';
import type { InstallationInspector } from '../src/github/validate.ts';

const greenInspector: InstallationInspector = {
  installation: async () => ({
    installed: true,
    permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'write', actions: 'write', administration: 'write', organization_projects: 'write', workflows: 'write' },
  }),
  probe: async () => ({ ok: true }),
};

async function withPortal(opts: { inspector?: InstallationInspector; settings?: InMemoryAdminSettingsStore } = {}) {
  const sessions = new MemorySessionStore();
  const registry = new InMemoryProductRegistry();
  const settings = opts.settings ?? new InMemoryAdminSettingsStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [
      { identity: 'flow', appSlug: 'acme-flow' },
      { identity: 'cody', appSlug: 'acme-cody' },
      { identity: 'rev', appSlug: 'acme-rev' },
    ],
    inspector: opts.inspector ?? unconfiguredInspector,
    actor: () => 'tester',
    sessions,
    adminSettings: settings,
    fetch: async (url) => new Response('{}', { status: String(url).endsWith('/pub/x') ? 200 : 404 }),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, registry, settings };
}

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

test('unsigned setup page and portal calls ask for sign-in', async () => {
  const { server, base } = await withPortal();
  try {
    const page = await fetch(base + '/ui/setup');
    assert.equal(page.status, 401);
    assert.match(await page.text(), /Sign in/);
    for (const path of ['/portal-api/setup-context', '/portal-api/scope-available?id=free', '/portal-api/new-product/plan?name=A&scope_id=a']) {
      const res = await fetch(base + path);
      assert.equal(res.status, 401, path);
    }
    const repo = await fetch(base + '/portal-api/repo-check', { method: 'POST', body: JSON.stringify({ repo: 'pub/x' }) });
    assert.equal(repo.status, 401);
    const save = await fetch(base + '/portal-api/products', { method: 'POST', body: JSON.stringify({ name: 'A' }) });
    assert.equal(save.status, 401);
  } finally { server.close(); }
});

test('signed-in owner can open setup and every chat portal call succeeds', async () => {
  const { server, base, registry } = await withPortal({ inspector: greenInspector });
  try {
    const cookie = await signIn(base);
    const headers = { cookie, accept: 'application/json' };

    // This owner is not a fleet admin, so setup opens product onboarding, not fleet setup.
    const landing = await fetch(base + '/ui/setup', { headers: { cookie }, redirect: 'manual' });
    assert.equal(landing.status, 303);
    assert.equal(landing.headers.get('location'), '/ui/setup/product');
    const page = await fetch(base + '/ui/setup', { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Flo - your scrum master/);
    assert.match(html, /\/ui\/flow-client\.js/);
    assert.match(html, /data-mode="product"/);
    assert.match(html, /<h1>Enable your product for the fleet<\/h1>/);
    assert.match(html, /Flo will ask a few quick questions so the fleet's agents can work on your product\. Pick an answer each time\. No forms\./);
    assert.match(html, /Your product/);
    assert.doesNotMatch(html, /[Pp]roject/, 'product onboarding never says project');
    assert.doesNotMatch(html, /id="fleet-card"|Fleet setup/, 'product onboarding has no fleet checklist');
    assert.match(html, /class="mascot"/);
    assert.match(html, /\/ui\/flow-mascot\.webp/);
    assert.match(html, /id="flow-step"/);
    assert.match(html, /id="wordmark"/);
    assert.match(html, /id="flow-answers"/);
    assert.match(html, /#040c18/);

    const mascot = await fetch(base + '/ui/flow-mascot.webp');
    assert.equal(mascot.status, 200);
    assert.equal(mascot.headers.get('content-type'), 'image/webp');
    assert.ok((await mascot.arrayBuffer()).byteLength > 1000);

    const script = await fetch(base + '/ui/flow-client.js');
    assert.equal(script.status, 200);
    const js = await script.text();
    assert.match(js, /\/portal-api\/guided-setup/);
    assert.doesNotMatch(html, /Type your answer here/);
    assert.doesNotMatch(js, /Type your answer/);
    assert.match(js, /\/portal-api\/scope-available/);
    assert.match(js, /\/portal-api\/repo-check/);
    assert.match(js, /\/portal-api\/new-product\/plan/);
    assert.match(js, /\/portal-api\/products/);
    assert.match(js, /credentials: 'same-origin'/);

    const ctx = await fetch(base + '/portal-api/setup-context', { headers });
    assert.equal(ctx.status, 200);
    assert.equal(((await ctx.json()) as { principal: string }).principal, 'pat-owner');

    const scope = await fetch(base + '/portal-api/scope-available?id=widget-shop', { headers });
    assert.equal(scope.status, 200);
    assert.equal(((await scope.json()) as { available: boolean }).available, true);

    const repo = await fetch(base + '/portal-api/repo-check', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'pub/x' }),
    });
    assert.equal(repo.status, 200);
    const checked = (await repo.json()) as { repo: string; verdict: string };
    assert.equal(checked.repo, 'pub/x');
    assert.equal(checked.verdict, 'ok');

    const plan = await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop&scope_id=widget-shop', { headers });
    assert.equal(plan.status, 200);
    assert.equal(((await plan.json()) as { configured: boolean }).configured, false);

    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        productId: 'widget-shop',
        name: 'Widget Shop',
        purpose: 'our customers store',
        kind: 'existing',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 201);
    const saved = (await save.json()) as { product: { productId: string; owner?: string } };
    assert.equal(saved.product.productId, 'widget-shop');
    assert.equal(saved.product.owner, 'pat-owner');
    assert.equal((await registry.get('widget-shop'))?.name, 'Widget Shop');

    const taken = await fetch(base + '/portal-api/scope-available?id=widget-shop', { headers });
    assert.equal(((await taken.json()) as { available: boolean }).available, false);
  } finally { server.close(); }
});

test('configured new-product plan succeeds with the session', async () => {
  const settings = new InMemoryAdminSettingsStore();
  await settings.put(fillSettings({
    company_name: 'Acme',
    cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
    new_product: {
      github_org: 'acme',
      repo_name_rule: 'app-{scope_id}',
      repo_visibility: 'private',
      backlog_tool: 'github',
      board_title_rule: '{name} board',
      board_columns: ['Backlog', 'Done'],
    },
  }), 'admin');
  const { server, base } = await withPortal({ settings });
  try {
    const cookie = await signIn(base);
    const plan = await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop&scope_id=widget-shop', {
      headers: { cookie, accept: 'application/json' },
    });
    assert.equal(plan.status, 200);
    const body = (await plan.json()) as { configured: boolean; repo: string; title: string };
    assert.equal(body.configured, true);
    assert.equal(body.repo, 'acme/app-widget-shop');
    assert.equal(body.title, 'Widget Shop board');
    const ctx = await fetch(base + '/portal-api/setup-context', { headers: { cookie, accept: 'application/json' } });
    assert.equal(((await ctx.json()) as { company: string; newProductConfigured: boolean }).company, 'Acme');
    const branded = await fetch(base + '/ui/setup', { headers: { cookie } });
    assert.equal(branded.status, 200);
    assert.match(await branded.text(), /<span class="co">Acme<\/span><span class="sep" aria-hidden="true">\|<\/span><span class="portal">Product portal<\/span>/);
  } finally { server.close(); }
});

test('repo check and Save work when the portal uses the file config store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-setup-'));
  const sessions = new MemorySessionStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(dir),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    sessions,
    fetch: async () => new Response('{}', { status: 404 }),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const cookie = await signIn(base);
    const repo = await fetch(base + '/portal-api/repo-check', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ repo: 'example-org/widget-shop' }),
    });
    assert.equal(repo.status, 200, await repo.text());
    const save = await fetch(base + '/portal-api/products', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        productId: 'file-store-shop', name: 'File Store Shop', kind: 'existing',
        repos: ['example-org/file-store-shop'], techLead: 'tl.lee', pm: 'pat-owner',
      }),
    });
    assert.equal(save.status, 201, await save.text());
  } finally { server.close(); }
});
