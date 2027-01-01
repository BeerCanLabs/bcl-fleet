// Fleet setup shows and allows what the one GitHub sign-in of product teams needs once (docs/github-repo-setup.md, "Once for
// the factory"). The factory is a fake that answers as the real one does. All values are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, SESSION_COOKIE } from '../src/session.ts';
import type { ReadinessItem } from '../src/setup/guided.ts';

const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => `acme-${r}`);
const SYSTEM = {
  id: 'github-sign-in', name: 'GitHub sign-in of a person', kind: 'http', upstream: 'https://github.com',
  oauth: { kind: 'oauth-user', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', forAddon: { name: 'fleet', agents: AGENTS } },
};

async function world(t: { after(f: () => void): void }, o: { offers?: boolean; addonName?: string } = {}) {
  const fake = { offers: true, missing: ['client_secret', 'permission'] as string[], versions: [] as any[], mayDecide: true, admin: true, posts: [] as Array<{ path: string; body: any }>, ...o };
  const factory = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://f.test');
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    const reply = (status: number, b: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.method === 'POST') fake.posts.push({ path: u.pathname, body });
    const active = fake.versions.findLast((v) => v.status === 'approved');
    if (u.pathname === '/api/v1/whoami') return reply(200, { actor: 'user:boss', roles: ['admin'] });
    if (u.pathname === '/api/v1/registry/agents') return reply(200, AGENTS.map((id) => ({ id, state: 'SLEEPING' })));
    if (u.pathname.endsWith('/installations')) return reply(200, { configured: true, owners: [{ org: 'acme', installed: true, currentApp: 'acme-flo', installationId: 7, permissions: { administration: 'write' }, repositories: [] }] });
    if (fake.offers && u.pathname.endsWith('/github-app/repo-setup')) return !active ? reply(403, { error: 'forbidden' }) : reply(200, fake.missing.length ? { ready: false, missing: fake.missing } : { ready: true });
    if (u.pathname === '/api/v1/systems/github-sign-in') return fake.versions.length ? reply(200, { id: 'github-sign-in', active, history: fake.versions }) : reply(404, { error: 'system_not_found' });
    if (req.method === 'POST' && u.pathname === '/api/v1/systems') { const def = { ...body, version: fake.versions.length + 1, status: 'proposed' }; fake.versions.push(def); return reply(201, { system: def }); }
    if (req.method === 'POST' && u.pathname === '/api/v1/systems/github-sign-in/approve') {
      if (!fake.mayDecide) return reply(403, { error: 'forbidden', required: 'systems.decide' });
      const def = fake.versions.find((v) => v.version === body.version); def.status = 'approved'; return reply(200, { system: def });
    }
    return reply(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => factory.listen(0, '127.0.0.1', r));
  const factoryUrl = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;
  const settings = new InMemoryAdminSettingsStore();
  await settings.put({ company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' }, new_product: { github_org: 'acme', backlog_tool: 'github' }, draft: { answer: 'already-adopted', drafting_table: 'acme/table' } }, 'user:boss');
  const sessions = new MemorySessionStore();
  const id = sessions.create('user:boss', { accessToken: 'tok', clientId: 'c', tokenEndpoint: `${factoryUrl}/token`, resource: `${factoryUrl}/api` }).id;
  const server = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), adminSettings: settings, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'x',
    factoryUrl, publicUrl: 'https://factory.example/fleet', basePath: '/fleet', isAdmin: () => fake.admin, addonName: 'addonName' in o ? o.addonName : 'fleet',
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of [server, factory]) { s.closeAllConnections(); s.close(); } });
  const call = async (method: string, path: string, type = 'application/json') => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/fleet${path}`, { method, headers: { cookie: `${SESSION_COOKIE}=${id}`, origin: 'https://factory.example', 'content-type': type, 'cache-control': 'no-cache' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const item = async () => ((await call('GET', '/portal-api/guided-setup')).json.readiness as ReadinessItem[]).find((i) => i.id === 'github-sign-in');
  const allow = (type?: string) => call('POST', '/portal-api/github-sign-in', type);
  return { fake, call, item, allow };
}

test('a fleet admin allows the sign-in with one press, sees each exact value that is left, and then it is ready', async (t) => {
  const w = await world(t);
  const first = (await w.item())!;
  assert.deepEqual([first.state, first.canAllow], ['not-ready', true], first.detail);
  assert.ok(first.steps![0]!.text.includes(JSON.stringify(SYSTEM)));
  assert.deepEqual([first.permissions, /permission/.test(first.detail)], [undefined, false], 'the factory did not say yet what the app lacks');
  const done = await w.allow();
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(w.fake.posts.map((p) => p.path), ['/api/v1/systems', '/api/v1/systems/github-sign-in/approve']);
  assert.deepEqual(w.fake.posts[0]!.body, SYSTEM);

  const next = (await w.item())!;
  assert.deepEqual([next.state, next.canAllow, next.steps!.length], ['not-ready', undefined, 1]);
  assert.match(next.steps![0]!.text, /https:\/\/factory\.example\/fleet\/ui\/setup\/github-repo\/callback\n/);
  assert.deepEqual(next.steps![0]!.links!.map((l) => l.url), ['https://github.com/organizations/acme/settings/apps/acme-flo', 'https://factory.example/?view=systems']);
  assert.deepEqual(next.permissions!.map((p) => p.permissions), [['Administration: Read and write', 'GitHub App installation repository access (organization permission): Read and write']]);
  assert.deepEqual(next.permissions![0]!.links.map((l) => l.url), ['https://github.com/organizations/acme/settings/apps/acme-flo/permissions', 'https://github.com/organizations/acme/settings/installations/7']);

  // A second press adds nothing.
  await w.allow();
  assert.equal(w.fake.posts.length, 2);
  w.fake.missing = [];
  await w.allow();
  assert.equal((await w.item())!.state, 'ready');
});

test('what is left names the sign-in: the call first, then what a person does on GitHub, then done', async (t) => {
  const w = await world(t);
  const step = async () => ((await w.call('GET', '/api/setup/status')).json.steps as Array<Record<string, any>>).find((s) => s.id === 'github-sign-in');
  const first = (await step())!;
  assert.deepEqual([first.who, first.ai, first.call.method, first.call.path], ['fleet admin', 'when told', 'POST', '/portal-api/github-sign-in']);
  assert.equal((await w.call(first.call.method, first.call.path)).status, 200);
  const next = (await step())!;
  assert.deepEqual([next.who, next.ai, next.call, next.link], ['fleet admin', 'person only', undefined, 'https://github.com/organizations/acme/settings/apps/acme-flo']);
  assert.match(next.click, /generate a client secret[\s\S]*Open Systems in the factory: https:\/\/factory\.example\/\?view=systems/);
  w.fake.missing = [];
  assert.equal((await step())!.state, 'done');
  const old = await world(t, { offers: false });
  assert.equal(((await old.call('GET', '/api/setup/status')).json.steps as Array<{ id: string }>).some((s) => s.id === 'github-sign-in'), false);
});

test('a system for other agents is replaced by a new version with the fleet\'s', async (t) => {
  const w = await world(t);
  w.fake.versions.push({ ...SYSTEM, oauth: { ...SYSTEM.oauth, forAddon: { name: 'fleet', agents: ['acme-flow'] } }, version: 1, status: 'approved' });
  assert.equal((await w.allow()).status, 200);
  assert.deepEqual(w.fake.posts.map((p) => p.body.version ?? p.body.oauth.forAddon.agents.length), [6, 2]);
});

test('only a fleet admin allows it, and a refusal of the factory is said', async (t) => {
  const w = await world(t);
  assert.equal((await w.allow('text/plain')).status, 415);
  w.fake.mayDecide = false;
  const no = await w.allow();
  assert.equal(no.status, 409);
  assert.match(no.text, /not allowed yet: the factory did not let you do it/);
  w.fake.admin = false;
  assert.equal((await w.allow()).status, 403);
});

test('a factory that does not offer it, and a portal that is not its add-on, show nothing about it', async (t) => {
  assert.equal(await (await world(t, { offers: false })).item(), undefined);
  assert.equal(await (await world(t, { addonName: '' })).item(), undefined);
});
