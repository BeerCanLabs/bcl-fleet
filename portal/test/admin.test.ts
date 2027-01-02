import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  EMPTY_SETTINGS,
  fillSettings,
  missingNewProductSettings,
  missingSettingsMessage,
  validateSettings,
  withFleetDefaults,
  withoutFleetDefaults,
  wordmarkText,
} from '../src/admin/schema.ts';
import { FileAdminSettingsStore, InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { newProductPlan } from '../src/admin/plan.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';

const complete = fillSettings({
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
  new_product: {
    github_org: 'acme',
    repo_name_rule: 'app-{scope_id}',
    repo_visibility: 'private',
    backlog_tool: 'github',
    board_title_rule: '{name} board',
    board_columns: 'Backlog, Ready, Done',
  },
});

test('empty settings are valid to save and name only what the fleet cannot decide as missing', () => {
  assert.deepEqual(validateSettings(EMPTY_SETTINGS), []);
  const missing = missingNewProductSettings(EMPTY_SETTINGS);
  // Environment, repo naming rule and board naming rule have fleet defaults, so they are never missing.
  assert.deepEqual(missing.map((m) => m.label), [
    'Company name',
    'Cloud target',
    'Cloud region',
    'GitHub organization for new repos',
    'Board tool',
  ]);
  assert.match(missingSettingsMessage(missing), /Company name/);
  assert.match(missingSettingsMessage(missing), /Cloud target/);
});

test('cloud section validation rejects bad target, region and environment', () => {
  assert.match(validateSettings({ cloud: { target: 'AWS' } }).join('\n'), /Cloud target/);
  assert.match(validateSettings({ cloud: { region: 'US East' } }).join('\n'), /Cloud region/);
  assert.match(validateSettings({ cloud: { environment: 'DevSpace' } }).join('\n'), /Cloud environment/);
  assert.deepEqual(validateSettings({ cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' } }), []);
});

test('settings refuse secrets and secret-named keys', async () => {
  const s = new InMemoryAdminSettingsStore();
  await assert.rejects(s.put({ company_name: 'ghp_' + 'a'.repeat(36) }, 'admin'), /secret_rejected/);
  await assert.rejects(s.put({ cloud: { api_key: 'not-a-real-key' } }, 'admin'), /never secrets/);
  await assert.rejects(s.put({ new_product: { github_token: 'x' } }, 'admin'), /never secrets/);
});

test('store persists company, cloud and new-product settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-admin-'));
  try {
    await new FileAdminSettingsStore(dir).put(complete, 'admin');
    const latest = await new FileAdminSettingsStore(dir).get();
    assert.equal(latest.company_name, 'Acme');
    assert.equal(latest.cloud.target, 'aws');
    assert.equal(latest.cloud.region, 'us-east-1');
    assert.equal(latest.new_product.github_org, 'acme');
    assert.equal(latest.new_product.board_title_rule, '{name} board');
    assert.deepEqual(latest.new_product.board_columns, ['Backlog', 'Ready', 'Done']);
  } finally { await rm(dir, { recursive: true }); }
});

test('new-product plan uses saved values and names a missing setting', () => {
  const plan = newProductPlan(complete, { name: 'Flow Test Product', scope_id: 'flow-test-product' });
  assert.equal(plan.configured, true);
  if (!plan.configured) throw new Error('expected a configured plan');
  assert.equal(plan.repo, 'acme/app-flow-test-product');
  assert.equal(plan.title, 'Flow Test Product board');
  assert.equal(plan.visibility, 'private');
  assert.equal(plan.cloud.environment, 'devspace');
  assert.equal(plan.company_name, 'Acme');

  const partial = fillSettings({ ...complete, cloud: { ...complete.cloud, region: '' } });
  const blocked = newProductPlan(partial, { name: 'Widget' });
  assert.equal(blocked.configured, false);
  if (blocked.configured) throw new Error('expected a blocked plan');
  assert.deepEqual(blocked.missing.map((m) => m.label), ['Cloud region']);
  assert.equal(blocked.message, 'A fleet admin needs to fill in: Cloud region.');
});

test('wordmark uses the saved company name', () => {
  assert.equal(wordmarkText(''), 'Product portal');
  assert.equal(wordmarkText('Acme'), 'Acme | Product portal');
});

async function signIn(base: string, principal = 'fleet-admin') {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/admin/settings' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}

async function withPortal(opts: { admin?: boolean } = {}) {
  const settings = new InMemoryAdminSettingsStore();
  const sessions = new MemorySessionStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    adminSettings: settings,
    sessions,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => opts.admin ?? true,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = await signIn(base);
  return { server, base, settings, cookie };
}

test('admin can save settings over HTTP and see the saved values', async () => {
  const { server, base, cookie } = await withPortal();
  try {
    // The old admin form address leads to the guided chat (#103).
    const empty = await fetch(base + '/ui/admin/settings', { headers: { cookie }, redirect: 'manual' });
    assert.equal(empty.status, 303);
    assert.equal(empty.headers.get('location'), '/ui/setup?fleet=1');

    const put = await fetch(base + '/api/admin/settings', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(complete),
    });
    assert.equal(put.status, 200);
    const saved = await put.json() as typeof complete;
    assert.equal(saved.company_name, 'Acme');
    assert.equal(saved.cloud.region, 'us-east-1');

    const got = await (await fetch(base + '/api/admin/settings', { headers: { cookie } })).json() as typeof complete;
    assert.equal(got.company_name, 'Acme');
    assert.equal(got.cloud.region, 'us-east-1');
    assert.equal(got.new_product.github_org, 'acme');
    const setup = await (await fetch(base + '/ui/setup', { headers: { cookie } })).text();
    assert.match(setup, /<span class="co">Acme<\/span>/);

    const home = await (await fetch(base + '/', { headers: { cookie } })).text();
    assert.match(home, /Acme/);
    assert.match(home, /Product portal/);
  } finally { server.close(); }
});

test('brand-new product setup names a missing setting instead of failing silently', async () => {
  const { server, base, settings, cookie } = await withPortal();
  try {
    await settings.put({ ...complete, new_product: { ...complete.new_product, github_org: '' } }, 'tester');
    const api = await fetch(base + '/api/new-product/plan?name=Widget%20Shop', { headers: { cookie } });
    assert.equal(api.status, 409);
    const body = await api.json() as { configured: boolean; message: string; missing: Array<{ label: string }> };
    assert.equal(body.configured, false);
    assert.match(body.message, /GitHub organization for new repos/);
    assert.deepEqual(body.missing.map((m) => m.label), ['GitHub organization for new repos']);

    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'pat-owner', returnTo: '/ui/setup' }), redirect: 'manual' });
    const owner = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const page = await (await fetch(base + '/ui/setup?name=Widget%20Shop', { headers: { cookie: owner } })).text();
    assert.match(page, /GitHub organization for new repos/);
    assert.match(page, /A fleet admin needs to fill in/);
    const chatPlan = await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop&scope_id=widget-shop', {
      headers: { cookie, accept: 'application/json' },
    });
    assert.equal(chatPlan.status, 200);
    const chatBody = await chatPlan.json() as { configured: boolean; message: string };
    assert.equal(chatBody.configured, false);
    assert.match(chatBody.message, /GitHub organization for new repos/);

    const chatPage = await (await fetch(base + '/ui/setup', { headers: { cookie } })).text();
    assert.match(chatPage, /Flo - your scrum master/);

    await settings.put(complete, 'tester');
    const planRes = await fetch(base + '/api/new-product/plan?name=Widget%20Shop', { headers: { cookie } });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json() as { repo: string; cloud: { target: string } };
    assert.equal(plan.repo, 'acme/app-widget-shop');
    assert.equal(plan.cloud.target, 'aws');
    // The one-page setup works the repo's name out as the person types, by the plan call below; with all settings there it asks for none.
    const ready = await (await fetch(base + '/ui/setup?name=Widget%20Shop', { headers: { cookie } })).text();
    assert.doesNotMatch(ready, /A fleet admin needs to fill in/);
    const readyRes = await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop&scope_id=widget-shop', {
      headers: { cookie, accept: 'application/json' },
    });
    const readyPlan = await readyRes.json() as { configured: boolean; repo: string; cloud: { target: string; region: string; environment: string } };
    assert.equal(readyPlan.configured, true);
    assert.equal(readyPlan.repo, 'acme/app-widget-shop');
    assert.equal(readyPlan.cloud.target, 'aws');
    assert.equal(readyPlan.cloud.region, 'us-east-1');
    assert.equal(readyPlan.cloud.environment, 'devspace');
  } finally { server.close(); }
});

