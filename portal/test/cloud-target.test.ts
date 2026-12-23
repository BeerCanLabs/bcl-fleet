// GA gap 9: the fleet admin settings accept only aws or gcp as the cloud target (docs/guided-setup.md, "Cloud target").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FileAdminSettingsStore, InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { missingNewProductSettings, validateSettings } from '../src/admin/schema.ts';
import { adminSettingsPage } from '../src/ui/html.ts';

const complete = {
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
  new_product: {
    github_org: 'acme', repo_name_rule: 'app-{scope_id}', repo_visibility: 'private', repo_template: '', base_branch: 'main',
    required_checks: ['test'], backlog_tool: 'github', board_title_rule: '{name} board',
    board_columns: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], board_template_project: '', jira_project_key_rule: '',
  },
  draft: { answer: 'already-adopted', drafting_table: 'acme/drafting-table' },
};

async function withPortal(settings: InMemoryAdminSettingsStore | FileAdminSettingsStore = new InMemoryAdminSettingsStore()) {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    adminSettings: settings,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => true,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal: 'user:pat', returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { server, base, cookie };
}

const put = (base: string, cookie: string, path: string, body: unknown) =>
  fetch(base + path, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('the cloud target accepts aws, gcp and empty, and refuses azure and other clouds', () => {
  for (const t of ['aws', 'gcp', '']) assert.deepEqual(validateSettings({ cloud: { target: t } }), [], t);
  for (const t of ['azure', 'other-cloud', 'AWS', 'google']) {
    assert.deepEqual(validateSettings({ cloud: { target: t } }), ['Cloud target must be aws or gcp'], t);
  }
});

test('a cloud target other than aws or gcp does not count as set for new-product setup', () => {
  const s = { ...complete, cloud: { ...complete.cloud, target: 'azure' } } as never;
  assert.ok(missingNewProductSettings(s).some((m) => m.key === 'cloud.target'));
  assert.ok(!missingNewProductSettings(complete as never).some((m) => m.key === 'cloud.target'));
});

test('both settings JSON routes refuse azure and other clouds with 400 and keep the saved cloud', async () => {
  const { server, base, cookie } = await withPortal();
  try {
    assert.equal((await put(base, cookie, '/api/admin/settings', complete)).status, 200);
    for (const path of ['/api/admin/settings', '/portal-api/fleet-settings']) {
      for (const t of ['azure', 'other-cloud']) {
        const res = await put(base, cookie, path, { ...complete, cloud: { ...complete.cloud, target: t } });
        assert.equal(res.status, 400, path + ' ' + t);
        const body = await res.json() as { error: string; errors: string[] };
        assert.equal(body.error, 'settings_invalid');
        assert.deepEqual(body.errors, ['Cloud target must be aws or gcp']);
      }
      assert.equal((await put(base, cookie, path, { ...complete, cloud: { ...complete.cloud, target: 'gcp', region: 'us-central1' } })).status, 200, path);
      assert.equal((await put(base, cookie, path, complete)).status, 200, path);
    }
    const got = await (await fetch(base + '/api/admin/settings', { headers: { cookie } })).json() as typeof complete;
    assert.equal(got.cloud.target, 'aws');
  } finally { server.close(); }
});

test('an azure cloud target saved earlier is still read, but new-product setup names the cloud target as missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-target-'));
  const earlier = { ...complete, cloud: { ...complete.cloud, target: 'azure' }, updated: { by: 'user:pat', at: '2026-12-01T00:00:00Z' } };
  await writeFile(join(dir, 'fleet-settings.json'), JSON.stringify(earlier));
  const { server, base, cookie } = await withPortal(new FileAdminSettingsStore(dir));
  try {
    const got = await (await fetch(base + '/api/admin/settings', { headers: { cookie } })).json() as typeof complete;
    assert.equal(got.cloud.target, 'azure');
    const plan = await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop', { headers: { cookie } });
    const body = await plan.json() as { configured?: boolean; missing?: Array<{ key: string }>; message?: string };
    assert.equal(body.configured, false, JSON.stringify(body));
    assert.ok((body.missing ?? []).some((m) => m.key === 'cloud.target'), JSON.stringify(body));
    const ready = await (await fetch(base + '/portal-api/fleet-settings', { headers: { cookie } })).json() as { readiness: Array<{ id: string; state: string; detail: string }> };
    const fc = ready.readiness.find((x) => x.id === 'fleet-config')!;
    assert.equal(fc.state, 'missing');
    assert.match(fc.detail, /Cloud target/);
    const reg = await fetch(base + '/portal-api/products', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'widget-shop', name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat' }) });
    assert.equal(reg.status, 409, await reg.clone().text());
    // Saving the earlier settings unchanged is refused until the cloud target is aws or gcp.
    assert.equal((await put(base, cookie, '/portal-api/fleet-settings', earlier)).status, 400);
    assert.equal((await put(base, cookie, '/portal-api/fleet-settings', complete)).status, 200);
    const after = await (await fetch(base + '/portal-api/new-product/plan?name=Widget%20Shop', { headers: { cookie } })).json() as { configured?: boolean };
    assert.equal(after.configured, true);
  } finally { server.close(); }
});

