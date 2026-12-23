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
type Owner = { org?: string; installed?: boolean };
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

const owners = (list: Owner[]): AppAnswer => ({ status: 200, body: { configured: true, owners: list.map((o) => ({ installed: true, repositories: [], ...o })) } });

async function check(apps: (id: string) => AppAnswer, org = 'widget-co') {
  const { fetchFn, calls } = fakeFactory(apps);
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:admin', { accessToken: 'tok-1', tokenEndpoint: 'http://factory.test/token', clientId: 'c', resource: 'r' } as never);
  const fr = new FactoryReadiness({ factoryUrl: 'http://factory.test', sessions, fetch: fetchFn, env: {} });
  const item = await fr.orgAccessFor(session, org);
  assert.ok(calls.every((c) => c.startsWith('GET ')), 'the check only reads');
  assert.ok(calls.every((c) => !/github\.com/.test(c)), 'the portal never calls GitHub itself');
  return item;
}

test('every fleet agent\'s app installed on the organization: Ready', async () => {
  const item = await check(() => owners([{ org: 'other' }, { org: 'Widget-Co' }]));
  assert.equal(item.id, 'github-org');
  assert.equal(item.label, 'Fleet can reach the GitHub organization widget-co');
  assert.equal(item.state, 'ready', item.detail);
  assert.equal(item.detail, "Ready: all six fleet agents' GitHub Apps are installed on widget-co.");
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
  assert.match(item.detail, /Flow, Archie, Cody, Tessa, Thanos reach widget-co/);
});

test('the factory refusing every app (HTTP 403): Not checked, said once for all six', async () => {
  const item = await check(() => ({ status: 403 }));
  assert.equal(item.state, 'not-checked');
  assert.equal(item.detail, 'Not checked: all six fleet agents: the factory refused to show its GitHub App (HTTP 403).');
});

test('some apps reach the organization and the rest have no app yet: Not checked, access is not claimed', async () => {
  const item = await check((id) => (id === 'acme-flow' ? owners([{ org: 'widget-co' }]) : { status: 404 }));
  assert.equal(item.state, 'not-checked');
  assert.match(item.detail, /Flow reaches widget-co/);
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
    assert.equal((await fetch(base + '/portal-api/github-org-access?org=widget-co')).status, 401);
  } finally { server.close(); }
});
