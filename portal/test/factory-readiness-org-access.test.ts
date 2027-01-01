// The fleet admin's GitHub organization is checked through the fleet's GitHub Apps in the factory
// (docs/guided-setup.md, "The fleet admin's GitHub organization is checked through the fleet's GitHub Apps").
// The Portal has no direct internet egress, so it never asks GitHub itself. The factory here is a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { FactoryReadiness } from '../src/setup/factory-readiness.ts';
import { MemorySessionStore } from '../src/session.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { fleetReadiness } from '../src/setup/guided.ts';
import { fillSettings } from '../src/admin/schema.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
type Owner = { org?: string; installed?: boolean; repositorySelection?: string; error?: string };
type AppAnswer = { status: number; body?: unknown };

function fakeFactory(apps: (id: string) => AppAnswer) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/v1/registry/agents') return json(200, ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    const m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/github-app\/installations$/.exec(url.pathname);
    if (m) { const a = apps(decodeURIComponent(m[1]!)); return json(a.status, a.body ?? {}); }
    return json(404, { error: 'not_found' });
  }) as typeof fetch;
  return { fetchFn, calls };
}

// The shape of the factory's list_github_app_installations answer (agent-factory control-plane, github-app-install.ts).
const owners = (list: Owner[]): AppAnswer => ({ status: 200, body: { configured: true, owners: list.map((o) => ({ installed: true, repositorySelection: 'all', repositories: [], ...o })) } });

function reader(apps: (id: string) => AppAnswer, now: () => number = Date.now) {
  const { fetchFn, calls } = fakeFactory(apps);
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:admin', { accessToken: 'tok-1', tokenEndpoint: 'http://factory.test/token', clientId: 'c', resource: 'r' } as never);
  const fr = new FactoryReadiness({ factoryUrl: 'http://factory.test', sessions, fetch: fetchFn, env: {}, now });
  return { fr, session, sessions, calls };
}

async function check(apps: (id: string) => AppAnswer, org = 'widget-co') {
  const { fr, session, calls } = reader(apps);
  const item = await fr.orgAccessFor(session, org);
  assert.ok(calls.every((c) => c.startsWith('GET ')), 'the check only reads');
  assert.ok(calls.every((c) => !/github\.com/.test(c)), 'the portal never calls GitHub itself');
  return item;
}

test('every fleet agent\'s app installed on the organization: Ready', async () => {
  const item = await check(() => owners([{ org: 'other' }, { org: 'Widget-Co', repositorySelection: 'selected' }]));
  assert.equal(item.id, 'github-org');
  assert.equal(item.label, 'Fleet can reach the GitHub organization widget-co');
  assert.equal(item.state, 'ready', item.detail);
  assert.equal(item.detail, "Ready: all six fleet agents' GitHub Apps are installed on widget-co. Each product team enables its own repos for them during product onboarding.");
});

test('no fleet agent has a GitHub App yet: Not checked, and says it will check once the apps are installed', async () => {
  const item = await check(() => ({ status: 404 }));
  assert.equal(item.state, 'not-checked');
  assert.equal(item.detail, "Not checked yet: I'll check that the fleet can reach widget-co once its GitHub Apps are installed.");
});

test('apps configured but installed nowhere: still Not checked, never Ready', async () => {
  const item = await check(() => ({ status: 200, body: { configured: true, owners: [] } }));
  assert.equal(item.state, 'not-checked');
  assert.match(item.detail, /once its GitHub Apps are installed/);
});

test('an app installed only on another organization: Not ready, naming where it is installed', async () => {
  const item = await check((id) => (id === 'acme-rev' ? owners([{ org: 'other-org' }]) : owners([{ org: 'widget-co' }])));
  assert.equal(item.state, 'not-ready', item.detail);
  assert.match(item.detail, /Rev \(acme-rev\): its GitHub App is installed on other-org, not on widget-co/);
  assert.match(item.detail, /Flo, Archie, Cody, Tessa, Thanos reach widget-co/);
});

test('the factory refusing every app (HTTP 403): Not checked, said once for all six', async () => {
  const item = await check(() => ({ status: 403 }));
  assert.equal(item.state, 'not-checked');
  assert.equal(item.detail, 'Not checked: all six fleet agents: the factory refused to show its GitHub App (HTTP 403).');
});

test('some apps reach the organization and the rest have no app yet: Not checked, access is not claimed', async () => {
  const item = await check((id) => (id === 'acme-flow' ? owners([{ org: 'widget-co' }]) : { status: 404 }));
  assert.equal(item.state, 'not-checked');
  assert.match(item.detail, /Flo reaches widget-co/);
  assert.doesNotMatch(item.detail, /^Ready/);
});

test('with no factory, the readiness list and the chat check say the organization is not checked', async () => {
  const items = fleetReadiness(fillSettings({ new_product: { github_org: 'widget-co' } }), []);
  const org = items.find((i) => i.id === 'github-org')!;
  assert.equal(org.state, 'not-checked');
  assert.equal(org.label, 'Fleet can reach the GitHub organization widget-co');
  assert.match(org.detail, /not pointed at a factory/);
  assert.equal(fleetReadiness(fillSettings({}), []).find((i) => i.id === 'github-org')!.detail, 'Not checked yet: no GitHub organization is saved yet.');

  const server = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', isAdmin: () => true,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'user:admin', returnTo: '/ui/setup' }), redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const r = await fetch(base + '/portal-api/github-org-access?org=widget-co', { headers: { cookie } });
    assert.equal(r.status, 200);
    const body = await r.json() as { item: { state: string; detail: string } };
    assert.equal(body.item.state, 'not-checked');
    assert.equal((await fetch(base + '/portal-api/github-org-access?org=not%20an%20org', { headers: { cookie } })).status, 400);
    assert.equal((await fetch(base + '/portal-api/github-org-access?org=acme-', { headers: { cookie } })).status, 400);
    assert.equal((await fetch(base + '/portal-api/github-org-access?org=widget-co')).status, 401);
  } finally { server.close(); }
});