test('non-admin cannot read or save admin settings; secret writes are refused', async () => {
  const denied = await withPortal({ admin: false });
  try {
    assert.equal((await fetch(denied.base + '/ui/admin/settings', { headers: { cookie: denied.cookie } })).status, 403);
    assert.equal((await fetch(denied.base + '/api/admin/settings', { headers: { cookie: denied.cookie } })).status, 403);
  } finally { denied.server.close(); }

  const { server, base, cookie } = await withPortal();
  try {
    const secret = await fetch(base + '/api/admin/settings', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ company_name: 'AKIA' + 'A'.repeat(16) }),
    });
    assert.equal(secret.status, 400);
    const err = await secret.json() as { error: string };
    assert.equal(err.error, 'secret_rejected');
  } finally { server.close(); }
});

test('the old admin settings form address leads a fleet admin to the guided chat and refuses others', async () => {
  const { server, base, cookie } = await withPortal();
  try {
    const post = await fetch(base + '/ui/admin/settings', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ company_name: 'Northwind' }),
      redirect: 'manual',
    });
    assert.equal(post.status, 303);
    assert.equal(post.headers.get('location'), '/ui/setup?fleet=1');
    const got = await (await fetch(base + '/api/admin/settings', { headers: { cookie } })).json() as { company_name: string };
    assert.equal(got.company_name, '', 'the old form address no longer saves settings');
    assert.equal((await fetch(base + '/ui/admin/settings', { redirect: 'manual' })).status, 401);
  } finally { server.close(); }
  const denied = await withPortal({ admin: false });
  try {
    assert.equal((await fetch(denied.base + '/ui/admin/settings', { headers: { cookie: denied.cookie }, redirect: 'manual' })).status, 403);
  } finally { denied.server.close(); }
});