test('guided setup does not offer to keep a saved cloud target other than aws or gcp, and the old settings hint no longer lists azure', async () => {
  const { server, base } = await withPortal();
  try {
    const js = await (await fetch(base + '/ui/flow-client.js')).text();
    assert.match(js, /var list = knownCloud\(cur\) \? keepButton\(cur/);
    assert.doesNotMatch(js, /Azure/);
  } finally { server.close(); }
  const page = adminSettingsPage({ settings: complete as never });
  assert.doesNotMatch(page, /azure/i);
  assert.match(page, /aws or gcp/);
});

test('the fleet configuration recap asks which cloud again instead of offering Save while its cloud target is not aws or gcp', async () => {
  const { server, base } = await withPortal();
  try {
    const js = await (await fetch(base + '/ui/flow-client.js')).text();
    // The guard runs at the start of the recap, which a resumed session also reaches.
    assert.match(js, /function cloudCannotBeSaved\(\) \{\s*var t = f && f\.cloud \? f\.cloud\.target : '';\s*return !!t && !knownCloud\(t\);/);
    assert.match(js, /function fleetRecap\(\) \{\s*if \(cloudCannotBeSaved\(\)\) \{[\s\S]*?return askFleet\('cloud'\);/);
    assert.match(js, /if \(k === 'recap' \|\| !FLEET\[k\]\) return fleetRecap\(\);/);
  } finally { server.close(); }
});

test('a cloud target naming an inherited object property, such as constructor, is not aws or gcp for the recap, the Keep button or the recap cloud name', async () => {
  const { server, base } = await withPortal();
  try {
    const js = await (await fetch(base + '/ui/flow-client.js')).text();
    const start = js.indexOf("var CLOUD_NAMES = { aws: 'AWS', gcp: 'Google Cloud (GCP)' };");
    const end = js.indexOf('var DRAFT_ANSWERS');
    assert.ok(start > 0 && end > start, 'cloud name helpers are in the client');
    const helpers = new Function(js.slice(start, end) + '; return { knownCloud, cloudName };')() as { knownCloud: (t: unknown) => boolean; cloudName: (t: unknown) => string };
    assert.equal(helpers.knownCloud('aws'), true);
    assert.equal(helpers.knownCloud('gcp'), true);
    for (const t of ['azure', 'other-cloud', 'AWS', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', '', undefined]) {
      assert.equal(helpers.knownCloud(t), false, String(t));
      assert.equal(helpers.cloudName(t), '', String(t));
    }
    assert.equal(helpers.cloudName('gcp'), 'Google Cloud (GCP)');
    // The Keep button on the cloud question and the recap's cloud name use the same check.
    assert.match(js, /var list = knownCloud\(cur\) \? keepButton\(/);
    assert.match(js, /case 'cloud': return cloudName\(f\.cloud\.target\) \|\| f\.cloud\.target \|\| '\(not set\)';/);
  } finally { server.close(); }
});