test('an app installed on selected repos only reaches the organization: product teams enable their own repos', async () => {
  const item = await check((id) => owners([{ org: 'widget-co', repositorySelection: id === 'acme-cody' ? 'selected' : 'all' }]));
  assert.equal(item.state, 'ready', item.detail);
  assert.match(item.detail, /Each product team enables its own repos for them during product onboarding/);
  // The others may use every repo of the organization: that is said, and stops nothing.
  assert.match(item.detail, /Warning: Flo, Archie, Rev, Tessa and Thanos may use all repositories of widget-co\. A GitHub owner limits them: Choose "Only select repositories"/);
});

test('each app\'s row says whether it may use all repositories, with GitHub\'s page to change that', async () => {
  const perms = { administration: 'write', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'write', metadata: 'read', workflows: 'write', actions: 'write', organization_projects: 'write', installation_repositories: 'write' };
  const { fr, session } = reader((id) => owners([{ org: 'widget-co', repositorySelection: ({ 'acme-flow': 'all', 'acme-rev': undefined } as Record<string, string | undefined>)[id] ?? (id === 'acme-rev' ? undefined : 'selected'), permissions: perms, installationId: 77 } as Owner]));
  const r = await fr.fleetAppRows(session, 'widget-co');
  assert.ok('rows' in r);
  const row = (role: string) => r.rows.find((x) => x.role === role)!;
  assert.deepEqual([row('flow').state, row('flow').selection, row('flow').settingsUrl], ['installed', 'all', 'https://github.com/organizations/widget-co/settings/installations/77']);
  assert.deepEqual([row('cody').selection, row('rev').selection], ['selected', undefined]);
});

test('an installation whose repository selection the factory did not report still reaches the organization', async () => {
  const item = await check(() => owners([{ org: 'widget-co', repositorySelection: undefined }]));
  assert.equal(item.state, 'ready', item.detail);
  assert.match(item.detail, /Not known: whether Flo, .* and Thanos may use all repositories or only chosen ones, because the factory does not say\./);
});

test('the factory could not read the installation from GitHub: Not checked, with the reason', async () => {
  const item = await check(() => owners([{ org: 'widget-co', repositorySelection: undefined, error: 'github_unavailable' }]));
  assert.equal(item.state, 'not-checked');
  assert.match(item.detail, /could not read its installation on widget-co \(github_unavailable\)/);
});

test('apps chosen for the organization but not installed there yet: Not checked, with the once-installed message', async () => {
  const item = await check(() => owners([{ org: 'widget-co', installed: false, error: 'not_installed', repositorySelection: undefined }]));
  assert.equal(item.state, 'not-checked');
  assert.equal(item.detail, "Not checked yet: I'll check that the fleet can reach widget-co once its GitHub Apps are installed.");
});

test('an older answer that lists repositories only cannot show whole-organization access: Not checked', async () => {
  const item = await check(() => ({ status: 200, body: { repositories: ['widget-co/web'], permissions: {} } }));
  assert.equal(item.state, 'not-checked');
});

test('the check is reused for one session and organization for about a minute, then read again', async () => {
  let t = 1_000_000;
  const { fr, session, sessions, calls } = reader(() => owners([{ org: 'widget-co' }]), () => t);
  await fr.orgAccessFor(session, 'widget-co');
  const first = calls.length;
  assert.ok(first > 0);
  t += 30_000;
  await fr.orgAccessFor(session, 'Widget-Co');
  assert.equal(calls.length, first, 'read once within the minute');
  await fr.orgAccessFor(session, 'other-org');
  assert.ok(calls.length > first, 'another organization is read');
  const other = sessions.create('user:other', { accessToken: 'tok-2', tokenEndpoint: 'http://factory.test/token', clientId: 'c', resource: 'r' } as never);
  const before = calls.length;
  await fr.orgAccessFor(other, 'widget-co');
  assert.ok(calls.length > before, 'another session is read');
  t += 61_000;
  const again = calls.length;
  await fr.orgAccessFor(session, 'widget-co');
  assert.ok(calls.length > again, 'read again after a minute');
});

test('an organization name with a trailing hyphen is refused on the client and the server', async () => {
  const js = await (await import('node:fs/promises')).readFile(new URL('../src/ui/flow-client.js', import.meta.url), 'utf8');
  const clientOrg = new RegExp(/var ORG = \/(.*)\/;/.exec(js)![1]!);
  for (const bad of ['acme-', '-acme', 'ac--me-', 'a'.repeat(40)]) assert.equal(clientOrg.test(bad), false, bad);
  for (const good of ['acme', 'widget-co', 'a1-b2-c3', 'a'.repeat(39)]) assert.equal(clientOrg.test(good), true, good);
  const { validateSettings } = await import('../src/admin/schema.ts');
  assert.match(validateSettings({ new_product: { github_org: 'acme-' } }).join('\n'), /GitHub organization/);
  assert.deepEqual(validateSettings({ new_product: { github_org: 'widget-co' } }), []);
});