test('the fleet defaults fill only empty settings, and a plan from just the asked answers uses them', () => {
  const asked = fillSettings({
    company_name: 'Acme',
    cloud: { target: 'aws', region: 'us-east-1' },
    new_product: { github_org: 'acme', backlog_tool: 'github' },
  });
  const d = withFleetDefaults(asked);
  assert.equal(d.cloud.environment, 'dev');
  assert.equal(d.new_product.repo_name_rule, '{scope_id}');
  assert.equal(d.new_product.repo_visibility, 'private');
  assert.equal(d.new_product.repo_template, '', 'new repos start empty');
  assert.equal(d.new_product.base_branch, '', "the new repo's default branch");
  assert.deepEqual(d.new_product.required_checks, [], 'no extra required checks');
  assert.equal(d.new_product.board_title_rule, '{name}');
  assert.deepEqual(d.new_product.board_columns, ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
  assert.equal(d.new_product.board_template_project, '');
  assert.equal(d.new_product.jira_project_key_rule, '{SCOPE}');
  assert.equal(asked.new_product.repo_name_rule, '', 'the saved settings are not changed');
  assert.deepEqual(missingNewProductSettings(asked), []);
  const plan = newProductPlan(asked, { name: 'Widget Shop', scope_id: 'widget-shop' });
  assert.equal(plan.configured, true);
  if (plan.configured) {
    assert.equal(plan.repo, 'acme/widget-shop');
    assert.equal(plan.visibility, 'private');
    assert.equal(plan.title, 'Widget Shop');
    assert.deepEqual(plan.columns, ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
  }
  // Saved values stay as they are.
  const saved = withFleetDefaults(fillSettings({ ...asked, cloud: { ...asked.cloud, environment: 'devspace' }, new_product: { ...asked.new_product, repo_name_rule: 'app-{scope_id}', board_columns: ['Todo', 'Done'] } }));
  assert.equal(saved.cloud.environment, 'devspace');
  assert.equal(saved.new_product.repo_name_rule, 'app-{scope_id}');
  assert.deepEqual(saved.new_product.board_columns, ['Todo', 'Done']);
});

test('a setting equal to its fleet default is saved empty, so a later change to the defaults reaches the fleet', () => {
  const out = withoutFleetDefaults({
    company_name: 'Acme',
    cloud: { target: 'aws', region: 'us-east-1', environment: 'dev' },
    new_product: {
      github_org: 'acme', repo_name_rule: '{scope_id}', repo_visibility: 'private', board_title_rule: '{name}',
      board_columns: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], jira_project_key_rule: '{SCOPE}', backlog_tool: 'github',
    },
  }) as ReturnType<typeof fillSettings>;
  assert.equal(out.cloud.environment, '');
  assert.equal(out.new_product.repo_name_rule, '');
  assert.equal(out.new_product.repo_visibility, '');
  assert.equal(out.new_product.board_title_rule, '');
  assert.deepEqual(out.new_product.board_columns, []);
  assert.equal(out.new_product.jira_project_key_rule, '');
  assert.equal(out.new_product.github_org, 'acme', 'asked settings are kept');
  const back = withFleetDefaults(fillSettings(out));
  assert.equal(back.cloud.environment, 'dev');
  assert.deepEqual(back.new_product.board_columns, ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
  // A value the admin chose is kept, and anything that is not an object is left for validation to refuse.
  const chosen = withoutFleetDefaults({ cloud: { environment: 'devspace' }, new_product: { repo_name_rule: 'app-{scope_id}', board_columns: ['Todo', 'Done'] } }) as ReturnType<typeof fillSettings>;
  assert.equal(chosen.cloud.environment, 'devspace');
  assert.equal(chosen.new_product.repo_name_rule, 'app-{scope_id}');
  assert.deepEqual(chosen.new_product.board_columns, ['Todo', 'Done']);
  assert.equal(withoutFleetDefaults(null), null);
});
